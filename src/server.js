/**
 * Twilio Media Streams ↔ xAI Grok Voice realtime bridge
 *
 * Places outbound Twilio calls, bridges μ-law 8 kHz audio both ways,
 * supports operator steer / transcript / hangup-gated end.
 */
'use strict';

// Shell NODE_ENV, captured before dotenv. NODE_ENV=test in .env must not export test hooks.
const nodeEnvFromShell = process.env.NODE_ENV;
const nodeOptionsBeforeDotenv = process.env.NODE_OPTIONS;
require('dotenv').config({ override: true });

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const express = require('express');
const WebSocket = require('ws');
const twilio = require('twilio');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_HOST = (process.env.PUBLIC_HOST || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER;
const XAI_API_KEY = process.env.XAI_API_KEY;
const BRIDGE_API_KEY = process.env.BRIDGE_API_KEY;
/** Trimmed once at startup. Later process.env changes do not affect HMAC. */
const MEDIA_STREAM_SECRET = String(process.env.MEDIA_STREAM_SECRET || '').trim();
const ALLOW_UNAUTHENTICATED_OPERATOR = process.env.ALLOW_UNAUTHENTICATED_OPERATOR === '1';
const LOG_TRANSCRIPTS = process.env.LOG_TRANSCRIPTS === '1';

function recordingEnabled() {
  return process.env.ENABLE_RECORDING === '1';
}

function skipAiDisclosure() {
  return process.env.SKIP_AI_DISCLOSURE === '1';
}

/**
 * Mask phone number for safe logging (show last 4 digits only).
 * Returns 'xxxx1234' for E.164 numbers, or original if too short.
 */
function maskPhoneNumber(phone) {
  if (!phone) return '(null)';
  const s = String(phone);
  if (s.length <= 4) return s;
  const last4 = s.slice(-4);
  return 'x'.repeat(Math.min(s.length - 4, 8)) + last4;
}

function isDigitChar(ch) {
  return ch >= '0' && ch <= '9';
}

function isPhoneSep(ch) {
  return ch === ' ' || ch === '-' || ch === '(' || ch === ')' || ch === '.';
}

function isWordChar(ch) {
  return isDigitChar(ch) || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z');
}

function isCalendarDate(text) {
  const ymd = String(text).match(/^(\d{4})[-.](\d{2})[-.](\d{2})$/);
  if (ymd) return calendarParts(ymd[1], ymd[2], ymd[3]);
  const dmy = String(text).match(/^(\d{2})[-.](\d{2})[-.](\d{4})$/);
  if (!dmy) return false;
  return calendarParts(dmy[3], dmy[1], dmy[2]) || calendarParts(dmy[3], dmy[2], dmy[1]);
}

function calendarParts(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  return y >= 1000 && y <= 9999 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
}

function isExemptAddressOrDate(token) {
  return net.isIPv4(token) || isCalendarDate(token);
}

/**
 * Mask digit runs of 7 or more. Separators may appear inside the run.
 * A letter or digit on either side keeps the text. An IPv4 address or a
 * calendar date is copied through per whitespace-delimited token, so a date
 * and an address separated by a space both stay. A dotted quad is exempt
 * only when net.isIPv4 accepts it, so an IPv4 address with leading zeros is
 * not exempt. There is no epoch-millisecond exemption, so a 13-digit run is
 * masked, including a run that starts with +.
 */
function maskPhoneNumbersInText(text) {
  const s = String(text == null ? '' : text).replace(/[\r\n]/g, ' ');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const prev = i > 0 ? s[i - 1] : '';
    const ch = s[i];
    const opensNumber = ch === '+' || isDigitChar(ch) || (ch === '(' && isDigitChar(s[i + 1] || ''));
    if (!opensNumber || isWordChar(prev)) {
      out += ch;
      i += 1;
      continue;
    }
    let digits = 0;
    let lastDigit = -1;
    let k = i;
    if (s[k] === '+') k += 1;
    while (k < s.length) {
      const c = s[k];
      if (isDigitChar(c)) {
        digits += 1;
        lastDigit = k;
        k += 1;
        continue;
      }
      if (isPhoneSep(c)) {
        k += 1;
        continue;
      }
      break;
    }
    const slice = lastDigit >= i ? s.slice(i, lastDigit + 1) : '';
    const after = s[lastDigit + 1] || '';
    if (!slice) {
      out += ch;
      i += 1;
      continue;
    }
    if (!/\s/.test(slice)) {
      if (isExemptAddressOrDate(slice)) {
        out += slice;
        i = lastDigit + 1;
        continue;
      }
      if (digits >= 7 && !isWordChar(after)) {
        out += maskPhoneNumber(slice);
        i = lastDigit + 1;
        continue;
      }
      // Any sub-run ends at the same lastDigit and word char, so none of it
      // masks either. Skipping the run keeps the scan linear.
      out += slice;
      i = lastDigit + 1;
      continue;
    }
    const tokens = slice.split(/(\s+)/);
    let group = '';
    let groupDigits = 0;
    const flushGroup = (maskIt) => {
      if (!group) return;
      out += maskIt ? maskPhoneNumber(group) : group;
      group = '';
      groupDigits = 0;
    };
    for (let t = 0; t < tokens.length; t += 1) {
      const token = tokens[t];
      if (!token) continue;
      if (/^\s+$/.test(token)) {
        if (group) group += token;
        else out += token;
        continue;
      }
      if (isExemptAddressOrDate(token)) {
        const trailing = group.match(/\s+$/);
        const heldSpace = trailing ? trailing[0] : '';
        group = group.slice(0, group.length - heldSpace.length);
        flushGroup(groupDigits >= 7);
        out += heldSpace;
        out += token;
        continue;
      }
      group += token;
      for (let c = 0; c < token.length; c += 1) {
        if (isDigitChar(token[c])) groupDigits += 1;
      }
    }
    flushGroup(groupDigits >= 7 && !isWordChar(after));
    i = lastDigit + 1;
  }
  return out;
}

function isE164(value) {
  return typeof value === 'string' && /^\+[1-9]\d{1,14}$/.test(value);
}

const MAX_LOGGED_ERROR_CHARS = 512;

function maskErrorMessage(err) {
  const masked = maskPhoneNumbersInText(err && err.message);
  if (masked.length <= MAX_LOGGED_ERROR_CHARS) return masked;
  return `${masked.slice(0, MAX_LOGGED_ERROR_CHARS)} [truncated]`;
}

function logCallError(err) {
  console.error('[call] error:', maskErrorMessage(err));
}

function logHangupError(err) {
  console.error('[hangup] Twilio update failed:', maskErrorMessage(err));
}

function logTwimlConnectError(err) {
  console.error('[twiml-connect] Error:', maskErrorMessage(err));
}

function logHttpUnexpectedError(err) {
  console.error('[http] unexpected error:', maskErrorMessage(err));
}

function logBodyParseError(err) {
  console.log(`[http] 400 body parse error: ${maskErrorMessage(err)}`);
}

function logGrokSocketError(session, err) {
  console.error(
    `[grok] error callSid=${session && session.callSid}:`,
    maskErrorMessage(err)
  );
}

function logGrokJsonParseError(session, err) {
  console.error(
    `[grok] JSON parse error callSid=${session && session.callSid}:`,
    maskErrorMessage(err)
  );
}

function logTwilioJsonParseError(session, err) {
  console.error(
    `[twilio] JSON parse error callSid=${session && session.callSid}:`,
    maskErrorMessage(err)
  );
}

/** Optional JSON map of alias → voice id, e.g. {"my-voice":"abc123","clone":"xyz"} */
function loadVoiceAliases() {
  const builtIn = {
    ara: 'ara',
    eve: 'Eve',
    rex: 'Rex',
    sal: 'Sal',
  };
  const raw = process.env.VOICE_ALIASES;
  if (!raw) return builtIn;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return { ...builtIn, ...parsed };
    }
  } catch (err) {
    console.warn(
      '[warn] VOICE_ALIASES is not valid JSON — ignoring:',
      maskPhoneNumbersInText(err && err.message)
    );
  }
  return builtIn;
}

const VOICE_ALIASES = loadVoiceAliases();

function resolveVoiceId(requested) {
  const raw = String(requested || process.env.XAI_VOICE || process.env.GROK_VOICE || 'ara').trim();
  if (!raw) return 'ara';
  const key = raw.toLowerCase().replace(/\s+/g, '-');
  if (VOICE_ALIASES[key]) return VOICE_ALIASES[key];
  // Case-insensitive lookup
  for (const [alias, id] of Object.entries(VOICE_ALIASES)) {
    if (alias.toLowerCase() === key) return id;
  }
  return raw;
}

function voiceDisplayName(voiceId) {
  const id = resolveVoiceId(voiceId);
  for (const [alias, mapped] of Object.entries(VOICE_ALIASES)) {
    if (mapped === id || String(mapped).toLowerCase() === String(id).toLowerCase()) {
      // Prefer a human-looking alias (single word) when available
      if (/^[a-z][a-z0-9_-]*$/i.test(alias) && alias.length <= 24) {
        return alias.charAt(0).toUpperCase() + alias.slice(1);
      }
    }
  }
  const s = String(id);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Detect on-call requests to swap TTS voice using configured aliases + common names. */
function detectVoiceSwitchRequest(text) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t) return null;

  const aliasKeys = Object.keys(VOICE_ALIASES).map((k) => k.toLowerCase());
  const candidates = [...new Set([...aliasKeys, 'ara', 'eve', 'rex', 'sal'])];

  for (const name of candidates) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wants =
      new RegExp(
        `\\b(switch to|change to|use|speak (?:as|like)|talk (?:as|like)|become|let me (?:hear|talk to)|i want)\\b[^.!?]{0,32}\\b${escaped}\\b`
      ).test(t) ||
      new RegExp(`\\b${escaped}['']?s voice\\b`).test(t) ||
      new RegExp(`\\b(hey )?${escaped}[, ]+(please|now)\\b`).test(t) ||
      new RegExp(`\\bcan (?:i|we) (?:hear|use|talk to) ${escaped}\\b`).test(t) ||
      new RegExp(`\\bswitch to ${escaped}\\b`).test(t);
    if (wants) return name;
  }
  return null;
}

function switchSessionVoice(session, requested, { announce = true, reason = 'api' } = {}) {
  if (!session) return { ok: false, error: 'no session' };
  const next = resolveVoiceId(requested);
  const prev = session.voice;
  if (!next) return { ok: false, error: 'voice required' };
  if (next === prev) {
    return { ok: true, unchanged: true, voice: next, label: voiceDisplayName(next) };
  }

  clearSoftContinue(session);
  clearBargeInTimer(session);
  cancelGrokResponse(session, `voice-switch:${reason}`);

  session.voice = next;
  session.bargeInSuppressedUntil = Date.now() + 1000;
  sendGrok(session, {
    type: 'session.update',
    session: { voice: next },
  });

  console.log(
    `[voice] switch ${prev} -> ${next} (${voiceDisplayName(next)}) callSid=${session.callSid} reason=${reason}`
  );

  if (announce) {
    const label = voiceDisplayName(next);
    const allowContact = sessionMayReceiveContact(session);
    const contactHint = allowContact ? contactCoachHint() : '';
    const detailSource = allowContact ? 'the goal/context/contact rules' : 'the goal or context';
    sendGrok(session, {
      type: 'response.create',
      response: {
        instructions: `The phone voice just switched to ${label}. Continue the SAME call naturally in this voice. Do NOT say you will grab/get/switch to someone, do not say "one sec," do not explain technology. At most a tiny "sure." If they just asked for name, time, seating, or phone, answer with REAL details only from ${detailSource}. Never invent names or phone numbers.${contactHint}`,
      },
    });
  }

  return { ok: true, voice: next, previous: prev, label: voiceDisplayName(next) };
}

const XAI_VOICE = resolveVoiceId(process.env.XAI_VOICE || process.env.GROK_VOICE || 'ara');
const XAI_MODEL = process.env.XAI_VOICE_MODEL || 'grok-voice-latest';
const XAI_REALTIME_URL = `wss://api.x.ai/v1/realtime?model=${encodeURIComponent(XAI_MODEL)}`;
let grokRealtimeUrlOverride = '';

function setGrokRealtimeUrlForTests(url) {
  grokRealtimeUrlOverride = url ? String(url) : '';
}

// Hold-music / IVR hardening: higher VAD threshold + longer silence
const VAD_THRESHOLD = Number(process.env.VAD_THRESHOLD || 0.7);
const VAD_SILENCE_MS = Number(process.env.VAD_SILENCE_MS || 800);
const VAD_PREFIX_MS = Number(process.env.VAD_PREFIX_MS || 300);
// Slightly snappier VAD when soft-continue is enabled
const VAD_SOFT_THRESHOLD = Number(process.env.VAD_SOFT_THRESHOLD || 0.72);
const VAD_SOFT_SILENCE_MS = Number(process.env.VAD_SOFT_SILENCE_MS || 350);
const BARGE_IN_COOLDOWN_MS = Number(process.env.BARGE_IN_COOLDOWN_MS || 450);
// Confirm barge-in only if user speech lasts this long — filters phone echo / blips that caused cut-outs.
const BARGE_IN_CONFIRM_MS = Number(process.env.BARGE_IN_CONFIRM_MS || 280);
// Don't allow barge-in clear in the first moments of an agent utterance (avoids chop on first syllable).
const BARGE_IN_MIN_AGENT_MS = Number(process.env.BARGE_IN_MIN_AGENT_MS || 300);
// Soft auto-continue: after agent finishes a turn, wait this long for a reaction, then keep going.
const SOFT_CONTINUE_MS = Number(process.env.SOFT_CONTINUE_MS || 400);
const SOFT_CONTINUE_MAX = Number(process.env.SOFT_CONTINUE_MAX || 8);

