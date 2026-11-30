# RailSaathi AI gateway (Cloudflare Workers, Free plan)

A small, separately deployed Worker that is RailSaathi's **cloud tier** (P1). It holds the provider credentials and talks
to the providers, and does nothing else:

| Endpoint | Provider | Model |
|---|---|---|
| `POST /api/v1/stt` | Deepgram pre-recorded `POST /v1/listen` | `nova-3`, `language=multi` (English, Hindi, Tamil, code-switching) |
| `POST /api/v1/llm` | Gemini Developer API `generateContent` | `gemini-3.1-flash-lite` (configurable, Flash allowlist only) |
| `POST /api/v1/tts` | Deepgram Aura-2 `POST /v1/speak` (English) and Flux TTS `POST /v2/speak` (Hindi, Tamil) | `aura-2-thalia-en`, `flux-anjali-hi`, `flux-kavya-ta` |

There are no other endpoints: no health, model, capability or language listing. `OPTIONS` answers CORS preflight.
Railway logic (sessions, intents, journeys, delays, navigation, ticketing, live data) stays in RailSaathi. How RailSaathi
uses this and falls back when it fails: [../docs/AI_GATEWAY.md](../docs/AI_GATEWAY.md).

```
RailSaathi backend ──Bearer token──▶ Worker ──▶ auth ─▶ validate ─▶ reserve quota (Durable Object, SQLite) ─▶ provider ─▶ settle
                                                                     ▲ one atomic transaction
```

## Zero-payment policy (read before deploying)

This project must never cost money. The code enforces conservative limits, but **the accounts are the real guarantee**:

1. **Cloudflare:** Workers **Free** plan. Do not add a payment method or subscribe to Workers Paid. On Free, exceeding
   a limit makes requests fail (RailSaathi then falls back); it never bills. Only SQLite-backed Durable Objects are used,
   the only kind the Free plan allows.
2. **Deepgram:** use the introductory credits only. **Do not add a payment method**, so usage can never continue past the
   credits. Set `DEEPGRAM_CREDIT_LIMIT_USD` to *below* the credit actually shown in your Deepgram console.
