# Three-tier AI: cloud gateway, on-premise, browser and rules

RailSaathi's voice and language features use three tiers, chosen **independently for each capability**: a failing
LLM never turns off cloud speech, and a failing cloud voice never turns off the cloud LLM.

| Capability | Tier 1: cloud (gateway) | Tier 2: on-premise | Tier 3: final fallback | Always |
|---|---|---|---|---|
| Listening (STT) | Deepgram Nova-3 Multilingual | Faster Whisper `base` (backend) | browser `SpeechRecognition` | typing |
| Understanding (LLM) | Gemini Flash-Lite (`gemini-3.1-flash-lite`) | existing chain: Gemini on Vertex and/or local Ollama, when configured | deterministic parser, rule-based extractor, rule-based ticketing agent | |
| Speaking (TTS) | Deepgram Flux TTS | eSpeak NG (backend) | browser `speechSynthesis` | the reply on screen |

The cloud tier is the separately deployed Cloudflare Worker in [`railsaathi-gateway/`](../railsaathi-gateway/README.md).
It only talks to the providers. Everything railway (sessions, conversation memory, intent and action validation,
journeys, delays, navigation, ticketing guidance, live data, the voice lifecycle) stays in RailSaathi.

```
browser ──/api/voice/transcribe──▶ backend ProviderRegistry ──▶ gateway ──▶ Deepgram   ──fail──▶ local Whisper ──fail──▶ 503: client uses browser STT
browser ──/api/voice/interpret───▶ backend FallbackChatLLM  ──▶ gateway ──▶ Gemini     ──fail──▶ existing LLM chain ──fail──▶ UNKNOWN: client parser/planner
planner, ticketing agent         ──▶ same pattern (gateway -> existing chain -> rules)
browser ──/api/voice/synthesize──▶ backend ProviderRegistry ──▶ gateway ──▶ Deepgram   ──fail──▶ eSpeak NG ──fail──▶ 503: client uses browser voice / shows text
```

The browser never calls the gateway and never sees a provider key. Deepgram and Gemini keys exist only as Cloudflare
Workers Secrets. RailSaathi holds the public gateway URL and, for a trusted deployment, a private backend token.

## Configuration (RailSaathi)