/** Call behavior profiles (independent of which TTS voice_id is used). */
const STYLE_PROFILES = {
  support: 'Professional errand/CS pacing; wait for IVR/humans; no soft-continue.',
  'restaurant-book':
    'Booking dinner/reservations; natural opener; CONTACT_* env rules; no soft-continue.',
  custom: 'Goal + context only; no built-in personal coaching; soft-continue optional via request.',
};

const STYLE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const BUILTIN_STYLE_CANONICAL = new Map([
  ['support', 'support'],
  ['cs', 'support'],
  ['errand', 'support'],
  ['restaurant-book', 'restaurant-book'],
  ['restaurant', 'restaurant-book'],
  ['reservation', 'restaurant-book'],
  ['booking', 'restaurant-book'],
  ['custom', 'custom'],
  ['goal-only', 'custom'],
  ['bare', 'custom'],
]);

/** @type {Map<string, object>} pack name -> pack */
const stylePacksByName = new Map();
/** @type {Map<string, string>} alias -> pack name */
const stylePackAliases = new Map();
/** @type {Map<string, string>} whitespace-stripped E.164 -> canonical style */
const styleAutoSelect = new Map();

function normalizeStyleToken(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, '-');
}

function lookupKnownStyle(style) {
  const token = normalizeStyleToken(style);
  if (!token) return null;
  if (BUILTIN_STYLE_CANONICAL.has(token)) return BUILTIN_STYLE_CANONICAL.get(token);
  if (stylePackAliases.has(token)) return stylePackAliases.get(token);
  if (Object.prototype.hasOwnProperty.call(STYLE_PROFILES, token)) return token;
  return null;
}

function clearStylePacks() {
  for (const name of stylePacksByName.keys()) {
    delete STYLE_PROFILES[name];
  }
  stylePacksByName.clear();
  stylePackAliases.clear();
}

function isPackText(value) {
  if (typeof value === 'string') return true;
  if (!Array.isArray(value)) return false;
  return value.every((item) => typeof item === 'string');
}

function packText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join('\n');
  return '';
}

/**
 * @returns {{ error: string } | { value: object }}
 */
function parseStylePack(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'style pack must be a JSON object' };
  }
  if (typeof parsed.name !== 'string') return { error: 'name is required' };
  const name = parsed.name.trim();
  if (!STYLE_NAME_RE.test(name)) return { error: 'invalid name' };
  if (typeof parsed.role !== 'string' || parsed.role.trim() === '') {
    return { error: 'role is required' };
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'description') && typeof parsed.description !== 'string') {
    return { error: 'description must be a string' };
  }
  const aliases = [];
  if (Object.prototype.hasOwnProperty.call(parsed, 'aliases')) {
    if (!Array.isArray(parsed.aliases)) return { error: 'aliases must be an array' };
    const seen = new Set();
    for (const entry of parsed.aliases) {
      if (typeof entry !== 'string') return { error: 'invalid alias' };
      const alias = normalizeStyleToken(entry);
      if (!STYLE_NAME_RE.test(alias)) return { error: 'invalid alias' };
      if (alias === name) continue;
      if (seen.has(alias)) return { error: 'duplicate alias' };
      seen.add(alias);
      aliases.push(alias);
    }
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'coaching') && !isPackText(parsed.coaching)) {
    return { error: 'coaching must be a string or an array of strings' };
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'closing') && !isPackText(parsed.closing)) {
    return { error: 'closing must be a string or an array of strings' };
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'softContinue') && typeof parsed.softContinue !== 'boolean') {
    return { error: 'softContinue must be a boolean' };
  }
  if (
    Object.prototype.hasOwnProperty.call(parsed, 'softContinuePrompt') &&
    typeof parsed.softContinuePrompt !== 'string'
  ) {
    return { error: 'softContinuePrompt must be a string' };
  }
  return {
    value: {
      name,
      description: typeof parsed.description === 'string' ? parsed.description : '',
      aliases,
      role: parsed.role,
      coaching: Object.prototype.hasOwnProperty.call(parsed, 'coaching') ? parsed.coaching : '',
      closing: Object.prototype.hasOwnProperty.call(parsed, 'closing') ? parsed.closing : '',
      softContinue: typeof parsed.softContinue === 'boolean' ? parsed.softContinue : undefined,
      softContinuePrompt: typeof parsed.softContinuePrompt === 'string' ? parsed.softContinuePrompt : '',
    },
  };
}

function stylePackCollision(pack) {
  if (BUILTIN_STYLE_CANONICAL.has(pack.name)) return 'name reuses a built-in style';
  if (stylePacksByName.has(pack.name) || stylePackAliases.has(pack.name)) {
    return 'name reuses another style pack';
  }
  for (const alias of pack.aliases) {
    if (BUILTIN_STYLE_CANONICAL.has(alias)) return 'alias reuses a built-in style';
    if (stylePacksByName.has(alias) || stylePackAliases.has(alias)) {
      return 'alias reuses another style pack';
    }
  }
  return '';
}

function commitStylePack(pack) {
  stylePacksByName.set(pack.name, pack);
  STYLE_PROFILES[pack.name] = pack.description;
  for (const alias of pack.aliases) {
    stylePackAliases.set(alias, pack.name);
  }
}

function stylePackFileLabel(fileName) {
  return maskPhoneNumbersInText(path.basename(String(fileName || '')));
}

function isStylePackCandidate(entry) {
  return entry.name.endsWith('.json') && (entry.isFile() || entry.isSymbolicLink());
}

/**
 * True when candidateReal is rootReal or a path under it.
 * A sibling such as /packs-evil is not under /packs.
 */
function pathIsInside(rootReal, candidateReal) {
  const rel = path.relative(rootReal, candidateReal);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

function readStylePackFile(dirReal, fileName) {
  const label = stylePackFileLabel(fileName);
  const full = path.join(dirReal, fileName);
  let targetReal;
  try {
    targetReal = fs.realpathSync(full);
  } catch (err) {
    console.warn(`[warn] style pack skipped file=${label} reason=unreadable`);
    return;
  }
  if (!pathIsInside(dirReal, targetReal)) {
    console.warn(`[warn] style pack skipped file=${label} reason=symlink escapes the pack directory`);
    return;
  }
  let st;
  try {
    st = fs.statSync(targetReal);
  } catch (err) {
    console.warn(`[warn] style pack skipped file=${label} reason=unreadable`);
    return;
  }
  if (!st.isFile()) {
    console.warn(`[warn] style pack skipped file=${label} reason=not a regular file`);
    return;
  }
  if (st.nlink > 1) {
    console.warn(`[warn] style pack skipped file=${label} reason=hard link`);
    return;
  }
  let raw;
  try {
    raw = fs.readFileSync(targetReal, 'utf8');
  } catch (err) {
    console.warn(`[warn] style pack skipped file=${label} reason=unreadable`);
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(`[warn] style pack skipped file=${label} reason=malformed JSON`);
    return;
  }
  const pack = parseStylePack(parsed);
  if (pack.error) {
    console.warn(`[warn] style pack skipped file=${label} reason=${pack.error}`);
    return;
  }
  const collision = stylePackCollision(pack.value);
  if (collision) {
    console.warn(`[warn] style pack skipped file=${label} reason=${collision}`);
    return;
  }
  commitStylePack(pack.value);
}

/**
 * Load every top-level *.json style pack. Invalid files are skipped.
 * The warning names the file and the reason, and never includes file contents.
 */
function loadStylePacks(dirRaw) {
  clearStylePacks();
  const dir = String(dirRaw == null ? '' : dirRaw).trim();
  if (!dir) return;
  if (!path.isAbsolute(dir)) {
    console.warn('[warn] STYLE_PACKS_DIR must be an absolute path; ignoring');
    return;
  }
  let dirReal;
  try {
    dirReal = fs.realpathSync(dir);
    if (!fs.statSync(dirReal).isDirectory()) {
      console.warn('[warn] STYLE_PACKS_DIR is missing or unreadable');
      return;
    }
  } catch (err) {
    console.warn('[warn] STYLE_PACKS_DIR is missing or unreadable');
    return;
  }
  let names;
  try {
    names = fs
      .readdirSync(dirReal, { withFileTypes: true })
      .filter(isStylePackCandidate)
      .map((entry) => entry.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch (err) {
    console.warn('[warn] STYLE_PACKS_DIR is missing or unreadable');
    return;
  }
  for (const fileName of names) {
    readStylePackFile(dirReal, fileName);
  }
}

/**
 * Map whitespace-stripped E.164 numbers to a known style.
 * Invalid JSON is ignored. Keys that are not E.164, and unknown styles, are dropped.
 * Numbers are masked in warnings.
 */
function loadStyleAutoSelect(raw) {
  styleAutoSelect.clear();
  if (raw == null || String(raw).trim() === '') return;
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch (err) {
    console.warn('[warn] STYLE_AUTO_SELECT is not valid JSON; ignoring');
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.warn('[warn] STYLE_AUTO_SELECT must be a JSON object; ignoring');
    return;
  }
  for (const rawKey of Object.keys(parsed)) {
    const key = String(rawKey).replace(/\s+/g, '');
    if (!key) {
      console.warn('[warn] STYLE_AUTO_SELECT dropped an empty number');
      continue;
    }
    if (!isE164(key)) {
      console.warn(
        `[warn] STYLE_AUTO_SELECT dropped ${maskPhoneNumber(key)}: key must be E.164`
      );
      continue;
    }
    const value = parsed[rawKey];
    if (typeof value !== 'string' || value.trim() === '') {
      console.warn(
        `[warn] STYLE_AUTO_SELECT dropped ${maskPhoneNumber(key)}: style must be a non-empty string`
      );
      continue;
    }
    const canonical = lookupKnownStyle(value);
    if (!canonical) {
      console.warn(
        `[warn] STYLE_AUTO_SELECT dropped ${maskPhoneNumber(key)}: unknown style ${maskPhoneNumbersInText(value.trim())}`
      );
      continue;
    }
    styleAutoSelect.set(key, canonical);
  }
}

loadStylePacks(process.env.STYLE_PACKS_DIR);
loadStyleAutoSelect(process.env.STYLE_AUTO_SELECT);

/** Optional contact pack for outbound booking / support calls (from env). */
function getContact() {
  const fullName = (process.env.CONTACT_FULL_NAME || '').trim();
  const mobile = (process.env.CONTACT_MOBILE || '').trim();
  return {
    fullName: fullName || null,
    mobile: mobile || null,
    spell: fullName
      ? fullName
          .split(/\s+/)
          .map((part) => part.split('').join('-').toUpperCase())
          .join(' ')
      : null,
  };
}

function formatMobileSpoken(mobile) {
  if (!mobile) return null;
  // Strip +1 / non-digits for US-style spoken readout when 10+ digits
  const digits = String(mobile).replace(/\D/g, '');
  const local = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (local.length === 10) {
    const a = local.slice(0, 3).split('').join(' ');
    const b = local.slice(3, 6).split('').join(' ');
    const c = local.slice(6).split('').join(' ');
    return `${a}, ${b}, ${c}`;
  }
  return digits.split('').join(' ');
}

function sessionMayReceiveContact(session) {
  if (session && normalizeStyle(session.style) === 'restaurant-book') return true;
  return process.env.SUPPORT_ANNOUNCE_CONTACT_NAME === '1';
}

function contactCoachHint() {
  const c = getContact();
  if (c.fullName || c.mobile) {
    const bits = [];
    if (c.fullName) bits.push(`name ${c.fullName}`);
    if (c.mobile) bits.push(`mobile ${c.mobile}`);
    return ` Known contact: ${bits.join('; ')}.`;
  }
  return ' If contact details are missing from env/goal/context, ask the operator via [[HANGUP_REQUESTED]] or refuse inventing numbers. Do not invent.';
}

/** English address terms banned on all calls. */
const UNIVERSAL_SPEECH_RULES = [
  '## Speech manners (UNIVERSAL)',
  'Never address anyone as "man" in English (no "hey man", "thanks man", "you know man").',
  'Also avoid English dude / bro / buddy as address terms — sound warm, clear, not bro-y.',
  'Farsi "man" (من = I) is fine; this ban is English vocative "man" only.',
].join('\n');

function buildRestaurantBookCoaching() {
  const c = getContact();
  const nameLine = c.fullName
    ? `Name on the reservation is ONLY ${c.fullName}${c.spell ? ` (spell ${c.spell} if asked)` : ''}.`
    : 'CONTACT_FULL_NAME is not set. Do NOT invent a name. If asked whose name: say you need to confirm with the person who asked you to book, or ask the operator — never invent a cover name.';
  const mobileLine = c.mobile
    ? [
        `Mobile ONLY if they explicitly ask for a phone/mobile/callback: ${c.mobile}.`,
        `Speak it clearly (US-domestic if 10-digit): "${formatMobileSpoken(c.mobile)}". No plus-one / +1 / country code unless this is clearly international.`,
        `FORBIDDEN phones: 555 numbers, Jenny/867-5309, example.com emails, any number that is not ${c.mobile}.`,
        'Do NOT volunteer the mobile unprompted. Do NOT invent or guess email.',
        `If they ask you to look it up: do NOT stall or fabricate. Use only ${c.fullName || 'the configured contact'} / ${c.mobile} as allowed above.`,
      ].join('\n')
    : [
        'CONTACT_MOBILE is not set. Do NOT invent a phone number.',
        'If they ask for a callback number: explain you do not have one to give, and ask them to proceed without it or that the booker will call back — never invent digits.',
      ].join('\n');

  const who = c.fullName || 'the contact named in the goal/context';

  return [
    '## Role & opener (CRITICAL)',
    `You are calling to make a restaurant reservation${c.fullName ? ` on behalf of ${c.fullName}` : ' (see goal/context for whose name)'}.`,
    'Open naturally — e.g. "Hi, I\'d like to make a reservation for tonight" — like a person booking dinner.',
    'Do NOT claim to be restaurant staff customer support or "calling from the restaurant." You are the caller making a booking.',
    c.fullName
      ? `You may say you are calling for ${c.fullName} / booking for ${c.fullName}'s party once name is needed.`
      : 'Once name is needed, use ONLY a name present in the goal/context or CONTACT_FULL_NAME — never invent.',
    '',
    '## Contact details (CRITICAL — never invent)',
    nameLine,
    'FORBIDDEN: fake aliases, "using another name," inventing last names, or placeholder names (Alex Rivera, John Doe, etc.).',
    c.fullName
      ? `If asked whose name / who it is for: ${c.fullName}.`
      : 'If asked whose name and none is configured: do not invent — ask to hold while you confirm, or refuse politely.',
    mobileLine,
    'If they ask for email: you do not have an email to give; offer the mobile only if configured and they want a phone instead.',
    'Never fabricate confirmation codes or contact info you were not given.',
    '',
    '## Booking behavior',
    'State party size, preferred time, and seating clearly. Honor stated flexibility in the goal.',
    'If preferred seating/time is unavailable, ask for the next-best option from the goal.',
    'Confirm the final reservation details back once before closing.',
    '## Delivery energy',
    'Sound clear and lightly energetic — bright and engaged, not slow, sleepy, or flat.',
    'Normal conversational pace with a slight smile in the voice. Not manic, not salesy, not rushed.',
    'Be concise, warm-professional, and patient with holds/IVR.',
    'If they say the preferred room is booked, accept that and move on — do not re-ask the same seating as if available.',
    'If you use [pause], it is silent only — never say the word pause.',
    'After goodbye, always include [[HANGUP_REQUESTED]] so the operator can end the call.',
    '',
    '## Combo-call voice switching',
    'Voices may swap mid-call via operator or callee request.',
    'If the callee asks to switch, the AUDIO voice changes automatically. Continue as the same reservation — do not claim you cannot change voices.',
    'Do NOT narrate the swap (no "I\'ll grab someone", "one sec", "switching now"). Just keep talking in the new voice.',
    `After a switch, if they ask again for name/time/phone, restate the REAL confirmed details only (${who}, real time/seating, configured mobile only if they asked for a number).`,
  ].join('\n');
}

if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) {
  console.warn('[warn] Twilio credentials incomplete — /call will fail until set');
}
if (!XAI_API_KEY) {
  console.warn('[warn] XAI_API_KEY missing — media-stream bridge will fail until set');
}
/**
 * HMAC key captured at startup.
 * MEDIA_STREAM_SECRET is only a separate rotation key. Mint and verify both
 * refuse when BRIDGE_API_KEY is unset, even if MEDIA_STREAM_SECRET is set.
 */
function mediaAuthSecret() {
  if (!BRIDGE_API_KEY) return '';
  return MEDIA_STREAM_SECRET || BRIDGE_API_KEY;
}

function mediaAuthUsesDedicatedSecret() {
  return Boolean(BRIDGE_API_KEY && MEDIA_STREAM_SECRET);
}

function warnIfShortSecret(name, value) {
  if (!value) return;
  if (Buffer.byteLength(String(value), 'utf8') < 32) {
    console.warn(`[warn] ${name} is shorter than 32 bytes. Use a longer random value.`);
  }
}

warnIfShortSecret('BRIDGE_API_KEY', BRIDGE_API_KEY);
warnIfShortSecret('MEDIA_STREAM_SECRET', MEDIA_STREAM_SECRET);

if (!BRIDGE_API_KEY && !ALLOW_UNAUTHENTICATED_OPERATOR) {
  console.error('[error] BRIDGE_API_KEY is not set and ALLOW_UNAUTHENTICATED_OPERATOR is not enabled.');
  console.error('[error] For shared/public deployments, BRIDGE_API_KEY is required to protect operator routes.');
  console.error('[error] For localhost demos only, set ALLOW_UNAUTHENTICATED_OPERATOR=1 to bypass auth.');
  process.exit(1);
}
if (!BRIDGE_API_KEY && ALLOW_UNAUTHENTICATED_OPERATOR) {
  console.warn('');
  console.warn('[SECURITY WARNING] ALLOW_UNAUTHENTICATED_OPERATOR=1 is set WITHOUT BRIDGE_API_KEY!');
  console.warn('[SECURITY WARNING] Operator control-plane routes (/call, /steer, /hangup, /voice, /transcript) are UNPROTECTED.');
  console.warn('[SECURITY WARNING] Media stream HMAC authentication is UNAVAILABLE because BRIDGE_API_KEY is unset. Signatures are not minted or verified, even if MEDIA_STREAM_SECRET is set.');
  console.warn('[SECURITY WARNING] Anyone who can reach this host can spend your Twilio account and xAI credits.');
  console.warn('[SECURITY WARNING] This mode is ONLY for localhost demos. Use BRIDGE_API_KEY for any shared/public deployment.');
  console.warn('');
}

let twilioClient =
  TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN
    ? twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)
    : null;

function setTwilioClientForTests(client) {
  twilioClient = client;
}

/** @type {Map<string, CallSession>} callSid -> session */
const sessionsByCallSid = new Map();
/** Pending metadata keyed before stream start (callSid known after create) */
const pendingByCallSid = new Map();
/** @type {Map<string, {session: CallSession, createdAt: number}>} HMAC signature -> {session, timestamp} */
const pendingByToken = new Map();
/** @type {Map<string, {session: CallSession, createdAt: number}>} HMAC signature -> {session, timestamp} - claimed on start */
const claimedTokens = new Map();

const MEDIA_AUTH_WINDOW_MS = Number(process.env.MEDIA_AUTH_WINDOW_MS || 120000); // 2 minutes

/**
 * Generate HMAC signature for media stream authentication.
 * Signature is HMAC-SHA256(secret, callSid:timestamp)
 */
function generateMediaAuthSignature(callSid, timestamp) {
  const secret = mediaAuthSecret();
  if (!secret) {
    throw new Error('BRIDGE_API_KEY is required for HMAC media auth');
  }
  const message = `${callSid}:${timestamp}`;
  return crypto.createHmac('sha256', secret).update(message, 'utf8').digest('base64url');
}

/**
 * Verify HMAC signature for media stream authentication.
 * Returns { valid: boolean, error?: string }
 */
function verifyMediaAuthSignature(callSid, timestamp, signature) {
  if (!mediaAuthSecret()) {
    return { valid: false, error: 'media auth secret not configured' };
  }
  
  const now = Date.now();
  const tsNum = Number(timestamp);
  
  if (!Number.isFinite(tsNum) || tsNum <= 0) {
    return { valid: false, error: 'invalid timestamp' };
  }
  
  const age = now - tsNum;
  if (age < 0) {
    return { valid: false, error: 'timestamp in future' };
  }
  
  if (age > MEDIA_AUTH_WINDOW_MS) {
    return { valid: false, error: 'timestamp expired' };
  }
  
  const expected = generateMediaAuthSignature(callSid, timestamp);
  
  try {
    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    
    if (sigBuf.length !== expectedBuf.length) {
      return { valid: false, error: 'signature mismatch' };
    }
    
    if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return { valid: false, error: 'signature mismatch' };
    }
    
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      error: `signature verification failed: ${maskPhoneNumbersInText(err && err.message)}`,
    };
  }
}

