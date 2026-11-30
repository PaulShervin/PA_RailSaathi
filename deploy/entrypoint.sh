#!/bin/sh
# Single-container supervisor: uvicorn (API) on 127.0.0.1:8000 + nginx (SPA + /api proxy) on $PORT.
# Exits as soon as either process dies so the platform restarts the container.
set -eu

export PORT="${PORT:-8080}"
export BACKEND_URL="${BACKEND_URL:-http://127.0.0.1:8000}"

# Never baked into the image: a fresh random key per container start unless the operator supplies one.
# (Sessions are in-memory, so they die with the container anyway.)
if [ -z "${SESSION_SIGNING_KEY:-}" ]; then
  SESSION_SIGNING_KEY="$(python -c 'import secrets; print(secrets.token_urlsafe(48))')"
  export SESSION_SIGNING_KEY
fi

# nginx: resolver (from the shared helper) + render the site template into a writable dir.
. /etc/nginx/15-resolver.envsh
mkdir -p /tmp/nginx/conf.d
envsubst '${PORT} ${BACKEND_URL} ${NGINX_RESOLVER}' \
  < /etc/nginx/default.conf.template > /tmp/nginx/conf.d/default.conf

python -m uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000 --workers 1 \
  --proxy-headers --forwarded-allow-ips='*' &
API_PID=$!

nginx -c /etc/nginx/nginx.conf -g 'daemon off;' &
NGX_PID=$!

trap 'kill "$API_PID" "$NGX_PID" 2>/dev/null || true' TERM INT
# POSIX sh has no `wait -n`: poll until one of them exits.
while kill -0 "$API_PID" 2>/dev/null && kill -0 "$NGX_PID" 2>/dev/null; do
  sleep 2
done
echo "a child process exited; shutting down" >&2
kill "$API_PID" "$NGX_PID" 2>/dev/null || true
exit 1