3. **Gemini:** create the API key in Google AI Studio for a project **without Cloud Billing**. Never enable billing on
   that project: with billing on, the same key bills at paid rates. On the free tier Google may use prompts and
   answers to improve its products (that is Google's documented free-tier term).
4. Nothing upgrades automatically. There is no paid fallback provider.

The cost counters are estimates (Deepgram's per-unit prices are config values, not read from Deepgram). They are a second
line of defence, not a billing guarantee.

## Deploy

```bash
cd railsaathi-gateway
npm install
npm run typecheck
npm test                                  # mocked providers only; no network
npx wrangler login
npx wrangler whoami                       # check the account; confirm it is on the Workers Free plan in the dashboard
npx wrangler secret put DEEPGRAM_API_KEY
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GATEWAY_TOKENS    # paste the output of: openssl rand -hex 32   (comma-separate several to rotate)
npx wrangler secret put IP_HASH_SALT      # optional: any random string
npx wrangler deploy
```

`wrangler deploy` prints the URL, `https://railsaathi-ai-gateway.<your-subdomain>.workers.dev`. Configure RailSaathi
(backend `.env` or the deployment's secret store, never the repository):

```env
AI_GATEWAY_URL=https://railsaathi-ai-gateway.<your-subdomain>.workers.dev
AI_GATEWAY_TOKEN=<the same token you put in GATEWAY_TOKENS>
```

Local run: `cp .dev.vars.example .dev.vars`, fill it, `npm run dev` (serves `http://localhost:8787` with a local
Durable Object; set `AI_GATEWAY_URL=http://localhost:8787` in RailSaathi). `npm run build:check` bundles without deploying.

### Emergency kill switch

```bash
echo on | npx wrangler secret put KILL_SWITCH      # every request: 503 service_disabled, no provider call
npx wrangler secret delete KILL_SWITCH             # back on
```

Per capability: set `STT_ENABLED`, `LLM_ENABLED` or `TTS_ENABLED` to `"false"` in `wrangler.jsonc` and redeploy. RailSaathi
falls back to its local and browser tiers in all cases.

## Authentication and abuse protection

- **Trusted (production):** RailSaathi's backend sends `Authorization: Bearer <token>`; the token is one of the
  `GATEWAY_TOKENS` secret (each at least 32 characters, compared in constant time). A wrong token is always refused.
- **Guest (keyless evaluation):** with `GUEST_MODE=true`, a request *without* an `Authorization` header is served as an
  anonymous guest with tight limits (`GUEST_*`). Off by default. **Anonymous access cannot fully prevent quota abuse:**
  anyone who finds the URL can use the guest budget. Turn it on only for an evaluation window and keep its daily caps small.
- CORS, the `Origin` header and RailSaathi's own session tokens are **not** authorization. `ALLOWED_ORIGINS` is empty by
  default because RailSaathi calls the gateway from its backend, not from the browser.
- Per-IP rate limit (`CF-Connecting-IP`, stored only as a salted hash), daily caps per capability, a lifetime Deepgram
  cost cap, payload validation, a task allowlist, a Flash-only model allowlist, fixed upstream URLs, one attempt per
  call with a timeout (no retries), and sanitized errors (upstream bodies, headers and keys are never returned or logged).
- Unauthenticated or malformed requests are rejected before touching the quota store or a provider. They still count
  toward Cloudflare's 100,000 requests per day on the Free plan; past that, Workers answers with an error and RailSaathi
  falls back.

## Limits

All in `wrangler.jsonc` `vars`. Values are clamped to safe ranges in `src/config.ts`; lower them freely.

| Var | Default | Meaning |
|---|---|---|
| `MAX_AUDIO_BYTES` | 1000000 | largest upload |
| `MAX_AUDIO_SECONDS` | 20 | longest audio (exact for WAV and Ogg/Opus, read from the header) |
| `STT_MIN_BYTES_PER_SECOND` | 2000 | worst-case bitrate for reserving WebM/MP4 audio, whose duration the Worker cannot read cheaply |
| `MAX_TTS_CHARS` | 500 | longest text to speak |
| `MAX_LLM_INPUT_CHARS` | 8000 | conversation text per LLM call |
| `LLM_MAX_OUTPUT_TOKENS_CAP` | 1024 | per-task output budget: voice 512, journey extraction and ticketing 1024 (Gemini counts thinking tokens against it; the existing extraction already allows 800) |
| `IP_REQUESTS_PER_MINUTE` / `GUEST_REQUESTS_PER_MINUTE` | 15 / 6 | per IP for guests (the lower of the two) |
| `TRUSTED_REQUESTS_PER_MINUTE` | 60 | per IP for the trusted backend, which carries every passenger's traffic from one IP |
| `DAILY_STT_SECONDS` / `DAILY_TTS_CHARS` / `DAILY_LLM_REQUESTS` | 3600 / 30000 / 100 | global, reset 00:00 UTC |
| `GUEST_DAILY_*` | 600 / 5000 / 30 | guest share of the above |
| `DEEPGRAM_CREDIT_LIMIT_USD` | 150 | lifetime estimated Deepgram spend; never reset by redeploying |
| `DEEPGRAM_STT_USD_PER_MINUTE` / `DEEPGRAM_TTS_USD_PER_1K_CHARS` | 0.0092 / 0.05 | estimate rates: set them to Deepgram's current prices or higher |
| `*_TIMEOUT_MS` | 9000 (STT) / 12000 (TTS) / 7000 (LLM) | per provider call; TTS is longer because Flux voices (Hindi, Tamil) take several seconds per sentence |
| `GEMINI_MODEL` / `GEMINI_ALLOWED_MODELS` | `gemini-3.1-flash-lite` (cheapest stable free-tier Flash-Lite; `gemini-3.5-flash-lite`, `gemini-3.8-flash` also allowed) | must be on the allowlist and a Flash model, else the LLM endpoint is disabled |
| `DEEPGRAM_REGION` | `in` (wrangler.jsonc; code default `global`) | Deepgram API host: `global` api.deepgram.com, `in` api.in.deepgram.com, `eu`, `au`. A fixed list; anything else means `global` |
| `GEMINI_FALLBACK_MODEL` | `gemini-3.5-flash-lite` | tried once, in the time left, when the main model is overloaded, rate limited or refuses a call; must be on the allowlist and a Flash model (empty or invalid: no fallback) |
| `GEMINI_THINKING_LEVEL` | `low` | `low`, `medium`, `high`, or empty to omit (set it empty for a model without thinking levels; `minimal` is rejected by 3.8 Flash) |

How the quota works: before a provider call, one SQLite transaction in the `QuotaGuard` Durable Object checks the rate
window, the daily caps and the lifetime cap and charges a reservation. The Durable Object runs one request at a time and
the transaction has no `await`, so concurrent requests cannot overspend. After the call the reservation is settled to the
provider's reported usage (Deepgram `metadata.duration`, `dg-char-count`). It is refunded only when the provider refused
the request outright (4xx); timeouts and 5xx stay charged because they may have been billed. Every forwarded LLM call
counts, even a failed one. A Deepgram 402 (credits exhausted) becomes `quota_exceeded`, never a top-up.

Do not rename `QuotaGuard` or remove its migration in `wrangler.jsonc`: that would create a new, empty object and reset
the lifetime counter.

## API

Every response has `X-Request-Id` (yours if you send a valid `X-Request-Id`, else generated) and `Cache-Control: no-store`.
Errors: `{"success": false, "error": {"code", "message", "retryable"}, "request_id"}`.

**STT.** `POST /api/v1/stt?language=auto|en|hi|ta`, body = the recording, `Content-Type` = its type (`audio/webm`,
`audio/ogg`, `audio/mp4`, `audio/wav`, `audio/mpeg`, `audio/flac`, `audio/aac`; checked against the file's magic bytes;
no transcoding). `language` is a hint (`language_hint`); recognition stays multilingual.
`200 {"success": true, "transcript", "detected_language", "confidence", "audio_seconds", "provider": "deepgram", "model", "request_id"}`.
`detected_language`, `confidence` and `audio_seconds` are `null` when Deepgram did not return them; an empty transcript
means no speech was recognised.

**LLM.** `POST /api/v1/llm`, `{"task", "messages", "tools"?}`. Tasks (prompts and schemas are RailSaathi's own, exported
to `src/tasks/generated/` by `backend/scripts/export_gateway_tasks.py`):

| Task | Input | Output |
|---|---|---|
| `voice_intent` | one user message (RailSaathi's fenced utterance) | `tool_calls: [{"name": "classify_command", "args": {intent, parameters, confidence}}]`, intent checked against the allowlist |
| `journey_extract` | one user message (RailSaathi's extraction payload) | `json`: the IntentUpdate object (Gemini structured output) |
| `ticketing_guidance` | conversation (`user`, `assistant` with `tool_calls`/`provider_state`, `tool` with `tool_results`); `tools` is a subset of RailSaathi's ticketing tools | `text` and/or `tool_calls` (names limited to the requested tools) and opaque `provider_state` to send back on the next round |

A request with any other key (`model`, `system`, a URL, ...) is refused. The model can only *request* tool calls;
RailSaathi validates and runs them. No Google Search grounding, URL context or code execution is ever enabled.
Context-aware clarification is not a separate task: RailSaathi picks clarifying questions deterministically, and
`journey_extract` receives the pending field.

**TTS.** `POST /api/v1/tts`, `{"text", "language": "en"|"hi"|"ta", "speed"?: 0.5..1.5}` → MP3 (`audio/mpeg`), header
`X-Provider`. The voice comes from `TTS_VOICES` and must end in `-<language>`; a language with no voice, or a voice the
account cannot use (Flux Tamil voices are Early Access), is `422 unsupported_language`, never a different-language
voice. `speed` is sent only for `TTS_SPEED_LANGUAGES` (default English), rounded to Deepgram's 0.05 steps. Flux Tamil has
no text normalization: digits and abbreviations are read as written.

| Code | Status | RailSaathi does |
|---|---|---|
| `invalid_request`, `invalid_task` | 400 | treats as its own bug; falls back |
| `invalid_audio`, `unsupported_audio`, `audio_too_long`, `payload_too_large` | 400/415/413 | tries the next speech provider for this utterance |
| `unsupported_language` | 422 | uses the next TTS provider for that language |
| `unauthorized` | 401 | pauses the capability 10 min; falls back |
| `rate_limited`, `provider_rate_limited` | 429 | pauses 1 min; falls back |
| `quota_exceeded` | 429 | pauses 10 min; falls back |
| `service_disabled`, `capability_disabled`, `provider_not_configured` | 503 | pauses 10 min; falls back |
| `provider_timeout` | 504 | counts toward a 3-failure breaker; falls back |
| `provider_auth_failed`, `provider_rejected`, `provider_unavailable`, `provider_error`, `invalid_provider_response`, `quota_unavailable`, `internal_error` | 5xx | same |

## Tests

`npm test` runs 46 tests with **mocked** providers and the real quota SQL on `node:sqlite`: endpoints, validation,
oversized and invalid audio, task and model allowlists, unsupported languages, provider auth failure, timeout and rate
limit, persistent and concurrent quota, credit cap, refunds, kill switch, guest mode, CORS, and a scan proving no secret
appears in any response, header or log. No test calls Deepgram or Google.

Real-provider smoke test, after deploying with real secrets (a few requests, a few seconds of audio and about 30 characters):

```bash
GW=https://railsaathi-ai-gateway.<sub>.workers.dev; T=<token>
curl -s -X POST "$GW/api/v1/llm" -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -d '{"task":"voice_intent","messages":[{"role":"user","text":"next step"}]}'
curl -s -X POST "$GW/api/v1/tts" -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -d '{"text":"Platform nine is on your left.","language":"en"}' -o speech.mp3
curl -s -X POST "$GW/api/v1/stt?language=en" -H "Authorization: Bearer $T" -H 'Content-Type: audio/mpeg' --data-binary @speech.mp3
```