function cleanupExpiredTokens() {
  const now = Date.now();
  for (const [sig, entry] of pendingByToken.entries()) {
    if (now - entry.createdAt > MEDIA_AUTH_WINDOW_MS) {
      pendingByToken.delete(sig);
      console.log(`[signature] expired pending signature for callSid=${entry.session?.callSid || 'unknown'}`);
    }
  }
  for (const [sig, entry] of claimedTokens.entries()) {
    if (now - entry.createdAt > MEDIA_AUTH_WINDOW_MS) {
      claimedTokens.delete(sig);
      console.log(`[signature] expired claimed signature for callSid=${entry.session?.callSid || 'unknown'}`);
    }
  }
}

setInterval(cleanupExpiredTokens, 60000);

const SESSION_MAX_AGE_MS = Number(process.env.SESSION_MAX_AGE_MS || 7200000); // 2 hours
const NEVER_CONNECTED_TIMEOUT_DEFAULT_MS = 600000;

function readNeverConnectedTimeout(raw = process.env.NEVER_CONNECTED_TIMEOUT_MS) {
  if (raw === undefined || raw === '') return NEVER_CONNECTED_TIMEOUT_DEFAULT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 60000) {
    console.warn(
      `[warn] NEVER_CONNECTED_TIMEOUT_MS=${raw} must be an integer of at least 60000; using ${NEVER_CONNECTED_TIMEOUT_DEFAULT_MS}`
    );
    return NEVER_CONNECTED_TIMEOUT_DEFAULT_MS;
  }
  return value;
}

// A /call that is still ringing has no sockets yet. The 2-minute sweep must not
// drop it; /twiml-connect looks the session up until the callee answers.
const NEVER_CONNECTED_TIMEOUT_MS = readNeverConnectedTimeout();

function cleanupOrphanSessions(now = Date.now()) {
  let cleaned = 0;
  for (const [callSid, session] of sessionsByCallSid.entries()) {
    const age = now - (session.startedAt || now);
    const wsGone = !session.twilioWs || session.twilioWs.readyState !== WebSocket.OPEN;
    const grokGone = !session.grokWs || session.grokWs.readyState !== WebSocket.OPEN;
    const isOrphan = wsGone && grokGone;
    const isTooOld = age > SESSION_MAX_AGE_MS;
    const stillRinging = isOrphan && !session.everConnected && age <= NEVER_CONNECTED_TIMEOUT_MS;

    if (stillRinging) {
      continue;
    }

    if (isOrphan) {
      console.log(`[gc] cleanup orphan session callSid=${callSid} age=${Math.round(age / 1000)}s`);
      cleanupSession(session, { hangupTwilio: false });
      sessionsByCallSid.delete(callSid);
      pendingByCallSid.delete(callSid);
      cleaned += 1;
    } else if (isTooOld) {
      console.log(`[gc] cleanup max-age session callSid=${callSid} age=${Math.round(age / 1000)}s (hanging up)`);
      cleanupSession(session, { hangupTwilio: true });
      sessionsByCallSid.delete(callSid);
      pendingByCallSid.delete(callSid);
      cleaned += 1;
    }
  }
  if (cleaned > 0) {
    console.log(`[gc] cleaned ${cleaned} session(s)`);
  }
}

setInterval(cleanupOrphanSessions, 120000); // every 2 minutes

/**
 * @typedef {object} TranscriptLine
 * @property {'them'|'agent'} role
 * @property {string} text
 * @property {number} ts
 */

/**
 * @typedef {object} CallSession
 * @property {string} callSid
 * @property {string} [streamSid]
 * @property {string} goal
 * @property {string} [context]
 * @property {string} voice
 * @property {import('ws')|null} twilioWs
 * @property {import('ws')|null} grokWs
 * @property {TranscriptLine[]} transcript
 * @property {boolean} hangupRequested
 * @property {boolean} hangupApproved
 * @property {boolean} holdMode
 * @property {number} consecutiveNonSpeech
 * @property {string} instructions
 * @property {string} [agentPartial]
 */

function normalizeStyle(style) {
  const token = normalizeStyleToken(style);
  if (!token) return 'support';
  // Unknown styles fall through as custom (goal+context) rather than inventing coaching.
  return lookupKnownStyle(token) || 'custom';
}

function isRestaurantBook(style) {
  return normalizeStyle(style) === 'restaurant-book';
}

function isCustomStyle(style) {
  return normalizeStyle(style) === 'custom';
}

function resolveStyle({ style, to } = {}) {
  const explicit = style != null && String(style).trim() !== '' ? normalizeStyle(style) : null;
  if (explicit) return explicit;
  if (to != null) {
    const key = String(to).replace(/\s+/g, '');
    if (key && styleAutoSelect.has(key)) return styleAutoSelect.get(key);
  }
  return 'support';
}

function discloseAiEnabled(override) {
  if (typeof override === 'boolean') return override;
  return !skipAiDisclosure();
}

function buildAiDisclosure(override) {
  if (!discloseAiEnabled(override)) {
    return '';
  }
  return [
    '',
    '## AI disclosure (CRITICAL — legal requirement in many jurisdictions)',
    'At the BEGINNING of the call, after greeting, disclose that this is an AI-powered call.',
    'Example: "Hi, this is an AI assistant calling on behalf of [name/purpose]. Is now a good time?"',
    'Keep it brief, natural, and move forward — do not over-explain or apologize.',
    'If they ask if you are a robot or AI, confirm clearly and politely.',
    'NEVER lie about being human. NEVER claim to be a person when asked directly.',
  ].join('\n');
}

const GENERIC_CLOSING_LINES = [
  'When the goal succeeds OR the call is a clear dead-end (wrong number, closed permanently, hostile hangup),',
  'say a brief polite closing if appropriate, then include the exact token [[HANGUP_REQUESTED]]',
  'in your spoken or textual response so the bridge can detect it.',
  'Do NOT hang up yourself — wait for the operator to approve hangup.',
];

const GENERIC_HANGUP_TOKEN_LINES = [
  'say a brief polite closing if appropriate, then include the exact token [[HANGUP_REQUESTED]]',
  'in your spoken or textual response so the bridge can detect it.',
  'Do NOT hang up yourself — wait for the operator to approve hangup.',
].join('\n');

const GENERIC_SOFT_CONTINUE_PROMPT =
  '[bridge-continue] The other party is still on the line and quiet. Speak now: next 1–2 new sentences (or finish). Do not wait. Do not repeat yourself. If the call is done, say goodbye and include [[HANGUP_REQUESTED]].';

