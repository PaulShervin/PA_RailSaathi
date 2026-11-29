# RailSaathi AI backend. Multi-stage: resolve dependencies with uv, run as a non-root user.
# Build:  docker build -t railsaathi-backend ./backend
# Run:    docker run --rm -p 8080:8080 -e RAILWAY_DATA_MODE=demo railsaathi-backend

FROM python:3.12-slim-bookworm AS builder

COPY --from=ghcr.io/astral-sh/uv:0.5 /uv /uvx /bin/

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never

WORKDIR /app

# Install dependencies first so this layer is cached independently of source changes.
COPY pyproject.toml uv.lock .python-version ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-project

# Speech model (Phase 1 local STT): faster-whisper multilingual "base", int8, pinned to one Hugging Face revision and
# baked into the image so runtime inference never touches the network. Needs internet at BUILD time only. The sanity
# load fails the build on a bad download instead of failing at the first spoken command.
ARG WHISPER_REPO=Systran/faster-whisper-base
ARG WHISPER_REVISION=ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66
RUN .venv/bin/python -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='${WHISPER_REPO}', revision='${WHISPER_REVISION}', local_dir='/opt/models/faster-whisper-base', allow_patterns=['config.json','model.bin','tokenizer.json','vocabulary.txt'])"  && rm -rf /opt/models/faster-whisper-base/.cache  && .venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('/opt/models/faster-whisper-base', device='cpu', compute_type='int8', local_files_only=True); print('whisper model loads offline')"

COPY app ./app
COPY data ./data

# Build the ticketing knowledge base from app/knowledge/seed_data.py. The runtime opens it read-only.
RUN .venv/bin/python -m app.knowledge.ingest data/knowledge/railsaathi.db


FROM python:3.12-slim-bookworm AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/app/.venv/bin:$PATH" \
    PORT=8080 \
    APP_ENV=production

# eSpeak NG: offline text-to-speech (English, Hindi, Tamil voice data ships in espeak-ng-data). libgomp1: OpenMP runtime
# for CTranslate2 (the wheel normally bundles it; kept so a different wheel build cannot break the import).
RUN apt-get update  && apt-get install -y --no-install-recommends espeak-ng libgomp1  && rm -rf /var/lib/apt/lists/*  && for v in en-in ta hi; do printf 'test' | espeak-ng -v "$v" --stdout | head -c 4 | grep -q RIFF || { echo "espeak-ng voice $v missing" >&2; exit 1; }; done  && printf 'வணக்கம்' | espeak-ng -v ta --stdout | head -c 4 | grep -q RIFF

RUN groupadd --system app && useradd --system --gid app --home-dir /app --shell /usr/sbin/nologin app

WORKDIR /app
COPY --from=builder --chown=app:app /app /app
# Model weights: root-owned and read-only (the app only reads them); HF_HUB_OFFLINE keeps libraries off the network.
COPY --from=builder /opt/models /opt/models
RUN chmod -R a-w,a+rX /opt/models
ENV VOICE_STT_MODEL_DIR=/opt/models/faster-whisper-base     HF_HUB_OFFLINE=1
# Defence in depth: the knowledge base is opened read-only by the app and is also not writable by its user.
RUN chown -R root:root /app/data/knowledge && chmod -R a-w,a+rX /app/data/knowledge

USER app
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request,os; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\",\"8080\")}/api/health', timeout=4)" || exit 1

# One worker per container: Cloud Run scales by adding instances. Sessions are still in-process
# until Phase 2 (Redis), so the Phase 1 service runs with max-instances=1.
CMD ["sh", "-c", "exec python -m uvicorn app.main:create_app --factory --host 0.0.0.0 --port ${PORT} --workers 1 --proxy-headers --forwarded-allow-ips='*'"]
