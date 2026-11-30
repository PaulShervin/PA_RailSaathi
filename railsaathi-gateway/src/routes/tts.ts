// POST /api/v1/tts  {"text": "...", "language": "en"|"hi"|"ta", "speed"?: 0.5..1.5}
// 200: audio bytes (audio/mpeg). A language without a configured voice is a structured `unsupported_language` error,
// never a different-language voice.
import { GatewayError } from "../errors";
import { readJson } from "../middleware/validation";
import { synthesize } from "../providers/deepgram-tts";
import { LANGUAGES, type Language } from "../types";
import { metered, onlyParams, type RouteContext } from "./context";

// Control characters (except tab and newline) are removed before counting and sending.
const CONTROL = new RegExp(
  "[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff]",
  "g",
);

export async function handleTts(request: Request, ctx: RouteContext): Promise<Response> {
  const { config, secrets } = ctx.deps;
  if (!secrets.deepgramKey) throw new GatewayError("provider_not_configured");
  onlyParams(new URL(request.url), []);
  const body = await readJson(request, 16_384);
  for (const key of Object.keys(body)) if (!["text", "language", "speed"].includes(key)) throw new GatewayError("invalid_request");

  if (typeof body.text !== "string") throw new GatewayError("invalid_request");
  const text = body.text.replace(CONTROL, " ").replace(/[ \t]+/g, " ").trim();
  if (!text) throw new GatewayError("invalid_request");
  if (text.length > config.maxTtsChars) throw new GatewayError("payload_too_large");

  const language = body.language;
  if (typeof language !== "string" || !(LANGUAGES as readonly string[]).includes(language)) {
    throw new GatewayError("unsupported_language");
  }
  const voice = config.voices[language as Language];
  if (!voice) throw new GatewayError("unsupported_language");

  let speed: number | null = null;
  if (body.speed !== undefined) {
    if (typeof body.speed !== "number" || !(body.speed >= 0.5 && body.speed <= 1.5)) throw new GatewayError("invalid_request");
    speed = body.speed;
  }
  const cost = (chars: number) => (chars / 1000) * config.ttsUsdPer1kChars;

  return metered(ctx, "tts", text.length, cost(text.length), true, async () => {
    const result = await synthesize(
      ctx.deps.fetch,
      secrets.deepgramKey,
      voice,
      language as Language,
      text,
      speed,
      config.speedLanguages,
      config.timeoutMs.tts,
      config.deepgramHost,
    );
    const billed = result.characters ?? text.length;
    return {
      response: new Response(result.audio, {
        status: 200,
        headers: { "Content-Type": result.contentType, "X-Provider": voice.startsWith("flux-") ? "deepgram-flux" : "deepgram-aura-2" },
      }),
      units: billed,
      usd: cost(billed),
    };
  });
}