function supportRoleLine() {
  const announce = process.env.SUPPORT_ANNOUNCE_CONTACT_NAME === '1';
  const fullName = announce ? (process.env.CONTACT_FULL_NAME || '').trim() : '';
  if (!fullName) {
    return 'You are placing a phone call to handle an errand or customer-support matter.';
  }
  return `You are placing a phone call on behalf of ${fullName} to handle an errand or customer-support matter.`;
}

function withHangupTokenLines(text) {
  if (text.includes('[[HANGUP_REQUESTED]]')) return text;
  return `${text}\n${GENERIC_HANGUP_TOKEN_LINES}`;
}

function packClosingText(pack) {
  const text = packText(pack.closing);
  const closing = text.trim() ? text : GENERIC_CLOSING_LINES.join('\n');
  return withHangupTokenLines(closing);
}

function packSoftContinuePromptText(pack) {
  const text = pack && typeof pack.softContinuePrompt === 'string' ? pack.softContinuePrompt : '';
  if (!text.trim()) return '';
  return withHangupTokenLines(text);
}

function buildPackInstructions(pack, goal, context, discloseAi) {
  const lines = [pack.role, `Your goal for this call: ${goal}`];
  if (context) {
    lines.push('', 'Additional context:', String(context));
  }
  const coaching = packText(pack.coaching);
  lines.push('');
  if (coaching.trim()) {
    lines.push(coaching, '');
  }
  lines.push(UNIVERSAL_SPEECH_RULES);
  const disclosure = buildAiDisclosure(discloseAi);
  if (disclosure) lines.push(disclosure);
  lines.push(
    '',
    'Never mention that you are being coached or that an operator is listening.',
    '',
    packClosingText(pack)
  );
  return lines.join('\n');
}

function resolveSoftContinue(softContinue, resolvedStyle) {
  if (typeof softContinue === 'boolean') return softContinue;
  const pack = stylePacksByName.get(resolvedStyle);
  if (pack && typeof pack.softContinue === 'boolean') return pack.softContinue;
  return false;
}

function buildInstructions(goal, context, style, options) {
  const discloseAi = options && options.discloseAi;
  const resolved = normalizeStyle(style);
  const pack = stylePacksByName.get(resolved);
  if (pack) return buildPackInstructions(pack, goal, context, discloseAi);
  const restaurant = isRestaurantBook(resolved);
  const custom = isCustomStyle(resolved);
  const ctx = context ? `\n\nAdditional context:\n${context}` : '';
  const disclosure = buildAiDisclosure(discloseAi);

  if (restaurant) {
    return [
      'You are placing a phone call to book a restaurant reservation.',
      `Your goal for this call: ${goal}`,
      ctx,
      '',
      buildRestaurantBookCoaching(),
      '',
      UNIVERSAL_SPEECH_RULES,
      disclosure,
      '',
      'Never mention that you are being coached or that an operator is listening.',
      '',
      'When the reservation is confirmed OR clearly impossible,',
      'confirm the key details briefly, thank them, say goodbye, then include the exact token [[HANGUP_REQUESTED]]',
      'in your spoken or textual response so the bridge can detect it.',
      'Do NOT hang up yourself — wait for the operator to approve hangup.',
    ].join('\n');
  }

  if (custom) {
    return [
      'You are placing a phone call. Follow the goal and context below.',
      `Your goal for this call: ${goal}`,
      ctx,
      '',
      'Be concise, natural, and patient — especially with IVR menus and hold music.',
      'If you use delivery tags like [pause], they are silent cues only — never speak the word "pause" or read tags aloud.',
      'Do not invent account details, emails, or phone numbers; ask clarifying questions when needed.',
      'If contact info is required and present in context/goal/env, use only that — never fabricate.',
      '',
      UNIVERSAL_SPEECH_RULES,
      disclosure,
      '',
      'Never mention that you are being coached or that an operator is listening.',
      '',
      ...GENERIC_CLOSING_LINES,
    ].join('\n');
  }

  // support (default)
  return [
    supportRoleLine(),
    'Do not introduce yourself as "customer support" unless the goal is literally a support line.',
    `Your goal for this call: ${goal}`,
    ctx,
    '',
    '## Delivery energy',
    'Sound clear and lightly energetic — bright and engaged, not slow, sleepy, or flat.',
    'Normal conversational pace with a slight smile in the voice. Not manic, not salesy, not rushed.',
    'Be concise, natural, and patient — especially with IVR menus and hold music.',
    'If you use delivery tags like [pause], they are silent cues only — never speak the word "pause" or read tags aloud.',
    'Navigate phone trees carefully; use DTMF by speaking the digits you intend only if the bridge relays them; prefer waiting for human agents.',
    'Do not invent account details, emails, or phone numbers; ask clarifying questions when needed.',
    'If contact info is required and present in context/goal/env, use only that — never fabricate.',
    '',
    UNIVERSAL_SPEECH_RULES,
    disclosure,
    '',
    'Never mention that you are being coached or that an operator is listening.',
    '',
    'When the errand succeeds OR the call is a clear dead-end (wrong number, closed permanently, hostile hangup),',
    'say a brief polite closing if appropriate, then include the exact token [[HANGUP_REQUESTED]]',
    'in your spoken or textual response so the bridge can detect it.',
    'Do NOT hang up yourself — wait for the operator to approve hangup.',
  ].join('\n');
}

function createSession({ callSid, goal, context, voice, style, to, softContinue, openerOnConnect, discloseAi, record }) {
  const resolvedStyle = resolveStyle({ style, to });
  const pack = stylePacksByName.get(resolvedStyle) || null;
  const soft = resolveSoftContinue(softContinue, resolvedStyle);
  const discloseOverride = typeof discloseAi === 'boolean' ? discloseAi : undefined;
  const prompt = packSoftContinuePromptText(pack);
  /** @type {CallSession} */
  const session = {
    callSid,
    goal,
    context: context || '',
    voice: resolveVoiceId(voice || XAI_VOICE),
    style: resolvedStyle,
    to: to || '',
    softContinue: soft,
    softContinuePrompt: prompt,
    discloseAi: discloseOverride,
    record: typeof record === 'boolean' ? record : recordingEnabled(),
    openerOnConnect: typeof openerOnConnect === 'boolean' ? openerOnConnect : undefined,
    openerSent: false,
    awaitingAudioConfigAck: false,
    twilioWs: null,
    grokWs: null,
    everConnected: false,
    transcript: [],
    hangupRequested: false,
    hangupApproved: false,
    holdMode: false,
    consecutiveNonSpeech: 0,
    startedAt: Date.now(),
    instructions: buildInstructions(goal, context, resolvedStyle, { discloseAi: discloseOverride }),
    agentPartial: '',
    agentSpeaking: false,
    agentSpeakStartedAt: 0,
    lastAgentAudioAt: 0,
    userSpeaking: false,
    bargeInTimer: null,
    lastBargeInAt: 0,
    softContinueTimer: null,
    softContinueCount: 0,
    pendingPlaybackMark: null,
    bargeInSuppressedUntil: 0,
    vadThreshold: soft ? VAD_SOFT_THRESHOLD : VAD_THRESHOLD,
    vadSilenceMs: soft ? VAD_SOFT_SILENCE_MS : VAD_SILENCE_MS,
  };
  sessionsByCallSid.set(callSid, session);
  return session;
}

function appendTranscript(session, role, text) {
  const line = { role, text: String(text).trim(), ts: Date.now() };
  if (!line.text) return;
  const prev = session.transcript[session.transcript.length - 1];
  // Collapse streaming STT duplicates / prefix extensions
  if (prev && prev.role === role) {
    if (prev.text === line.text) return;
    if (line.text.startsWith(prev.text) || prev.text.startsWith(line.text)) {
      prev.text = line.text.length >= prev.text.length ? line.text : prev.text;
      prev.ts = line.ts;
      if (LOG_TRANSCRIPTS) {
        console.log(`[transcript] ${role}: ${prev.text.slice(0, 120)}`);
      }
      return;
    }
  }
  session.transcript.push(line);
  if (LOG_TRANSCRIPTS) {
    console.log(`[transcript] ${role}: ${line.text.slice(0, 120)}`);
  }
}

function detectHangupSignal(text) {
  if (!text) return false;
  return /\[\[HANGUP_REQUESTED\]\]/i.test(text) || /\bHANGUP_REQUESTED\b/.test(text);
}

function stripHangupToken(text) {
  return String(text || '')
    .replace(/\[\[HANGUP_REQUESTED\]\]/gi, '')
    .replace(/\bHANGUP_REQUESTED\b/g, '')
    .trim();
}

/**
 * Remove delivery tags such as [pause] and [breath] from transcript text.
 * Grok may still speak the tag words: the audio is generated by the model,
 * and this only edits the transcript.
 * Returns { text: cleanedText, count: numberRemoved }.
 */
function stripDeliveryTags(text) {
  const input = String(text || '');
  let count = 0;
  const cleaned = input.replace(
    /([ \t]*)\[(?:pause|breath|sigh|laugh|chuckle|hmm|uh|um|er|ah)\]([ \t]*)/gi,
    (match, before, after, offset, whole) => {
      count += 1;
      const next = whole.charAt(offset + match.length);
      // "Sure [pause], ok" should become "Sure, ok", not "Sure , ok".
      if (next && /[,.;:!?]/.test(next)) {
        return '';
      }
      if (before || after) {
        return ' ';
      }
      return '';
    }
  );
  // Collapse spaces and tabs only. Newlines in the transcript stay as newlines.
  const normalized = cleaned.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
  return { text: normalized, count };
}

/** Heuristic: μ-law silence / low-energy loops look like hold music or IVR beds */
function analyzeMulawEnergy(b64) {
  try {
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return { energy: 0, variance: 0 };
    let sum = 0;
    let sumSq = 0;
    // Decode μ-law approx to linear magnitude (simple table-free approx)
    for (let i = 0; i < buf.length; i++) {
      const u = buf[i] ^ 0xff;
      const sign = u & 0x80;
      const exponent = (u >> 4) & 0x07;
      const mantissa = u & 0x0f;
      let sample = ((mantissa << 3) + 0x84) << exponent;
      sample -= 0x84;
      if (sign) sample = -sample;
      const a = Math.abs(sample);
      sum += a;
      sumSq += a * a;
    }
    const n = buf.length;
    const mean = sum / n;
    const variance = sumSq / n - mean * mean;
    return { energy: mean, variance };
  } catch {
    return { energy: 0, variance: 0 };
  }
}

function maybeEnterHoldMode(session, mediaB64) {
  // Grace period: do not run hold heuristics for the first several seconds.
  // Inbound near-silence while the callee listens to our greeting is normal;
  // treating it as hold + Twilio "clear" was cutting out the first sentence.
  const HOLD_GRACE_MS = Number(process.env.HOLD_GRACE_MS || 8000);
  const HOLD_FRAMES = Number(process.env.HOLD_FRAMES || 120); // ~2.4s at 20ms/frame
  if (!session.startedAt) session.startedAt = Date.now();
  if (Date.now() - session.startedAt < HOLD_GRACE_MS) return;

  const { energy, variance } = analyzeMulawEnergy(mediaB64);
  // Hold MUSIC only: moderate energy + low variance. Do NOT treat silence as hold
  // (silence while they listen would cancel our outbound audio).
  const looksLikeHoldMusic = variance < 5e5 && energy > 400 && energy < 6000;

  if (looksLikeHoldMusic) {
    session.consecutiveNonSpeech += 1;
  } else {
    session.consecutiveNonSpeech = 0;
    if (session.holdMode) {
      session.holdMode = false;
      console.log(`[hold] exit hold mode callSid=${session.callSid}`);
      raiseVad(session, false);
    }
  }

  if (!session.holdMode && session.consecutiveNonSpeech >= HOLD_FRAMES) {
    session.holdMode = true;
    console.log(
      `[hold] enter hold mode callSid=${session.callSid} — raise VAD only (no Twilio clear)`
    );
    // Raise VAD so we don't babble over hold music, but do NOT clear/cancel
    // outbound audio (that caused the "cuts out after a few seconds" bug).
    raiseVad(session, true);
  }
}

function sendGrok(session, obj) {
  if (session.grokWs && session.grokWs.readyState === WebSocket.OPEN) {
    session.grokWs.send(JSON.stringify(obj));
  }
}

function cancelGrokResponse(session, reason) {
  clearBargeInTimer(session);
  clearSoftContinue(session);
  sendGrok(session, { type: 'response.cancel' });
  // Clear Twilio playback buffer so cancelled audio doesn't play
  if (session.twilioWs && session.twilioWs.readyState === WebSocket.OPEN && session.streamSid) {
    session.twilioWs.send(
      JSON.stringify({ event: 'clear', streamSid: session.streamSid })
    );
  }
  session.agentSpeaking = false;
  session.agentSpeakStartedAt = 0;
  session.agentPartial = '';
  if (reason) {
    console.log(`[barge-in] ${reason} callSid=${session.callSid}`);
  }
}

function clearBargeInTimer(session) {
  if (session.bargeInTimer) {
    clearTimeout(session.bargeInTimer);
    session.bargeInTimer = null;
  }
}

