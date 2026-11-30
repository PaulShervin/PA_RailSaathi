// Deepgram text to speech. Flux TTS (flux-<voice>-<lang>) is served by POST /v2/speak; Aura-2 (aura-2-<voice>-<lang>)
// by POST /v1/speak. Both take the voice as the `model` query parameter and a JSON body {"text": ...}. Aura-2 has no
// Hindi or Tamil voices: the defaults are Aura-2 for English (faster) and Flux for Hindi and Tamil. The voice is chosen by the server
// from TTS_VOICES (validated to match the language), never by the caller. Output is MP3 (audio/mpeg).
import { GatewayError } from "../errors";
import type { Language } from "../types";
import { bytesOf, callUpstream, type FetchLike, type Upstream } from "./http";
import { DEEPGRAM_HOSTS } from "./deepgram-stt";

export const FLUX_SPEAK_URL = "https://api.deepgram.com/v2/speak";
export const AURA_SPEAK_URL = "https://api.deepgram.com/v1/speak";

export interface TtsResult {
  audio: ArrayBuffer;
  contentType: string;
  characters: number | null;
}

/** Speed is sent only for configured languages, rounded to Deepgram's 0.05 steps and kept in the model's range. */
export function speakUrl(
  voice: string,
  language: Language,
  speed: number | null,
  speedLanguages: Language[],
  host: string = DEEPGRAM_HOSTS.global,
): string {
  const flux = voice.startsWith("flux-");
  const q = new URLSearchParams({ model: voice, encoding: "mp3" });
  if (speed !== null && speedLanguages.includes(language) && Math.abs(speed - 1) >= 0.025) {
    const [lo, hi] = flux ? [0.5, 1.5] : [0.7, 1.5];
    const rounded = Math.round(Math.min(hi, Math.max(lo, speed)) * 20) / 20;
    q.set("speed", rounded.toFixed(2));
  }
  return `https://${host}${flux ? "/v2/speak" : "/v1/speak"}?${q.toString()}`;
}

export async function synthesize(
  fetcher: FetchLike,
  key: string,
  voice: string,
  language: Language,
  text: string,
  speed: number | null,
  speedLanguages: Language[],
  timeoutMs: number,
  host: string = DEEPGRAM_HOSTS.global,
): Promise<TtsResult> {
  let up: Upstream;
  try {
    up = await callUpstream(
      fetcher,
      speakUrl(voice, language, speed, speedLanguages, host),
      {
        method: "POST",
        headers: { Authorization: `Token ${key}`, "Content-Type": "application/json", Accept: "audio/mpeg" },
        body: JSON.stringify({ text }),
      },
      timeoutMs,
    );
  } catch (err) {
    // A voice the account cannot use (for example an Early Access Tamil voice) is refused with a 4xx: report it as
    // an unsupported language so RailSaathi falls back instead of retrying.
    if (err instanceof GatewayError && err.code === "provider_rejected") {
      throw new GatewayError("unsupported_language", { notBilled: true });
    }
    throw err;
  }
  const contentType = (up.response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const chars = Number(up.response.headers.get("dg-char-count") ?? "");
  const audio = await bytesOf(up);
  if (!contentType.startsWith("audio/") || audio.byteLength < 32) throw new GatewayError("invalid_provider_response");
  return { audio, contentType, characters: Number.isFinite(chars) && chars > 0 ? chars : null };
}
