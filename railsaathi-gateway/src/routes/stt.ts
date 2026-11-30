// POST /api/v1/stt?language=auto|en|hi|ta  body: the recorded audio (raw bytes), Content-Type: its audio type.
// 200 {success, transcript, detected_language, confidence, audio_seconds, provider, model, request_id}
// An empty transcript means no speech was recognised; it is never filled in.
import { GatewayError } from "../errors";
import { audioSeconds, checkAudio, readBody, UPSTREAM_TYPE } from "../middleware/validation";
import { transcribe } from "../providers/deepgram-stt";
import type { Language } from "../types";
import { json, metered, onlyParams, type RouteContext } from "./context";

const HINTS = ["auto", "en", "hi", "ta"];

export async function handleStt(request: Request, ctx: RouteContext): Promise<Response> {
  const { config, secrets } = ctx.deps;
  if (!secrets.deepgramKey) throw new GatewayError("provider_not_configured");
  const url = new URL(request.url);
  onlyParams(url, ["language"]);
  const language = url.searchParams.get("language") ?? "auto";
  if (!HINTS.includes(language)) throw new GatewayError("unsupported_language");

  const audio = await readBody(request, config.maxAudioBytes);
  const format = checkAudio(request.headers.get("content-type"), audio);
  const exact = audioSeconds(format, audio);
  if (exact !== null && exact > config.maxAudioSeconds + 0.5) throw new GatewayError("audio_too_long");
  // Client-reported durations are never trusted. WAV and Ogg/Opus durations are read from their headers; for other
  // containers reserve the larger of the per-request maximum and a worst-case estimate from the byte size.
  const reserveSeconds =
    exact !== null
      ? Math.max(1, Math.ceil(exact))
      : Math.max(config.maxAudioSeconds, Math.ceil(audio.length / config.sttMinBytesPerSecond));
  const cost = (seconds: number) => (seconds / 60) * config.sttUsdPerMinute;

  return metered(ctx, "stt", reserveSeconds, cost(reserveSeconds), true, async () => {
    const result = await transcribe(
      ctx.deps.fetch,
      secrets.deepgramKey,
      config.sttModel,
      audio,
      UPSTREAM_TYPE[format],
      language === "auto" ? null : (language as Language),
      config.timeoutMs.stt,
      config.deepgramHost,
    );
    const billed = result.audioSeconds ?? reserveSeconds;
    return {
      response: json({
        success: true,
        transcript: result.transcript,
        detected_language: result.detectedLanguage,
        confidence: result.confidence,
        audio_seconds: result.audioSeconds,
        provider: "deepgram",
        model: config.sttModel,
        request_id: ctx.requestId,
      }),
      units: billed,
      usd: cost(billed),
    };
  });
}
