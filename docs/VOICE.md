# Voice-first control

One tap on the microphone starts a conversation that stays on across every screen. The passenger can plan a journey,
select and confirm a train, check live status and the delay estimate, navigate the station, step through directions,
ask ticketing questions, move around the 3D tour and switch screens by speaking. Every screen's buttons and text
fields still work; voice calls the same functions the buttons call.

## Speech providers (what listens and what speaks)

Speech is not tied to one engine. Each direction (listening, speaking) has an ordered list of providers and falls back
automatically. Typing on every screen is the last fallback.

| Priority | Provider | Listening (STT) | Speaking (TTS) | Needs |
|---|---|---|---|---|
| P1 | `gateway` (cloud AI gateway, Cloudflare Worker) | **Deepgram Nova-3 Multilingual** | **Deepgram Flux TTS** (English, Hindi; Tamil when the account has the voice) | `AI_GATEWAY_URL` (optional): [AI_GATEWAY.md](AI_GATEWAY.md) |
| P2 | `local` | **Faster Whisper `base`**, INT8, CPU, on the backend | **eSpeak NG** on the backend (English, Hindi, Tamil) | nothing: no key, no GPU, no network at run time |
| P3 | `browser` | Web Speech API `SpeechRecognition` (Chrome, Edge, Safari) | `speechSynthesis` | a supporting browser |

Order now: **listening `gateway` -> `local` -> `browser`**; **speaking `gateway` -> `local` (server side) -> `browser`** when the gateway is configured; without it, listening `local` -> `browser` and speaking `browser` -> `local` (the browser voice is far better than eSpeak
when the device has one for the language, and the local engine covers the languages it lacks, typically Tamil). Change
either with `VOICE_STT_ORDER` / `VOICE_TTS_ORDER` (for example `VOICE_TTS_ORDER=gateway,local,browser`). Which provider is
active is shown in the voice panel ("Listening / speaking: server / browser") and returned by `GET /api/voice/providers`.

- **Local listening works in Chrome, Edge and Firefox** (anything with `getUserMedia` and `MediaRecorder`; Safari records MP4,
  which the server also decodes). Firefox had no voice input before.
- The recorder negotiates the format at run time (WebM/Opus, Ogg/Opus, MP4), ends an utterance by itself with a
  level-based end-of-speech detector (adapts to background noise), uploads it, and keeps listening while it is transcribed.
  The dock shows "Transcribing" meanwhile.
- **Fallback:** one failed upload makes the app ask you to repeat. Two in a row (server down, model missing, timeout) switch
  listening to the browser engine, say so, and ask you to repeat (a recording cannot be replayed into the browser engine).
  If the browser has no engine either, only typing is left and the app says so. Silence, cancelling and a denied microphone
  are never treated as provider failures. The server also skips a failing provider for 60 s after 3 failures.
- A speaking failure never re-runs a command; the reply is still shown on screen.

### Model and image

The Whisper `base` multilingual weights are baked into the backend image at build time (pinned revision, about 145 MB) and
loaded offline at run time (`local_files_only`). The first `docker compose up --build` needs internet (apt packages, Python
packages, the model); afterwards speech inference needs none. If the model cannot load, the app still starts and `local`
is reported not ready, so the browser engine is used. See [DEPLOYMENT.md](DEPLOYMENT.md) and [LIMITATIONS.md](LIMITATIONS.md).

## Architecture

```
microphone -> SpeechRecognition -> understand -> validated VoiceAction -> executor -> screens/backend -> speech -> listening
```

All of it lives in `frontend/src/voice/`, mounted once above the screens (`App.tsx`), so a route change never ends
the conversation.