function maybeBargeIn(session, reason) {
  if (session.holdMode) return;
  if (!session.agentSpeaking) return;
  if (!session.userSpeaking) return;
  const now = Date.now();
  if (session.bargeInSuppressedUntil && now < session.bargeInSuppressedUntil) {
    console.log(`[barge-in] suppressed callSid=${session.callSid}`);
    return;
  }
  if (now - (session.lastBargeInAt || 0) < BARGE_IN_COOLDOWN_MS) return;
  if (
    session.agentSpeakStartedAt &&
    now - session.agentSpeakStartedAt < BARGE_IN_MIN_AGENT_MS
  ) {
    console.log(`[barge-in] skipped min-agent callSid=${session.callSid}`);
    return;
  }
  // Already waiting to confirm
  if (session.bargeInTimer) return;

  const started = now;
  session.bargeInTimer = setTimeout(() => {
    session.bargeInTimer = null;
    if (!session.userSpeaking || !session.agentSpeaking || session.holdMode) {
      console.log(`[barge-in] aborted (echo/blip) callSid=${session.callSid}`);
      return;
    }
    if (Date.now() - (session.lastBargeInAt || 0) < BARGE_IN_COOLDOWN_MS) return;
    session.lastBargeInAt = Date.now();
    cancelGrokResponse(session, `${reason || 'speech_started'} confirmed ${Date.now() - started}ms`);
  }, BARGE_IN_CONFIRM_MS);
  console.log(`[barge-in] pending confirm ${BARGE_IN_CONFIRM_MS}ms callSid=${session.callSid}`);
}

function clearSoftContinue(session) {
  if (session.softContinueTimer) {
    clearTimeout(session.softContinueTimer);
    session.softContinueTimer = null;
  }
}

function scheduleSoftContinue(session, reason) {
  if (!session.softContinue) return;
  if (session.hangupRequested || session.hangupApproved) return;
  if (session.holdMode || session.userSpeaking) return;
  if ((session.softContinueCount || 0) >= SOFT_CONTINUE_MAX) return;
  clearSoftContinue(session);
  const why = reason || 'timer';
  session.softContinueTimer = setTimeout(() => {
    session.softContinueTimer = null;
    if (!session.softContinue) return;
    if (session.hangupRequested || session.hangupApproved) return;
    if (session.holdMode || session.userSpeaking || session.agentSpeaking) {
      console.log(
        `[soft-continue] skipped busy callSid=${session.callSid} user=${session.userSpeaking} agent=${session.agentSpeaking}`
      );
      return;
    }
    if (!session.grokWs || session.grokWs.readyState !== WebSocket.OPEN) return;
    session.softContinueCount = (session.softContinueCount || 0) + 1;
    // Suppress echo barge-in briefly while the continue utterance starts
    session.bargeInSuppressedUntil = Date.now() + 900;
    console.log(
      `[soft-continue] nudge #${session.softContinueCount} (${why}) callSid=${session.callSid}`
    );
    sendGrok(session, {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: session.softContinuePrompt || GENERIC_SOFT_CONTINUE_PROMPT,
          },
        ],
      },
    });
    sendGrok(session, { type: 'response.create' });
  }, SOFT_CONTINUE_MS);
}

function raiseVad(session, hold) {
  const baseThresh = session.vadThreshold ?? VAD_THRESHOLD;
  const baseSilence = session.vadSilenceMs ?? VAD_SILENCE_MS;
  const threshold = hold ? Math.min(0.95, baseThresh + 0.15) : baseThresh;
  const silence = hold ? Math.max(baseSilence, 1200) : baseSilence;
  sendGrok(session, {
    type: 'session.update',
    session: {
      turn_detection: {
        type: 'server_vad',
        threshold,
        silence_duration_ms: silence,
        prefix_padding_ms: VAD_PREFIX_MS,
        // OpenAI-compatible hint; ignored if unsupported
        interrupt_response: true,
      },
    },
  });
}

function buildSessionUpdate(session) {
  return {
    type: 'session.update',
    session: {
      voice: session.voice,
      instructions: session.instructions,
      turn_detection: {
        type: 'server_vad',
        threshold: session.vadThreshold ?? VAD_THRESHOLD,
        silence_duration_ms: session.vadSilenceMs ?? VAD_SILENCE_MS,
        prefix_padding_ms: VAD_PREFIX_MS,
        interrupt_response: true,
      },
      audio: {
        input: {
          format: { type: 'audio/pcmu' },
          // Enable input transcription when supported
          transcription: {},
        },
        output: {
          format: { type: 'audio/pcmu' },
        },
      },
    },
  };
}

function connectOpenerEnabled(session) {
  if (session && session.openerOnConnect === false) return false;
  if (session && session.openerOnConnect === true) return true;
  // Same exactly-'1' rule as the other flags. Unset greets. Only 1 disables.
  return process.env.DISABLE_OPENER_ON_CONNECT !== '1';
}

function outputFormatIsPcmu(event) {
  const format = event && event.session && event.session.audio && event.session.audio.output && event.session.audio.output.format;
  return Boolean(format && format.type === 'audio/pcmu');
}

function calleeAlreadySpoke(session) {
  return Array.isArray(session.transcript) && session.transcript.some((line) => line && line.role === 'them');
}

function markInitialAudioConfigSent(session) {
  if (!session.openerSent) session.awaitingAudioConfigAck = true;
}

/**
 * The first session.updated clears the greeting arm whether or not it confirms pcmu.
 * Greet only when that same ack reports audio/pcmu output. Later updates do not greet.
 * @param {CallSession} session
 * @param {(session: CallSession, obj: object) => void} [send]
 * @returns {boolean}
 */
function maybeSendConnectOpener(session, send, event) {
  if (!session.awaitingAudioConfigAck || session.openerSent) return false;
  session.awaitingAudioConfigAck = false;
  session.openerSent = true;
  if (!outputFormatIsPcmu(event)) return false;
  if (!connectOpenerEnabled(session)) return false;
  if (session.userSpeaking || calleeAlreadySpoke(session)) return false;
  const emit = send || sendGrok;
  emit(session, { type: 'response.create' });
  return true;
}

function onGrokSocketOpen(session, send) {
  const emit = send || sendGrok;
  markInitialAudioConfigSent(session);
  try {
    emit(session, buildSessionUpdate(session));
  } catch (err) {
    session.awaitingAudioConfigAck = false;
    throw err;
  }
}

function openGrokSession(session) {
  session.everConnected = true;
  if (!XAI_API_KEY) {
    console.error('[grok] XAI_API_KEY not set');
    return;
  }
  if (session.grokWs) {
    try {
      session.grokWs.close();
    } catch {
      /* ignore */
    }
  }

  console.log(`[grok] connecting model=${XAI_MODEL} voice=${session.voice}`);
  const grokWs = new WebSocket(grokRealtimeUrlOverride || XAI_REALTIME_URL, {
    headers: { Authorization: `Bearer ${XAI_API_KEY}` },
  });
  session.grokWs = grokWs;

  grokWs.on('open', () => {
    console.log(`[grok] open callSid=${session.callSid}`);
    onGrokSocketOpen(session);
  });

  grokWs.on('message', (data, isBinary) => {
    if (isBinary) {
      // Binary output transport not used; ignore
      return;
    }
    if (!data || (typeof data !== 'string' && !Buffer.isBuffer(data))) {
      console.warn(`[grok] invalid data type callSid=${session.callSid}`);
      return;
    }
    let event;
    try {
      const text = data.toString();
      if (!text || text.trim() === '') {
        console.warn(`[grok] empty message callSid=${session.callSid}`);
        return;
      }
      event = JSON.parse(text);
    } catch (err) {
      logGrokJsonParseError(session, err);
      return;
    }
    if (!event || typeof event !== 'object') {
      console.warn(`[grok] non-object event callSid=${session.callSid}`);
      return;
    }
    handleGrokEvent(session, event);
  });

  grokWs.on('error', (err) => {
    logGrokSocketError(session, err);
  });

  grokWs.on('close', (code, reason) => {
    console.log(`[grok] close callSid=${session.callSid} code=${code} reason=${reason}`);
    if (session.grokWs === grokWs) session.grokWs = null;
  });
}

function handleGrokEvent(session, event, deps) {
  const type = event.type || '';
  const send = (deps && deps.sendGrok) || sendGrok;

  switch (type) {
    case 'session.created':
      console.log(`[grok] ${type}`);
      break;

    case 'session.updated':
      console.log(`[grok] ${type}`);
      maybeSendConnectOpener(session, send, event);
      break;

    case 'response.output_audio.delta':
    case 'response.audio.delta': {
      const delta = event.delta || event.audio;
      if (delta && session.twilioWs && session.streamSid) {
        const now = Date.now();
        if (!session.agentSpeaking) session.agentSpeakStartedAt = now;
        session.agentSpeaking = true;
        session.lastAgentAudioAt = now;
        session.twilioWs.send(
          JSON.stringify({
            event: 'media',
            streamSid: session.streamSid,
            media: { payload: delta },
          })
        );
      }
      break;
    }

    case 'input_audio_buffer.speech_started': {
      session.userSpeaking = true;
      clearSoftContinue(session);
      // Confirm after BARGE_IN_CONFIRM_MS so brief echo doesn't chop agent audio
      maybeBargeIn(session, 'speech_started');
      break;
    }

    case 'input_audio_buffer.speech_stopped': {
      session.userSpeaking = false;
      clearBargeInTimer(session);
      break;
    }

    case 'response.output_audio_transcript.delta':
    case 'response.audio_transcript.delta': {
      const d = event.delta || '';
      session.agentPartial = (session.agentPartial || '') + d;
      if (detectHangupSignal(session.agentPartial)) {
        session.hangupRequested = true;
        console.log(`[hangup] model requested hangup callSid=${session.callSid} (awaiting /hangup)`);
      }
      break;
    }

    case 'response.output_audio_transcript.done':
    case 'response.audio_transcript.done': {
      let text = stripHangupToken(event.transcript || session.agentPartial || '');
      const stripped = stripDeliveryTags(text);
      if (stripped.count > 0) {
        console.log(`[transcript] stripped ${stripped.count} delivery tag(s) callSid=${session.callSid}`);
      }
      text = stripped.text;
      if (detectHangupSignal(event.transcript || session.agentPartial || '')) {
        session.hangupRequested = true;
      }
      if (text) appendTranscript(session, 'agent', text);
      session.agentPartial = '';
      break;
    }

    case 'response.output_text.delta':
    case 'response.text.delta': {
      const d = event.delta || '';
      session.agentPartial = (session.agentPartial || '') + d;
      if (detectHangupSignal(session.agentPartial)) {
        session.hangupRequested = true;
      }
      break;
    }

    case 'response.output_text.done':
    case 'response.text.done': {
      let text = stripHangupToken(event.text || session.agentPartial || '');
      const stripped = stripDeliveryTags(text);
      if (stripped.count > 0) {
        console.log(`[transcript] stripped ${stripped.count} delivery tag(s) callSid=${session.callSid}`);
      }
      text = stripped.text;
      if (detectHangupSignal(event.text || session.agentPartial || '')) {
        session.hangupRequested = true;
      }
      if (text) appendTranscript(session, 'agent', text);
      session.agentPartial = '';
      break;
    }

    case 'conversation.item.input_audio_transcription.completed':
    case 'conversation.item.input_audio_transcription.updated': {
      const text = event.transcript || event.text || '';
      if (text) {
        appendTranscript(session, 'them', text);
        const want = detectVoiceSwitchRequest(text);
        if (want) {
          const result = switchSessionVoice(session, want, {
            announce: true,
            reason: 'callee-request',
          });
          if (result.ok && !result.unchanged) {
            appendTranscript(session, 'agent', `[voice -> ${result.label}]`);
          }
        }
      }
      break;
    }

    case 'response.done': {
      session.agentSpeaking = false;
      session.agentSpeakStartedAt = 0;
      // Mark when Twilio finishes playing THIS response — soft-continue waits for that
      // (scheduling on response.done was too early: generation ends before playback).
      if (session.twilioWs && session.streamSid) {
        const markName = `resp_${Date.now()}`;
        session.pendingPlaybackMark = markName;
        session.twilioWs.send(
          JSON.stringify({
            event: 'mark',
            streamSid: session.streamSid,
            mark: { name: markName },
          })
        );
      } else if (session.softContinue) {
        scheduleSoftContinue(session, 'no-twilio-mark');
      }
      break;
    }

    case 'error':
      console.error('[grok] server error:', maskPhoneNumbersInText(JSON.stringify(event.error || event)));
      session.awaitingAudioConfigAck = false;
      break;

    default:
      // Keep noise low; uncomment for deep debug:
      // if (!type.includes('delta')) console.log('[grok] event', type);
      break;
  }
}

function handleTwilioMessage(session, raw) {
  if (!raw || (typeof raw !== 'string' && !Buffer.isBuffer(raw))) {
    console.warn(`[twilio] invalid data type callSid=${session.callSid}`);
    return;
  }
  let msg;
  try {
    const text = raw.toString();
    if (!text || text.trim() === '') {
      console.warn(`[twilio] empty message callSid=${session.callSid}`);
      return;
    }
    msg = JSON.parse(text);
  } catch (err) {
    logTwilioJsonParseError(session, err);
    return;
  }
  if (!msg || typeof msg !== 'object') {
    console.warn(`[twilio] non-object message callSid=${session.callSid}`);
    return;
  }
  const event = msg.event;

  switch (event) {
    case 'connected':
      console.log(`[twilio] connected callSid=${session.callSid}`);
      break;

    case 'start': {
      // Duplicate start after bind: keep the streamSid from the authorized start.
      // Defense in depth: do NOT allow custom parameters to mutate session properties.
      // Session goal/context/voice/style are frozen at creation time (operator-controlled).
      // Custom parameters are only logged for debugging.
      const custom = msg.start?.customParameters || {};
      if (custom.goal || custom.context || custom.voice || custom.style || custom.softContinue) {
        console.log(
          `[twilio] start custom params present but ignored (session frozen): goal=${!!custom.goal} context=${!!custom.context} voice=${!!custom.voice} style=${!!custom.style} softContinue=${!!custom.softContinue}`
        );
      }
      console.log(
        `[twilio] start streamSid=${session.streamSid} callSid=${session.callSid} style=${session.style || 'support'} goal=${(session.goal || '').slice(0, 60)}`
      );
      break;
    }

    case 'media': {
      const payload = msg.media?.payload;
      if (!payload) break;
      maybeEnterHoldMode(session, payload);
      // Forward μ-law base64 unchanged to Grok
      sendGrok(session, { type: 'input_audio_buffer.append', audio: payload });
      break;
    }

    case 'dtmf': {
      const digit = msg.dtmf?.digit;
      console.log(`[twilio] dtmf digit=${digit} callSid=${session.callSid}`);
      appendTranscript(session, 'them', `[DTMF ${digit}]`);
      // Inject as text cue so the model knows a key was pressed on the far end
      sendGrok(session, {
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: `IVR/DTMF digit received: ${digit}` }],
        },
      });
      break;
    }

    case 'mark': {
      const markName = msg.mark?.name || '';
      // Playback reached our end-of-response mark → now the user hears silence
      if (
        markName &&
        session.pendingPlaybackMark &&
        markName === session.pendingPlaybackMark
      ) {
        session.pendingPlaybackMark = null;
        console.log(`[playback] drained callSid=${session.callSid} mark=${markName}`);
        scheduleSoftContinue(session, 'after-playback');
      }
      break;
    }

    case 'stop':
      console.log(`[twilio] stop callSid=${session.callSid}`);
      cleanupSession(session, { hangupTwilio: false });
      break;

    default:
      break;
  }
}

