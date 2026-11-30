# RailSaathi: the whole app (React UI + FastAPI API) in ONE image, zero setup.
#   docker build -t railsaathi .
#   docker run -p 8080:8080 railsaathi          -> http://localhost:8080
# Render/Cloud platforms set $PORT; default 8080. nginx serves the UI and proxies /api to uvicorn on 127.0.0.1:8000.
# No secrets are baked in. Optional runtime env: AI_GATEWAY_TOKEN, SESSION_SIGNING_KEY, RAILRADAR_API_KEY, ...

# ---- 1. frontend build (same-origin: relative /api paths) ----
FROM node:20-alpine AS web
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
ENV VITE_API_BASE_URL=""
RUN npm run build && rm -rf dist/.vite && find dist -name '*.map' -delete

# ---- 2. backend dependencies ----
FROM python:3.12-slim-bookworm AS api
COPY --from=ghcr.io/astral-sh/uv:0.5 /uv /uvx /bin/
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app
COPY backend/pyproject.toml backend/uv.lock backend/.python-version ./
# Local speech (faster-whisper and its native deps) is skipped: ~200 MB, and voice falls back to the browser's speech.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-project \
      --no-install-package faster-whisper --no-install-package ctranslate2 \
      --no-install-package onnxruntime --no-install-package av
COPY backend/app ./app
COPY backend/data ./data
# Ticketing knowledge base is built at image time; the runtime opens it read-only.
RUN .venv/bin/python -m app.knowledge.ingest data/knowledge/railsaathi.db

# ---- 3. runtime ----
FROM python:3.12-slim-bookworm AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends nginx-light gettext-base \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system app && useradd --system --gid app --home-dir /app --shell /usr/sbin/nologin app

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    PATH="/app/.venv/bin:$PATH" \
    PORT=8080 \
    APP_ENV=production \
    RAILWAY_DATA_MODE=ntes \
    ALL_INDIA_STATIONS=true \
    VOICE_LOCAL_ENABLED=false \
    VOICE_STT_ORDER=gateway,browser \
    VOICE_TTS_ORDER=gateway,browser \
    AI_GATEWAY_ENABLED=true \
    AI_GATEWAY_URL=https://railsaathi-ai-gateway.aman705749.workers.dev

WORKDIR /app
COPY --from=api --chown=app:app /app /app
# Knowledge base: opened read-only by the app and not writable by its user.
RUN chown -R root:root /app/data/knowledge && chmod -R a-w,a+rX /app/data/knowledge

COPY --from=web /app/dist /usr/share/nginx/html
COPY frontend/nginx/default.conf.template /etc/nginx/default.conf.template
COPY frontend/nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY frontend/nginx/15-resolver.envsh /etc/nginx/15-resolver.envsh
COPY deploy/nginx.conf /etc/nginx/nginx.conf
COPY deploy/entrypoint.sh /entrypoint.sh
RUN chmod 0755 /entrypoint.sh && mkdir -p /tmp/nginx && chown -R app:app /tmp/nginx

USER app
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request,os; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\",\"8080\")}/api/health', timeout=4)" || exit 1
ENTRYPOINT ["/entrypoint.sh"]