| File | Role |
|---|---|
| `VoiceProvider.tsx` | The global controller: owns recognition, speech, the request pipeline and the shared context |
| `machine.ts` | Pure state machine: `idle`, `listening`, `understanding`, `processing`, `speaking`, `error`; request ids |
| `recognizer.ts` | The browser (P3) recognizer: one utterance per session (the engine's own end-of-speech detection), restart loop, duplicate and empty-transcript handling, give-up on an engine that fails instantly |
| `speaker.ts` | The browser (P3) speaker: cancellable speech, sentence-sized chunks, speed control, no wrong-voice fallback |
| `providers/types.ts`, `providers/registry.ts` | The provider contract, selection from the server's status, `RecognizerChain` and `SpeakerChain` (fallback) |
| `providers/local/` | P2 client: `recorder.ts` (format negotiation), `endpointer.ts` (end of speech), `recognizer.ts` (MediaRecorder + upload), `speaker.ts` (plays server-made WAV) |
| `providers/browser/`, `providers/gateway/` | P3 adapter; reserved P1 (README only) |
| `parser.ts` | Deterministic English, Tamil, Tanglish, Hindi and Hinglish command parser |
| `intents.ts` | The allowlist of actions and per-action parameter validation (also applied to LLM output) |
| `executor.ts` | The action registry: an intent that is not a key cannot run |
| `bridge.ts` | Command channel to screens that own their state, plus the shared conversation context |
| `useNavigationVoice.ts`, `useAlertsVoice.ts`, `useScreenVoice.ts`, `useTourVoice.ts` | Per-screen handlers; each calls the screen's own functions |
| `VoiceDock.tsx` | The microphone button, live state, real microphone level, last transcript and reply, language picker |
| `levelMeter.ts` | The real microphone level (an `AnalyserNode` on the same microphone), not an animation |

Backend: `POST /api/voice/interpret` ([API.md](API.md)) classifies an utterance into one allowlisted intent with the
cloud gateway first, then the existing LLM chain ([AI_GATEWAY.md](AI_GATEWAY.md)). It never produces railway facts; every fact spoken comes from the existing endpoints.

### How an utterance is handled

1. The recognizer delivers one final transcript. The machine moves to `understanding` and issues a new request id.
2. **Understand:** a pending answer first (for example a platform number after "which platform?"), then the
   deterministic parser, then `/api/voice/interpret` (8 s timeout), then the planner, which does its own multilingual
   extraction. The result is validated against the allowlist.
3. **Execute:** the registry runs the existing handler. Screens are opened by route; screen-owned state is driven
   through the bridge, so the map, step indicator, delay result and cards are the real UI.
4. **Speak:** only after the action's real result is known. The microphone is closed while speaking, then reopens
   after a short tail (350 ms) so the app never hears itself.
5. A response whose request id is not the newest is dropped, never spoken, never applied.

### Shared conversation state

Planner state stays in the backend session (journey, recommendations, selected and confirmed option). Screen state
(navigation destination and step, alerts station and train) is published to the bridge. Also kept: the pending
confirmation, the pending clarification, the last spoken reply (for "repeat") and the last executed action. "Will my
train be late?" after confirming uses the confirmed train; "how do I reach my platform?" asks only for the platform,
because no data source has it.

## Voice and the planner chat

- **Every planning turn is in the chat.** A spoken request goes to the same planner session as typed text
  (`planner.send`), so the passenger's words and the planner's reply appear as chat bubbles on the Plan screen while
  the conversation goes on; spoken choices ("the second one", "yes, confirm") and "search trains" add the passenger's
  turn too. While the passenger is still speaking, a dashed "live" bubble shows the words heard so far.
- **Saved as it goes.** The collected details live in the backend session; the chat (typed and spoken turns) is kept
  per tab in `sessionStorage` (`railsaathi.chat.v1`, last 80 messages), so changing screens or reloading shows the
  whole conversation. Saying "search trains" runs the search with what was collected (or asks for what is missing).
- **Planning sentences are never option picks.** "I want a train from Chennai to Bangalore, one passenger" is sent
  to the planner even while options are shown; only short choices ("the second one", "option 3", "the cheapest")
  select, and only while the planner is presenting options (`voice/planBrief.ts` `canSelect`). A route sentence
  ("trains from Agra to Jaipur") is planning, not a departure board.
- **Plan brief, on any screen.** When fresh recommendations arrive while voice is on (from speech, typing or a
  button), the assistant speaks a short brief of the top plan, even if the passenger has moved to another screen.
  The "Speak plan summary" switch in the voice dock turns it off (remembered per browser); the microphone button
  ends voice entirely.

## Supported voice actions

Examples; none needs exact wording.

| Area | Say |
|---|---|
| Session | stop, pause, resume, repeat, speak slower, speak faster, end the conversation |
| Screens | open home, show my journey, open recommendations, show train status, open station navigation, open the virtual tour, go back, close this screen, start a new journey |
| Journey planner | find me a train from Coimbatore to Chennai tomorrow; I need to reach Chennai before 9 AM; select the second train; show me the cheapest suitable train; something earlier; change the destination to Madurai; confirm this journey; yes / no |
| Goal planner | I have a meeting in Chennai at 11 AM tomorrow; give me an alternative recommendation |
| Live information | show departures from Chennai Central; where is my train; is my train cancelled; what is the platform number; refresh the train status |
| Delay | will my train be late; why is there a high delay risk |
| Navigation | take me to platform nine; where is the nearest restroom; find the waiting room; take me to the exit; avoid stairs; next step; previous step; repeat that instruction; restart navigation; stop navigation |
| Ticketing | how do I cancel my ticket; what are the refund rules; how does Tatkal work |
| Tour | show me Chennai Central in 3D; turn left; turn right; move forward; look around; zoom in; zoom out; reset the view; exit the virtual tour |
| Mixed language | `En train late ah?`, `Platform nine ku route sollu`, `Stairs avoid pannunga`, `Agla step batao`, `Meri train kitni late hai?`, `Chennai jaana hai kal morning` |

Not supported, by design: booking, payment, PNR, seat availability. AR guidance keeps its existing production gate.

## Honest limits

- **The microphone needs a secure context** (https or `localhost`) for every provider; over plain http to another address
  the browser blocks it and only typing works. The browser engine (P3) may send audio to the browser vendor's service; the
  local engine (P2) sends it only to your own backend.
- **Local recognition quality:** Whisper `base` is accurate for English and noticeably weaker for Tamil and Hindi (not
  measured here); it runs on CPU, about 1 to 2 s per short utterance on a laptop, slower on a small server, and much slower
  when a wrong language is forced. eSpeak NG is intelligible but robotic.
- **No spoken barge-in.** The microphone is closed while the assistant speaks, because the browser gives no echo
  cancellation for recognition and the app would otherwise hear itself. To interrupt, tap Stop speaking (or the
  microphone button). This is the best supported fallback, not full-duplex conversation.
- **Pause** keeps the microphone open but acts only on resume, stop and end, because a closed microphone could not
  hear "resume". The dock shows "Paused".
- **Platform numbers are never invented.** No data source has them, so "my platform" is asked, and the live board says
  the platform is not in the data.
- **Navigation is on schematic plans.** Only Chennai Central is traced for routing, and only its platforms 7 to 12:
  "platform four" is answered with the traced platforms. Step-free access is never verified on site and is said so.
  "Nearest" is chosen by asking the routing engine for each candidate. The starting point is the entrance (there is no
  positioning), and the reply names it. Steps are advanced only when the passenger says "next"; the app never assumes
  arrival.
- **Delay answers state the measured error (MAE 40 minutes)** and that they are not live status. Live observations
  are not an input to the model.
- **Language:** the semantic classifier needs a configured LLM; without one the parser plus the planner's own extractor
  handle commands. Hindi and Hinglish are understood by the parser and the prompt but have not been tested against a
  real model or with Hindi speakers. Replies are in English or Tamil only (Hindi commands get English replies). The
  Tamil strings have not been reviewed by a native speaker. Detail replies (navigation steps, live data) are English
  text and are spoken with the English voice even in Tamil mode.
- **Tour camera:** voice moves the camera relative to the current view within the existing orbit limits.
- **Not measured:** recognition accuracy in a noisy station, Tamil and Hindi recognition quality, latency on a phone over
  a mobile connection.

## Tests

```bash
cd frontend && npx vitest run src/voice          # parser, state machine, recognizers, speakers, provider chains, resolvers, speech builders
cd backend  && uv run pytest tests/test_voice_local.py   # providers, registry, fallback, endpoints (model and engine mocked)
cd frontend && npx playwright test e2e/voice.spec.ts   # one-microphone conversation against the real backend
cd backend  && uv run pytest tests/test_voice_interpret.py
```

`e2e/voice.spec.ts` runs the real app and backend. It replaces only the browser's `SpeechRecognition` and
`speechSynthesis` (headless Chromium has none) and uses Chromium's fake audio device for the real microphone level.
**Injecting a transcript does not prove that a person's speech is recognised.**

### Manual microphone and speaker test (needed before a demo)

On a phone or laptop with Chrome over https or localhost (`python run.py` prints the address):

1. Tap the microphone, allow access. The dock shows Listening and the level bar moves when you talk.
2. Say "find me a train from Coimbatore to Chennai tomorrow before 9 AM". Answer the questions it asks.
3. Say "select the second train", then "yes". Check the card is selected and the confirmation screen opens.
4. Say "will my train be late?". The delay screen opens with the confirmed train.
5. Say "take me to platform nine", then "next step" twice. The map route and step indicator follow.
6. Say "take me to platform four". It should refuse and name the traced platforms.
7. While it speaks, tap Stop speaking. Check it stops and listens again.
8. Try the same in Tamil (set the language, choose தமிழ் in the dock) and note recognition quality.
9. Deny microphone permission in a fresh tab and check the message.
10. Repeat steps 1 to 5 in **Firefox** (no browser speech recognition: the panel should say "Listening / speaking: server")
    and in **Edge**. Stop the backend mid-conversation and check that it asks you to repeat, then switches to the browser
    engine (or says only typing is left in Firefox).

### Real local-speech tests (need the model; skipped otherwise)

These use no fakes for speech: a real recording is played into the microphone, recorded by `MediaRecorder`, transcribed by
the real model, acted on, and answered by real eSpeak NG. The recording is a text-to-speech voice, so they prove the
pipeline, not accuracy for real speakers.

```bash
# backend with the model and eSpeak (paths are examples), then in frontend/:
VOICE_STT_MODEL_DIR=<dir with model.bin> VOICE_TTS_ENGINE=<espeak-ng> VOICE_TTS_ORDER=local,browser   uv run python -m uvicorn app.main:create_app --factory --port 8000
E2E_VOICE_WAV=<wav: 3 s silence, "take me to platform nine", 6 s silence> E2E_BACKEND_PORT=8000 npx playwright test e2e/voice-local.spec.ts            # Chromium
E2E_VOICE_FIREFOX=1 E2E_VOICE_WAV=<same> E2E_BACKEND_PORT=8000 npx playwright test e2e/voice-firefox.spec.ts   # Firefox (npx playwright install firefox)
cd backend && VOICE_STT_MODEL_DIR=... VOICE_TEST_SPEECH_WAV=<wav> VOICE_TTS_ENGINE=... pytest tests/test_voice_local_real.py
```

Edge is Chromium: the Chromium test covers its engine; run the manual checklist below on Edge once.
