#!/usr/bin/env bash
set -euo pipefail
PORT="${PORT:-3000}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"

# Same gate as ops/common.sh: only expose a bridge whose /health reports authRequired true.
bridge_requires_auth() {
  local body
  body="$(curl -sf --max-time 2 "http://127.0.0.1:${PORT}/health")" || return 1
  [[ -n "${body}" && -n "${NODE_BIN}" ]] || return 1
  printf '%s' "${body}" | "${NODE_BIN}" -e '
    let raw = "";
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => {
      try {
        process.exit(JSON.parse(raw).authRequired === true ? 0 : 1);
      } catch {
        process.exit(1);
      }
    });
  '
}

if ! bridge_requires_auth; then
  echo "Refusing to start cloudflared: http://127.0.0.1:${PORT}/health did not report authRequired true. Set BRIDGE_API_KEY and start the bridge first." >&2
  exit 1
fi

if command -v cloudflared >/dev/null 2>&1; then
  exec cloudflared tunnel --url "http://127.0.0.1:${PORT}"
elif [ -x "${HOME}/.local/bin/cloudflared" ]; then
  exec "${HOME}/.local/bin/cloudflared" tunnel --url "http://127.0.0.1:${PORT}"
else
  echo "cloudflared not found. Install from Cloudflare docs." >&2
  exit 1
fi