| Variable | Default | |
|---|---|---|
| `AI_GATEWAY_URL` | empty | the Worker URL (`https://...workers.dev`). Empty or invalid: the gateway is off and the app runs on tiers 2 and 3 exactly as before |
| `AI_GATEWAY_TOKEN` | empty | private backend credential (one of the Worker's `GATEWAY_TOKENS`). Empty: anonymous guest, which works only while the Worker has `GUEST_MODE=true` |
| `AI_GATEWAY_ENABLED` | `true` | master switch on the RailSaathi side |
| `AI_GATEWAY_CAPABILITIES` | `stt,llm,tts` | for example `llm` to use only cloud language understanding |
| `AI_GATEWAY_TIMEOUT_MS` | 5000 | one LLM call, also clipped to the turn deadline |
| `AI_GATEWAY_STT_TIMEOUT_MS` / `AI_GATEWAY_TTS_TIMEOUT_MS` | 10000 / 13000 | one speech call; under the browser's 30 s / 15 s request timeouts. TTS allows for Flux (Hindi, Tamil); English uses the faster Aura-2 voice |

`http://` is accepted only for `localhost` outside production. The old names `VOICE_GATEWAY_ENABLED` and
`VOICE_GATEWAY_BASE_URL` still work. The repository ships with no `.env` and no secret; the app starts without any of
these variables. The gateway is never needed for startup.

The quota-limited public URL is not committed here: it exists only after you deploy the Worker under your own account
(see [the gateway README](../railsaathi-gateway/README.md#deploy)). Then set `AI_GATEWAY_URL` in `.env`, the compose
environment or the deployment's configuration.

## How the fallback works

**Speech (STT, TTS).** `app/voice/providers/gateway/client.py` adds `GatewayStt` and `GatewayTts` (id `gateway`) to the
existing speech registry, which already orders providers per direction (`VOICE_STT_ORDER`, `VOICE_TTS_ORDER`) and falls
back within the same request. Nothing changed on the client: a ready `gateway` is served through the same
`/api/voice/transcribe` and `/api/voice/synthesize` endpoints, so the existing client chains, the one-microphone
recorder, the "Transcribing" state and the speaker chain (no overlapping audio; a reply partly spoken is never repeated
with another voice) apply unchanged. Two failed uploads in a row switch the client to the browser engine and ask the
passenger to repeat, because a recording cannot be replayed into the browser engine. The browser engine may itself need a
network connection: it is not an offline guarantee.

**Language (LLM).** `app/gateway/wiring.py` wraps the providers the container already builds:
voice classifier `GatewayChatLLM(voice_intent)` → existing chain; planner extraction `GatewayIntentProvider` → existing
provider → rule-based extractor; ticketing agent `GatewayChatLLM(ticketing_guidance)` → existing chain → rule-based agent.
Every cloud error (including timeouts and invalid output) moves to the next tier if at least 2 s of the turn deadline
remain. Simple commands (next, stop, repeat, go back, yes, no, ...) never reach any LLM: the client's deterministic
parser answers them first. Every LLM answer is still validated by RailSaathi's own allowlists and schemas before use.

**Health, cooldown, no retry storms.** One attempt per call, never a retry (a failed call may already have used credit).
One circuit breaker per capability (`app/gateway/client.py`): three consecutive failures pause that capability for 60 s;
`quota_exceeded`, `unauthorized`, a disabled gateway or a missing provider key pause it for 10 min; rate limiting
pauses it for 60 s. Bad audio and unsupported languages never count. A language the cloud voice cannot speak (for
example if Deepgram has not enabled the Early Access Tamil voices on the account) is remembered for 10 min and goes
straight to eSpeak NG, while English and Hindi stay on the cloud voice. The speech registry adds its own breaker as before.

**Diagnostics.** `GET /api/voice/providers` shows each provider with `configured`, `ready`, `reason` (for example
`paused:quota_exceeded`) and, for `gateway`, `detail.mode` (`trusted`/`guest`), `last_error` and
`cooldown_remaining_s`. LLM status is in the existing health and agent status fields (`gemini-gateway`, fallback reason).
Every gateway call carries an `X-Request-Id`; logs hold capability, code, request id and latency, never audio,
transcripts, text, prompts or the token.

## Request flow and voice continuity

capture → STT (gateway → local → browser) → understand (parser → gateway LLM → existing LLM → planner/rules) →
validated action → UI update → TTS (gateway → local → browser) → listen again.

The voice controller, state machine, request ids (stale responses are dropped), executor and screens are untouched, so
the conversation still survives screen changes (journey, delay, navigation). The microphone stays closed while the
assistant speaks, and only one recognizer is ever active, because the client chain disposes the old provider before
starting the next. There is still **no spoken barge-in**: interrupt with Stop speaking.

## Tests

| Suite | What | Upstreams |
|---|---|---|
| `railsaathi-gateway`: `npm test` (46) | the Worker's endpoints, limits, quota, security | mocked |
| `backend/tests/test_ai_gateway.py` (33) | all cloud up; cloud STT, LLM, TTS down one at a time; all cloud down; on-premise down too; quota exhaustion; no URL; startup without secrets; breakers; no retries; token and text never logged | gateway mocked over HTTP |
| `backend/tests/test_gateway_tasks_sync.py` | the Worker's copy of RailSaathi's prompts and schemas is current | none |
| `frontend` `src/voice/providers/registry.test.ts` | ready gateway through the server adapter; browser voice unavailable (chain empty or exhausted: typing remains); speaker fallback without repeating | n/a |
| `frontend/e2e/voice.spec.ts` | voice session across journey, delay and navigation screens against the real backend | browser speech faked |

After you change a prompt, a tool schema or `IntentUpdate`, run `cd backend && uv run python scripts/export_gateway_tasks.py`
and redeploy the Worker. The sync test fails until you do.

**Not verified here:** real Deepgram and Gemini calls, the deployed Worker, recognition quality for real Hindi and Tamil
speakers, Flux Tamil voice availability on your account, and latency over a mobile network. Run the smoke test in the
gateway README after deploying.

## Limitations

- Anonymous guest mode cannot fully prevent quota abuse; keep it off except during an evaluation window.
- Cost counters are estimates from configured per-unit prices. The real protection is accounts without payment methods
  or billing (see the gateway README).
- For WebM and MP4 recordings (Chrome, Safari) the Worker cannot read the duration cheaply. It reserves the larger of
  20 s and a worst-case bitrate estimate, then settles to the duration Deepgram reports. WAV and Ogg/Opus (Firefox)
  durations are exact.
- Ticketing turns whose tool results exceed `MAX_LLM_INPUT_CHARS` (8000) are refused by the Worker and answered by the
  next tier. Raise the limit in `wrangler.jsonc` if you want them on the cloud model.
- Gemini's free-tier daily request limit per model is shown only in the AI Studio dashboard. `DAILY_LLM_REQUESTS=100` is
  a conservative guess: lower it if your dashboard shows less.
- Hindi replies: RailSaathi still writes replies in English or Tamil (see [VOICE.md](VOICE.md)), so the Hindi cloud voice
  is used only when a Hindi text is sent.