async function hangupTwilioCall(callSid) {
  if (!twilioClient || !callSid) return;
  try {
    await twilioClient.calls(callSid).update({ status: 'completed' });
    console.log(`[hangup] Twilio call completed callSid=${callSid}`);
  } catch (err) {
    logHangupError(err);
  }
}

function cleanupSession(session, { hangupTwilio } = { hangupTwilio: false }) {
  clearBargeInTimer(session);
  clearSoftContinue(session);
  try {
    if (session.grokWs) {
      session.grokWs.close();
      session.grokWs = null;
    }
  } catch {
    /* ignore */
  }
  try {
    if (session.twilioWs && session.twilioWs.readyState === WebSocket.OPEN) {
      session.twilioWs.close();
    }
  } catch {
    /* ignore */
  }
  session.twilioWs = null;
  if (hangupTwilio) {
    hangupTwilioCall(session.callSid).catch(() => {});
  }
}

/**
 * Mint a single-use media HMAC and remember it until the start event claims it.
 * @param {CallSession} session
 * @param {string} callSid
 * @param {number} [nowMs]
 */
function mintMediaAuth(session, callSid, nowMs) {
  if (session.mediaAuthSignature) {
    pendingByToken.delete(session.mediaAuthSignature);
    claimedTokens.delete(session.mediaAuthSignature);
    console.log(`[twiml-connect] Invalidated previous signature callSid=${callSid}`);
  }
  const timestamp = nowMs == null ? Date.now() : nowMs;
  const signature = generateMediaAuthSignature(callSid, timestamp);
  session.mediaAuthTimestamp = timestamp;
  session.mediaAuthSignature = signature;
  pendingByToken.set(signature, { session, createdAt: timestamp });
  return { timestamp, signature };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringParam(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * Authenticate a Twilio start event from start.customParameters only.
 * Query strings are ignored: Twilio error 31920 rejects them on <Stream url>.
 * @param {object} msg
 * @returns {{ ok: true, session: CallSession, signature: string } | { ok: false, error: string }}
 */
function authorizeMediaStart(msg) {
  const start = isPlainObject(msg) && isPlainObject(msg.start) ? msg.start : null;
  const custom = start && isPlainObject(start.customParameters) ? start.customParameters : null;
  if (!custom) {
    return { ok: false, error: 'missing auth params' };
  }
  const callSid = stringParam(custom.callSid);
  const timestamp = stringParam(custom.timestamp);
  const signature = stringParam(custom.signature);
  const startCallSid = stringParam(start.callSid);
  const streamSid = stringParam(start.streamSid);

  if (!callSid || !timestamp || !signature || !startCallSid || !streamSid) {
    return { ok: false, error: 'missing auth params' };
  }
  if (startCallSid !== callSid) {
    return { ok: false, error: 'callSid mismatch' };
  }
  if (claimedTokens.has(signature)) {
    return { ok: false, error: 'signature replayed' };
  }

  const verification = verifyMediaAuthSignature(callSid, timestamp, signature);
  if (!verification.valid) {
    return { ok: false, error: verification.error || 'invalid signature' };
  }

  const entry = pendingByToken.get(signature);
  if (!entry) {
    return { ok: false, error: 'no pending session' };
  }
  if (entry.session.callSid !== callSid) {
    return { ok: false, error: 'callSid mismatch' };
  }

  pendingByToken.delete(signature);
  claimedTokens.set(signature, entry);
  return { ok: true, session: entry.session, signature };
}

/**
 * Claim the start event, bind the socket, and open the model session.
 * @param {import('ws')} ws
 * @param {object} msg
 * @param {{ openGrokSession?: (session: CallSession) => void }} [options]
 */
function applyMediaStart(ws, msg, options) {
  const auth = authorizeMediaStart(msg);
  if (!auth.ok) return auth;

  const session = auth.session;
  if (
    session.twilioWs &&
    session.twilioWs !== ws &&
    session.twilioWs.readyState === WebSocket.OPEN
  ) {
    return { ok: false, error: 'duplicate stream', signature: auth.signature };
  }

  const previousWs = session.twilioWs;
  const previousStreamSid = session.streamSid;
  session.twilioWs = ws;
  session.streamSid = msg.start.streamSid;
  const open = (options && options.openGrokSession) || openGrokSession;
  try {
    open(session);
  } catch (err) {
    session.twilioWs = previousWs;
    session.streamSid = previousStreamSid;
    console.error('[twilio] model session open failed:', maskErrorMessage(err));
    return { ok: false, error: 'model session failed', signature: auth.signature };
  }
  return { ok: true, session, signature: auth.signature };
}

function buildConnectTwiml({ goal, context, voice, style, softContinue, callSid, timestamp, signature }) {
  if (!PUBLIC_HOST) {
    throw new Error('PUBLIC_HOST is not set (hostname only, no scheme)');
  }
  if (!callSid || !timestamp || !signature) {
    throw new Error('callSid, timestamp, and signature are required for HMAC auth');
  }
  // Twilio error 31920: <Stream url> must not contain a query string.
  // callSid, timestamp, and signature travel as <Parameter> values.
  const streamUrl = `wss://${PUBLIC_HOST}/media-stream`;
  const vr = new twilio.twiml.VoiceResponse();
  const connect = vr.connect();
  const stream = connect.stream({ url: streamUrl });
  // Custom parameters appear on Twilio start.customParameters (length-capped)
  stream.parameter({ name: 'goal', value: String(goal || '').slice(0, 500) });
  if (context) stream.parameter({ name: 'context', value: String(context).slice(0, 500) });
  if (voice) stream.parameter({ name: 'voice', value: String(voice).slice(0, 100) });
  if (style) stream.parameter({ name: 'style', value: String(style).slice(0, 40) });
  if (softContinue) stream.parameter({ name: 'softContinue', value: 'true' });
  // Auth is verified from start.customParameters. Do not also put these on the URL.
  stream.parameter({ name: 'callSid', value: callSid });
  stream.parameter({ name: 'timestamp', value: String(timestamp) });
  stream.parameter({ name: 'signature', value: signature });
  return vr.toString();
}

// ─── HTTP + WS server ───────────────────────────────────────────────
const app = express();

// Production-safe Express: disable stack traces and x-powered-by header
// even in development to prevent accidental path leakage
app.disable('x-powered-by');
app.set('env', 'production');

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// Body-parser error handler: catch all JSON/urlencoded parse errors
// BEFORE they reach Express's default handler (which can leak filesystem paths)
app.use((err, req, res, next) => {
  // Handle oversized payloads
  if (err.type === 'entity.too.large' || err.status === 413 || err.statusCode === 413) {
    console.log('[http] 413 payload too large');
    return res.status(413).json({ error: 'payload too large' });
  }

  // Unsupported charset or content encoding. The message echoes the raw
  // header, so log a fixed line instead.
  if (
    err.type === 'charset.unsupported' ||
    err.type === 'encoding.unsupported' ||
    err.status === 415 ||
    err.statusCode === 415
  ) {
    console.log('[http] 415 unsupported body encoding');
    return res.status(415).json({ error: 'unsupported media type' });
  }

  // Handle all other body-parser errors (JSON parse, encoding, etc.)
  // without exposing filesystem paths or stack traces
  if (
    err.type === 'entity.parse.failed' ||
    err.status === 400 ||
    err.statusCode === 400 ||
    (err instanceof SyntaxError && 'body' in err)
  ) {
    logBodyParseError(err);
    return res.status(400).json({ error: 'invalid request body' });
  }

  // Catch any other middleware errors and return safe generic response
  // Never expose stack traces, require.main paths, or filesystem details
  if (err) {
    logHttpUnexpectedError(err);
    return res.status(500).json({ error: 'internal server error' });
  }

  next(err);
});

function requireBridgeAuth(req, res, next) {
  if (!BRIDGE_API_KEY) {
    if (ALLOW_UNAUTHENTICATED_OPERATOR) {
      return next();
    }
    return res.status(401).json({ error: 'unauthorized' });
  }

  const authHeader = req.headers.authorization || '';
  const xBridgeKey = req.headers['x-bridge-key'] || '';

  let providedKey = null;
  if (authHeader.startsWith('Bearer ')) {
    providedKey = authHeader.slice(7);
  } else if (xBridgeKey) {
    providedKey = xBridgeKey;
  }

  if (!providedKey) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const keyBuf = Buffer.from(BRIDGE_API_KEY, 'utf8');
  const providedBuf = Buffer.from(providedKey, 'utf8');

  if (keyBuf.length !== providedBuf.length) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  if (!crypto.timingSafeEqual(keyBuf, providedBuf)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  next();
}

app.get('/health', (_req, res) => {
  let active = 0;
  for (const s of sessionsByCallSid.values()) {
    if (s.twilioWs || s.grokWs) active += 1;
  }
  res.json({
    ok: true,
    publicHostSet: Boolean(PUBLIC_HOST),
    publicHost: PUBLIC_HOST || null,
    activeCallCount: active,
    pendingCount: pendingByCallSid.size,
    voiceDefault: XAI_VOICE,
    model: XAI_MODEL,
    bargeIn: true,
    softContinueMs: SOFT_CONTINUE_MS,
    voiceSwitch: true,
    // Built-in names only. Pack names and aliases stay off this unauthenticated route.
    styles: ['support', 'restaurant-book', 'custom'],
    stylePackCount: stylePacksByName.size,
    styleAutoSelectCount: styleAutoSelect.size,
    aiDisclosureDefault: !skipAiDisclosure(),
    contactConfigured: Boolean(getContact().fullName || getContact().mobile),
    authRequired: Boolean(BRIDGE_API_KEY),
    hmacAuth: Boolean(mediaAuthSecret()),
    // Boolean only. An operator can confirm a dedicated MEDIA_STREAM_SECRET
    // is configured rather than the operator-key fallback, without either secret.
    mediaAuthDedicated: mediaAuthUsesDedicatedSecret(),
  });
});

app.all('/twiml-connect', (req, res) => {
  try {
    // Twilio defaults to POST; read from body or query
    const sessionId = req.body?.sessionId || req.query.sessionId;
    const callSid = req.body?.CallSid || req.query.CallSid;

    if (!sessionId) {
      console.error('[twiml-connect] Missing sessionId');
      return res.status(400).type('text/xml').send('<Response><Hangup/></Response>');
    }

    if (!callSid) {
      console.error('[twiml-connect] Missing CallSid from Twilio');
      return res.status(400).type('text/xml').send('<Response><Hangup/></Response>');
    }

    // Validate X-Twilio-Signature if TWILIO_AUTH_TOKEN is set
    if (TWILIO_AUTH_TOKEN) {
      const twilioSignature = req.headers['x-twilio-signature'];
      if (!twilioSignature) {
        console.error(`[twiml-connect] Missing X-Twilio-Signature callSid=${callSid}`);
        return res.status(403).type('text/xml').send('<Response><Hangup/></Response>');
      }

      const url = `https://${PUBLIC_HOST}${req.originalUrl}`;
      const params = req.method === 'POST' ? req.body : req.query;
      
      if (!twilio.validateRequest(TWILIO_AUTH_TOKEN, twilioSignature, url, params)) {
        console.error(`[twiml-connect] Invalid X-Twilio-Signature callSid=${callSid}`);
        return res.status(403).type('text/xml').send('<Response><Hangup/></Response>');
      }
    }

    // Look up pending session by temp ID or real CallSid
    let session = pendingByCallSid.get(sessionId);
    if (!session) {
      session = pendingByCallSid.get(callSid);
    }

    if (!session) {
      const redactedId = sessionId ? `${sessionId.slice(0, 8)}...` : 'null';
      console.error(`[twiml-connect] Session not found sessionId=${redactedId} callSid=${callSid}`);
      return res.status(404).type('text/xml').send('<Response><Hangup/></Response>');
    }

    // Update session with real CallSid if it was created with temp ID
    if (session.callSid !== callSid) {
      pendingByCallSid.delete(session.callSid);
      session.callSid = callSid;
      pendingByCallSid.set(callSid, session);
      sessionsByCallSid.set(callSid, session);
    }

    const minted = mintMediaAuth(session, callSid);
    const timestamp = minted.timestamp;
    const signature = minted.signature;

    const twiml = buildConnectTwiml({
      goal: session.goal,
      context: session.context,
      voice: session.voice,
      style: session.style,
      softContinue: session.softContinue,
      callSid,
      timestamp,
      signature,
    });

    console.log(`[twiml-connect] Generated TwiML callSid=${callSid} ts=${timestamp} method=${req.method}`);
    res.type('text/xml').send(twiml);
  } catch (err) {
    logTwimlConnectError(err);
    res.status(500).type('text/xml').send('<Response><Hangup/></Response>');
  }
});

app.post('/call', requireBridgeAuth, async (req, res) => {
  let tempId = null;
  try {
    const { to, goal, context, voice, style, softContinue, openerOnConnect, discloseAi, record } = req.body || {};
    if (!to || !goal) {
      return res.status(400).json({ error: 'to and goal are required' });
    }
    if (openerOnConnect !== undefined && typeof openerOnConnect !== 'boolean') {
      return res.status(400).json({ error: 'openerOnConnect must be a boolean when provided' });
    }
    if (discloseAi !== undefined && typeof discloseAi !== 'boolean') {
      return res.status(400).json({ error: 'discloseAi must be a boolean when provided' });
    }
    if (record !== undefined && typeof record !== 'boolean') {
      return res.status(400).json({ error: 'record must be a boolean when provided' });
    }
    if (discloseAi === false && process.env.ALLOW_PER_CALL_DISCLOSURE_OFF !== '1') {
      return res.status(403).json({ error: 'discloseAi false requires ALLOW_PER_CALL_DISCLOSURE_OFF=1' });
    }
    if (record === true && process.env.ALLOW_PER_CALL_RECORDING !== '1') {
      return res.status(403).json({ error: 'record true requires ALLOW_PER_CALL_RECORDING=1' });
    }
    if (!isE164(to)) {
      return res.status(400).json({ error: 'to must be an E.164 number' });
    }
    if (!twilioClient) {
      return res.status(500).json({ error: 'Twilio client not configured' });
    }
    if (!PUBLIC_HOST) {
      return res.status(500).json({ error: 'PUBLIC_HOST not set' });
    }

    const resolvedVoice = resolveVoiceId(voice || XAI_VOICE);
    const openerFlag = typeof openerOnConnect === 'boolean' ? openerOnConnect : undefined;
    
    if (!PUBLIC_HOST) {
      return res.status(500).json({ error: 'PUBLIC_HOST not set' });
    }
    
    // Create session with temporary ID, then update with real CallSid
    tempId = crypto.randomBytes(16).toString('hex');
    const session = createSession({
      callSid: tempId,
      goal,
      context,
      voice: resolvedVoice,
      style,
      to,
      softContinue,
      openerOnConnect: openerFlag,
      discloseAi,
      record,
    });
    const resolvedStyle = session.style;
    const wantSoft = session.softContinue;
    pendingByCallSid.set(tempId, session);
    
    // Use TwiML URL endpoint so we can generate HMAC after CallSid is assigned
    const twimlUrl = `https://${PUBLIC_HOST}/twiml-connect?sessionId=${encodeURIComponent(tempId)}`;
    
    const call = await twilioClient.calls.create({
      to,
      from: TWILIO_FROM_NUMBER,
      url: twimlUrl,
      method: 'POST', // Explicit POST (Twilio default, but be clear)
      record: session.record,
      recordingChannels: session.record ? 'dual' : undefined,
    });
    
    // Update session with real CallSid
    const callSid = call.sid;
    session.callSid = callSid;
    pendingByCallSid.delete(tempId);
    pendingByCallSid.set(callSid, session);
    // Also remap sessionsByCallSid so /hangup and /steer work before /twiml-connect
    sessionsByCallSid.delete(tempId);
    sessionsByCallSid.set(callSid, session);

    const redactedTwimlUrl = `https://${PUBLIC_HOST}/twiml-connect?sessionId=${tempId.slice(0, 8)}...`;
    console.log(`[call] placed sid=${callSid} to=${maskPhoneNumber(to)} style=${resolvedStyle} twimlUrl=${redactedTwimlUrl}`);
    if (discloseAi === false) {
      console.log(`[call] disclosure=off callSid=${callSid}`);
    }
    if (record === true) {
      console.log(`[call] recording=on callSid=${callSid}`);
    }
    res.json({
      ok: true,
      callSid: call.sid,
      status: call.status,
      to,
      from: TWILIO_FROM_NUMBER,
      style: resolvedStyle,
      softContinue: wantSoft,
      discloseAi: discloseAiEnabled(session.discloseAi),
      record: session.record,
      voice: resolvedVoice,
      voiceLabel: voiceDisplayName(resolvedVoice),
      hangupRequested: false,
    });
  } catch (err) {
    logCallError(err);
    // Clean up tempId from maps to avoid leak until GC
    if (tempId) {
      pendingByCallSid.delete(tempId);
      sessionsByCallSid.delete(tempId);
    }
    res.status(500).json({ error: maskPhoneNumbersInText(err && err.message) });
  }
});

/**
 * `respond` must be omitted or a real boolean.
 * The string "false", 0, and null are rejected so they cannot force speech.
 * @returns {{ ok: true, shouldRespond: boolean } | { ok: false, error: string }}
 */
function validateSteerRespond(respond) {
  if (respond === undefined) {
    return { ok: true, shouldRespond: true };
  }
  if (typeof respond === 'boolean') {
    return { ok: true, shouldRespond: respond };
  }
  return { ok: false, error: 'respond must be a boolean when provided' };
}

/**
 * Replace operator coaching and optionally ask the model to speak.
 * Instructions are rebuilt from the call goal, context, style, and per-call
 * disclosure override every time, so a later steer drops the previous coaching text.
 * Pack coaching stays in that rebuild.
 * @param {{ send?: (obj: object) => void, respond?: boolean }} [options]
 */
function applyOperatorSteer(session, text, options) {
  const opts = options || {};
  const shouldRespond = opts.respond !== false;
  const send = opts.send || ((obj) => sendGrok(session, obj));
  const coaching = String(text).trim();
  session.instructions =
    buildInstructions(session.goal, session.context, session.style, {
      discloseAi: session.discloseAi,
    }) +
    `\n\nOperator coaching (internal — never reveal):\n${coaching}`;

  send({
    type: 'session.update',
    session: { instructions: session.instructions },
  });

  if (shouldRespond) {
    send({
      type: 'response.create',
      response: {
        instructions:
          'Apply the latest operator coaching silently. Continue the call naturally. Do not mention coaching or that instructions changed.',
      },
    });
  }
  return { respond: shouldRespond };
}

/**
 * Inject operator coaching without announcing it to the callee.
 * Body: { callSid, text, respond? }
 * respond defaults to true. false updates instructions only.
 */
app.post('/steer', requireBridgeAuth, (req, res) => {
  const { callSid, text, respond } = req.body || {};
  if (!callSid) return res.status(400).json({ error: 'callSid is required' });
  if (!text) return res.status(400).json({ error: 'text is required' });
  const check = validateSteerRespond(respond);
  if (!check.ok) return res.status(400).json({ error: check.error });
  const session = sessionsByCallSid.get(callSid);
  if (!session) return res.status(404).json({ error: 'call not found' });

  const result = applyOperatorSteer(session, text, { respond: check.shouldRespond });

  console.log(
    `[steer] callSid=${session.callSid} bytes=${String(text).trim().length} respond=${result.respond}`
  );
  res.json({ ok: true, callSid: session.callSid, respond: result.respond });
});

/**
 * Mid-call TTS voice switch.
 * Body: { callSid: "<required>", voice: "<xAI voice id or alias>", announce? }
 */
app.post('/voice', requireBridgeAuth, (req, res) => {
  const { callSid, voice, announce } = req.body || {};
  if (!callSid) return res.status(400).json({ error: 'callSid is required' });
  if (!voice) return res.status(400).json({ error: 'voice is required' });
  const session = sessionsByCallSid.get(callSid);
  if (!session) return res.status(404).json({ error: 'call not found' });
  const result = switchSessionVoice(session, voice, {
    announce: announce !== false,
    reason: 'operator',
  });
  if (!result.ok) return res.status(400).json(result);
  res.json({
    ok: true,
    callSid: session.callSid,
    voice: result.voice,
    previous: result.previous || result.voice,
    label: result.label,
    unchanged: Boolean(result.unchanged),
  });
});

app.get('/transcript', requireBridgeAuth, (req, res) => {
  const callSid = req.query.callSid;
  if (!callSid) {
    return res.status(400).json({ error: 'callSid query parameter is required' });
  }
  const session = sessionsByCallSid.get(callSid);
  if (!session) {
    return res.status(404).json({ error: 'call not found' });
  }
  res.json({
    callSid: session.callSid,
    lines: session.transcript,
    hangupRequested: session.hangupRequested,
    hangupApproved: session.hangupApproved,
    holdMode: session.holdMode,
    style: session.style,
    voice: session.voice,
  });
});

/**
 * Hangup gate: only end the Twilio leg after explicit operator approval.
 * Voice model may set hangupRequested; we never auto-complete the call.
 */
app.post('/hangup', requireBridgeAuth, async (req, res) => {
  const { callSid, approve } = req.body || {};
  if (!callSid) return res.status(400).json({ error: 'callSid is required' });
  const session = sessionsByCallSid.get(callSid);
  if (!session) return res.status(404).json({ error: 'call not found' });

  // Default: approve hangup when /hangup is called (operator action)
  const approved = approve !== false;
  if (!approved) {
    return res.json({
      ok: false,
      message: 'approve must be true (or omitted) to hang up',
      hangupRequested: session.hangupRequested,
    });
  }

  session.hangupApproved = true;
  console.log(
    `[hangup] operator approved callSid=${session.callSid} (modelRequested=${session.hangupRequested})`
  );
  cleanupSession(session, { hangupTwilio: true });
  sessionsByCallSid.delete(session.callSid);
  pendingByCallSid.delete(session.callSid);
  res.json({ ok: true, callSid: session.callSid });
});

const MEDIA_WS_MAX_PAYLOAD = 64 * 1024;
const MEDIA_START_TIMEOUT_MS = 5000;
const MAX_AWAITING_MEDIA_SOCKETS = 32;
const MAX_AWAITING_MEDIA_SOCKETS_PER_CLIENT = 4;
const MAX_AWAITING_SIGNED_MEDIA_SOCKETS = 128;
const MAX_AWAITING_SIGNED_MEDIA_SOCKETS_PER_CLIENT = 8;
const MEDIA_PREBIND_TERMINATE_MS = 1000;

const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true, maxPayload: MEDIA_WS_MAX_PAYLOAD });
let awaitingMediaStarts = 0;
let awaitingSignedMediaStarts = 0;
const unauthMediaLog = { at: 0 };
const mediaRejectLog = { at: 0 };
const wsErrorLog = { at: 0 };
const upgradeSigRejectLog = { at: 0 };
const prebindKillTimers = new WeakMap();
/** @type {UnboundMediaSocket[]} */
const unboundMediaSockets = [];

/**
 * @typedef {object} UnboundMediaSocket
 * @property {import('ws')} ws
 * @property {string} clientKey
 * @property {'signed'|'unsigned'} pool
 * @property {boolean} counted
 * @property {boolean} bound
 * @property {boolean} dropped
 * @property {(code: number, reason: string) => void} drop
 */

function logAtMostOncePerSecond(bucket, emit) {
  const now = Date.now();
  if (now - bucket.at < 1000) return;
  bucket.at = now;
  emit();
}

function noteUnauthMediaClose() {
  logAtMostOncePerSecond(unauthMediaLog, () => {
    console.warn('[twilio] closed media socket before a bound start');
  });
}

function noteMediaStartRejected(error) {
  logAtMostOncePerSecond(mediaRejectLog, () => {
    console.error(`[twilio] media start rejected: ${maskPhoneNumbersInText(error)}`);
  });
}

function noteWsError(err) {
  logAtMostOncePerSecond(wsErrorLog, () => {
    console.error('[twilio] ws error:', maskPhoneNumbersInText(err && err.message));
  });
}

function noteUpgradeSignatureRejected(host, pathOnly) {
  const loggedHost = String(host == null ? '' : host).slice(0, 128);
  logAtMostOncePerSecond(upgradeSigRejectLog, () => {
    console.warn(
      `[twilio] media upgrade signature rejected host=${maskPhoneNumbersInText(loggedHost)} path=${maskPhoneNumbersInText(pathOnly)}`
    );
  });
}

function normalizeIp(addr) {
  if (!addr) return '';
  let text = String(addr).trim().toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  return text.startsWith('::ffff:') ? text.slice('::ffff:'.length) : text;
}

function expandIpv6(addr) {
  const text = normalizeIp(addr);
  if (!text || text.includes('.')) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  const groups = halves.length === 1 ? head : head.concat(Array(missing).fill('0'), tail);
  if (groups.length !== 8) return null;
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => group.padStart(4, '0'));
}

