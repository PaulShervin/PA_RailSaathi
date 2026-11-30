// Deepgram pre-recorded transcription: POST https://api.deepgram.com/v1/listen with the raw audio as the body.
// nova-3 with language=multi recognises English, Hindi and Tamil including code-switching; an optional language
// hint biases (does not restrict) detection. Confidence and detected language are passed on only when Deepgram
// returns them: nothing is invented.
import { GatewayError } from "../errors";
import type { Language } from "../types";
import { callUpstream, jsonOf, type FetchLike } from "./http";

export const DEEPGRAM_LISTEN_URL = "https://api.deepgram.com/v1/listen";
/** Deepgram's regional API hosts (fixed allowlist; DEEPGRAM_REGION picks one). */
export const DEEPGRAM_HOSTS = {
  global: "api.deepgram.com",
  in: "api.in.deepgram.com",
  eu: "api.eu.deepgram.com",
  au: "api.au.deepgram.com",
} as const;
export type DeepgramRegion = keyof typeof DEEPGRAM_HOSTS;

export interface SttResult {
  transcript: string;
  detectedLanguage: string | null;
  confidence: number | null;
  audioSeconds: number | null;
}

export function listenUrl(model: string, hint: Language | null, host: string = DEEPGRAM_HOSTS.global): string {
  const q = new URLSearchParams({ model, language: "multi", smart_format: "true", punctuate: "true" });
  if (hint) q.set("language_hint", hint);
  return `https://${host}/v1/listen?${q.toString()}`;
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function primaryTag(v: unknown): string | null {
  if (typeof v !== "string" || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(v)) return null;
  return v.split("-")[0]!.toLowerCase();
}

export function parseListen(body: unknown): SttResult {
  const root = obj(body);
  const channel = obj((obj(root?.results)?.channels as unknown[] | undefined)?.[0]);
  const alt = obj((channel?.alternatives as unknown[] | undefined)?.[0]);
  if (!alt || typeof alt.transcript !== "string") throw new GatewayError("invalid_provider_response");
  const confidence =
    typeof alt.confidence === "number" && Number.isFinite(alt.confidence) && alt.confidence >= 0 && alt.confidence <= 1
      ? alt.confidence
      : null;
  const languages = Array.isArray(alt.languages) ? alt.languages : [];
  const detectedLanguage = primaryTag(languages[0]) ?? primaryTag(channel?.detected_language);
  const duration = obj(root?.metadata)?.duration;
  const audioSeconds = typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration : null;
  return { transcript: alt.transcript.trim(), detectedLanguage, confidence, audioSeconds };
}

export async function transcribe(
  fetcher: FetchLike,
  key: string,
  model: string,
  audio: Uint8Array,
  contentType: string,
  hint: Language | null,
  timeoutMs: number,
  host: string = DEEPGRAM_HOSTS.global,
): Promise<SttResult> {
  const up = await callUpstream(
    fetcher,
    listenUrl(model, hint, host),
    { method: "POST", headers: { Authorization: `Token ${key}`, "Content-Type": contentType }, body: audio },
    timeoutMs,
  );
  return parseListen(await jsonOf(up));
}