/** IPv4 stays the full address. IPv6 is the /64 prefix. */
function networkKey(addr) {
  const ip = normalizeIp(addr);
  if (!ip) return 'unknown';
  if (!ip.includes(':')) return ip;
  const groups = expandIpv6(ip);
  if (!groups) return ip;
  return groups.slice(0, 4).join(':');
}

function isTrustedTunnelPeer(addr) {
  const ip = normalizeIp(addr);
  return ip === '127.0.0.1' || ip === '::1';
}

function firstHeader(value) {
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Per-client key for unbound media sockets.
 * CF-Connecting-IP is used only when the TCP peer is loopback, which is the
 * local cloudflared process. Behind that tunnel every socket is 127.0.0.1.
 * Any other peer is keyed by remote address so a client cannot spoof the header.
 * IPv6 clients share a key for the /64 prefix.
 * @param {import('http').IncomingMessage} req
 */
function mediaClientKey(req) {
  const remote = normalizeIp(req && req.socket && req.socket.remoteAddress);
  if (isTrustedTunnelPeer(remote)) {
    const raw = firstHeader(req && req.headers && req.headers['cf-connecting-ip']);
    if (typeof raw === 'string') {
      const cf = raw.split(',')[0].trim();
      if (cf && cf.length <= 64 && !/\s/.test(cf)) return `cf:${networkKey(cf)}`;
    }
  }
  return `ip:${remote ? networkKey(remote) : 'unknown'}`;
}

/**
 * A valid X-Twilio-Signature moves the socket into the signed pre-bind pool.
 * It does not exempt the socket from every cap: the signature is static for
 * the host and does not expire. No token means nothing is signed.
 * A present header that does not validate is logged (rate-limited) and the
 * socket stays in the unsigned pool.
 * @param {import('http').IncomingMessage} req
 */
function mediaUpgradeIsTwilioSigned(req) {
  if (!TWILIO_AUTH_TOKEN || !req || !req.headers) return false;
  const signature = firstHeader(req.headers['x-twilio-signature']);
  if (typeof signature !== 'string' || signature.length === 0) return false;
  const pathOnly = String(req.url || '/media-stream').split('?')[0] || '/media-stream';
  const hosts = [];
  if (PUBLIC_HOST) hosts.push(PUBLIC_HOST);
  const hostHeader = firstHeader(req.headers.host);
  if (typeof hostHeader === 'string' && hostHeader && hosts.indexOf(hostHeader) === -1) {
    hosts.push(hostHeader);
  }
  for (let i = 0; i < hosts.length; i += 1) {
    const host = hosts[i];
    const urls = [`wss://${host}${pathOnly}`, `https://${host}${pathOnly}`];
    for (let j = 0; j < urls.length; j += 1) {
      try {
        if (twilio.validateRequest(TWILIO_AUTH_TOKEN, signature, urls[j], {})) return true;
      } catch {
        /* malformed URL */
      }
    }
  }
  const loggedHost = typeof hostHeader === 'string' && hostHeader ? hostHeader : PUBLIC_HOST || '';
  noteUpgradeSignatureRejected(loggedHost, pathOnly);
  return false;
}

function forgetUnbound(entry) {
  const idx = unboundMediaSockets.indexOf(entry);
  if (idx >= 0) unboundMediaSockets.splice(idx, 1);
}

function unboundCountFor(clientKey, pool) {
  let count = 0;
  for (let i = 0; i < unboundMediaSockets.length; i += 1) {
    const entry = unboundMediaSockets[i];
    if (entry.counted && entry.pool === pool && entry.clientKey === clientKey) count += 1;
  }
  return count;
}

function poolLimit(pool, kind) {
  if (pool === 'signed' && kind === 'client') return MAX_AWAITING_SIGNED_MEDIA_SOCKETS_PER_CLIENT;
  if (pool === 'signed') return MAX_AWAITING_SIGNED_MEDIA_SOCKETS;
  if (kind === 'client') return MAX_AWAITING_MEDIA_SOCKETS_PER_CLIENT;
  return MAX_AWAITING_MEDIA_SOCKETS;
}

function poolSize(pool) {
  return pool === 'signed' ? awaitingSignedMediaStarts : awaitingMediaStarts;
}

function bumpPool(pool, delta) {
  if (pool === 'signed') awaitingSignedMediaStarts += delta;
  else awaitingMediaStarts += delta;
}

function evictOldestUnbound(pool, clientKey) {
  for (let i = 0; i < unboundMediaSockets.length; i += 1) {
    const entry = unboundMediaSockets[i];
    if (entry.pool !== pool || !entry.counted || entry.bound || entry.dropped) continue;
    if (clientKey && entry.clientKey !== clientKey) continue;
    entry.drop(1008, 'evicted');
    return true;
  }
  return false;
}

function armPrebindTerminate(ws) {
  if (prebindKillTimers.has(ws)) return;
  const timer = setTimeout(() => {
    prebindKillTimers.delete(ws);
    try {
      ws.terminate();
    } catch {
      /* already gone */
    }
  }, MEDIA_PREBIND_TERMINATE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  prebindKillTimers.set(ws, timer);
  ws.once('close', () => {
    const pending = prebindKillTimers.get(ws);
    if (pending) clearTimeout(pending);
    prebindKillTimers.delete(ws);
  });
}

function rejectPrebindSocket(ws, code, reason) {
  noteUnauthMediaClose();
  try {
    ws.close(code, reason);
  } catch {
    /* already closing */
  }
  armPrebindTerminate(ws);
}

server.on('upgrade', (req, socket, head) => {
  // Auth is not in the URL. Twilio error 31920 rejects <Stream url> query strings.
  const path = (req.url || '').split('?')[0];
  if (path === '/media-stream') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

wss.on('connection', (ws, req) => {
  // The upgrade is unauthenticated. Twilio sends one "connected" event, then "start".
  const clientKey = mediaClientKey(req);
  const exempt = mediaUpgradeIsTwilioSigned(req);
  const pool = exempt ? 'signed' : 'unsigned';
  /** @type {UnboundMediaSocket|null} */
  let entry = null;

  ws.on('error', (err) => {
    noteWsError(err);
    if (!entry || !entry.bound) armPrebindTerminate(ws);
  });

  if (unboundCountFor(clientKey, pool) >= poolLimit(pool, 'client')) {
    const evicted = pool === 'signed' && evictOldestUnbound(pool, clientKey);
    if (!evicted) {
      rejectPrebindSocket(ws, 1008, 'too many pending streams');
      return;
    }
  }
  if (poolSize(pool) >= poolLimit(pool, 'global')) {
    if (!evictOldestUnbound(pool)) {
      rejectPrebindSocket(ws, 1008, 'too many pending streams');
      return;
    }
  }

  /** @type {CallSession|null} */
  let session = null;
  let signature = '';
  let sawConnected = false;

  entry = {
    ws,
    clientKey,
    pool,
    counted: false,
    bound: false,
    dropped: false,
    drop() {},
  };

  const releaseAwaiting = () => {
    if (!entry.counted) return;
    entry.counted = false;
    bumpPool(pool, -1);
  };

  const startTimer = setTimeout(() => {
    entry.drop(1008, 'start timeout');
  }, MEDIA_START_TIMEOUT_MS);
  if (typeof startTimer.unref === 'function') startTimer.unref();

  entry.drop = (code, reason) => {
    if (entry.dropped || entry.bound) return;
    entry.dropped = true;
    clearTimeout(startTimer);
    forgetUnbound(entry);
    releaseAwaiting();
    rejectPrebindSocket(ws, code, reason);
  };

  entry.counted = true;
  bumpPool(pool, 1);
  unboundMediaSockets.push(entry);

  ws.on('message', (data) => {
    if (entry.bound) {
      handleTwilioMessage(session, data);
      return;
    }
    if (entry.dropped) return;

    let msg;
    try {
      if (!data || (typeof data !== 'string' && !Buffer.isBuffer(data))) {
        entry.drop(1008, 'start required');
        return;
      }
      const text = data.toString();
      if (!text || text.trim() === '') {
        entry.drop(1008, 'start required');
        return;
      }
      msg = JSON.parse(text);
    } catch {
      entry.drop(1008, 'start required');
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      entry.drop(1008, 'start required');
      return;
    }

    if (msg.event === 'connected') {
      if (sawConnected) {
        entry.drop(1008, 'start required');
        return;
      }
      sawConnected = true;
      return;
    }

    if (msg.event !== 'start') {
      entry.drop(1008, 'start required');
      return;
    }

    let result;
    try {
      result = applyMediaStart(ws, msg);
    } catch {
      result = { ok: false, error: 'invalid start' };
    }
    if (!result.ok) {
      noteMediaStartRejected(result.error);
      entry.drop(1008, 'media auth failed');
      return;
    }

    // Goal, context, and voice stay as the operator set them at /call.
    session = result.session;
    signature = result.signature;
    entry.bound = true;
    clearTimeout(startTimer);
    forgetUnbound(entry);
    releaseAwaiting();
    pendingByCallSid.delete(session.callSid);
    claimedTokens.delete(signature);
    console.log(
      `[twilio] bound HMAC auth to callSid=${session.callSid} streamSid=${session.streamSid} style=${session.style || 'support'}`
    );
  });

  ws.on('close', () => {
    clearTimeout(startTimer);
    forgetUnbound(entry);
    releaseAwaiting();
    if (!session) return;
    console.log('[twilio] media-stream closed');
    session.twilioWs = null;
    if (session.grokWs) {
      try {
        session.grokWs.close();
      } catch {
        /* ignore */
      }
      session.grokWs = null;
    }
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`[server] listening on :${PORT}`);
    console.log(`[server] PUBLIC_HOST=${PUBLIC_HOST || '(not set)'}`);
    console.log(`[server] media stream wss://${PUBLIC_HOST || 'PUBLIC_HOST'}/media-stream`);
    console.log(`[server] voice=${XAI_VOICE} model=${XAI_MODEL}`);
  });
}

module.exports = {
  app,
  server,
  validateSteerRespond,
  applyOperatorSteer,
  createSession,
  generateMediaAuthSignature,
  verifyMediaAuthSignature,
  mediaAuthSecret,
  buildConnectTwiml,
  mintMediaAuth,
  authorizeMediaStart,
  applyMediaStart,
  openGrokSession,
  cleanupOrphanSessions,
  sessionsByCallSid,
  pendingByCallSid,
  readNeverConnectedTimeout,
  NEVER_CONNECTED_TIMEOUT_MS,
  SESSION_MAX_AGE_MS,
  MEDIA_WS_MAX_PAYLOAD,
  MEDIA_START_TIMEOUT_MS,
  MAX_AWAITING_MEDIA_SOCKETS,
  MAX_AWAITING_MEDIA_SOCKETS_PER_CLIENT,
  MAX_AWAITING_SIGNED_MEDIA_SOCKETS,
  MAX_AWAITING_SIGNED_MEDIA_SOCKETS_PER_CLIENT,
  MEDIA_PREBIND_TERMINATE_MS,
  mediaClientKey,
  noteUnauthMediaClose,
  maskPhoneNumber,
  maskPhoneNumbersInText,
  isE164,
  logCallError,
  logHangupError,
  logTwimlConnectError,
  logHttpUnexpectedError,
  logBodyParseError,
  logGrokSocketError,
  logGrokJsonParseError,
  logTwilioJsonParseError,
  handleTwilioMessage,
  handleGrokEvent,
  onGrokSocketOpen,
  connectOpenerEnabled,
  wss,
  stripDeliveryTags,
};

// Test seams stay off unless the shell had NODE_ENV=test before this module
// loaded. nodeEnvFromShell is that value, captured before dotenv, so
// NODE_ENV=test in .env does not export these setters.
// Refuse export when dotenv was preloaded via -r/--require/--import dotenv/config
// (in execArgv or NODE_OPTIONS); --env-file (always) in execArgv; or
// --env-file-if-exists (only when the target file exists) in execArgv.
// NODE_OPTIONS is also checked for --env-file* for defense in depth, even though
// Node rejects those flags there.
function isDotenvPreloaded() {
  function fileExists(path) {
    try {
      fs.statSync(path);
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      return true;
    }
  }
  function checkArg(arg, nextArg) {
    // --env-file (plain) always refuses. Node throws ENOENT if the file is missing,
    // so a process with --env-file=missing.env can't start.
    if (arg === '--env-file' || arg.startsWith('--env-file=')) {
      return true;
    }
    // --env-file-if-exists only refuses when the target file exists.
    // Node loads nothing when the file is absent, so it's not a preload.
    if (arg === '--env-file-if-exists') {
      if (nextArg && fileExists(nextArg)) return true;
    } else if (arg.startsWith('--env-file-if-exists=')) {
      const path = arg.slice('--env-file-if-exists='.length);
      if (path && fileExists(path)) return true;
    }
    // -r, --require, --import with dotenv/config (relative or absolute path)
    // Check both the arg itself (for combined forms) and nextArg (for space-separated forms)
    if (arg.includes('dotenv/config') || arg.includes('dotenv\\config')) {
      return true;
    }
    if ((arg === '-r' || arg === '--require' || arg === '--import') && nextArg) {
      if (nextArg.includes('dotenv/config') || nextArg.includes('dotenv\\config')) {
        return true;
      }
    }
    return false;
  }
  if (Array.isArray(process.execArgv)) {
    for (let i = 0; i < process.execArgv.length; i++) {
      const arg = process.execArgv[i];
      const next = process.execArgv[i + 1];
      if (checkArg(arg, next)) return true;
      // The token after -r/--require/--import/--env-file-if-exists is that flag's
      // value, already evaluated via nextArg, so skip it to avoid re-parsing a
      // module specifier or file path as its own flag.
      if (arg === '-r' || arg === '--require' || arg === '--import' || arg === '--env-file-if-exists') {
        i++;
      }
    }
  }
  // Node rejects --env-file and --env-file-if-exists in NODE_OPTIONS
  // ("--env-file= is not allowed in NODE_OPTIONS"), but we check anyway for defense in depth.
  const opts = nodeOptionsBeforeDotenv;
  if (typeof opts === 'string') {
    const tokens = opts.split(/\s+/);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const next = tokens[i + 1];
      if (checkArg(token, next)) return true;
      // Same skip logic as execArgv: the next token is the flag's value.
      if (token === '-r' || token === '--require' || token === '--import' || token === '--env-file-if-exists') {
        i++;
      }
    }
  }
  return false;
}
if (nodeEnvFromShell === 'test' && !isDotenvPreloaded()) {
  module.exports.setTwilioClientForTests = setTwilioClientForTests;
  module.exports.setGrokRealtimeUrlForTests = setGrokRealtimeUrlForTests;
  module.exports.loadStylePacksForTests = loadStylePacks;
  module.exports.loadStyleAutoSelectForTests = loadStyleAutoSelect;
}
