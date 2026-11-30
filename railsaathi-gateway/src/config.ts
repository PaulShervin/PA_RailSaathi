// Typed configuration from wrangler vars. Every number is clamped to a safe range, so a typo can tighten a limit
// but never remove it. Secrets are read separately (secrets()) and never logged or returned.
import type { Capability, Env, Language } from "./types";
import { DEEPGRAM_HOSTS, type DeepgramRegion } from "./providers/deepgram-stt";

export interface Config {
  guestMode: boolean;
  enabled: Record<Capability, boolean>;
  allowedOrigins: string[];
  sttModel: string;
  voices: Partial<Record<Language, string>>;
  speedLanguages: Language[];
  geminiModel: string | null; // null: configured model is not on the allowlist -> LLM disabled
  geminiFallbackModel: string | null; // tried once when the main model is overloaded (allowlisted Flash only)
  deepgramHost: string; // regional API host from the fixed DEEPGRAM_HOSTS list (DEEPGRAM_REGION)
  thinkingLevel: string | null;
  maxAudioBytes: number;
  maxAudioSeconds: number;
  sttMinBytesPerSecond: number;
  maxTtsChars: number;
  maxLlmInputChars: number;
  llmMaxOutputTokensCap: number;
  ipPerMinute: number;
  trustedPerMinute: number;
  guestPerMinute: number;
  daily: Record<Capability, number>;
  guestDaily: Record<Capability, number>;
  creditUsd: number;
  sttUsdPerMinute: number;
  ttsUsdPer1kChars: number;
  timeoutMs: Record<Capability, number>;
}

export interface Secrets {
  deepgramKey: string;
  geminiKey: string;
  tokens: string[];
  ipSalt: string;
  killSwitch: boolean;
}

const MIN_TOKEN_LENGTH = 32;
const MODEL_ID = /^[a-z0-9][a-z0-9.\-]{1,62}$/;

function str(env: Env, name: string, fallback = ""): string {
  const v = env[name];
  return typeof v === "string" ? v.trim() : fallback;
}

export function truthy(raw: unknown): boolean {
  return typeof raw === "string" && ["1", "true", "on", "yes"].includes(raw.trim().toLowerCase());
}

function num(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = str(env, name);
  const n = raw === "" ? fallback : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function list(raw: string): string[] {
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

function parseVoices(raw: string): Partial<Record<Language, string>> {
  const out: Partial<Record<Language, string>> = {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const lang of ["en", "hi", "ta"] as const) {
      const v = parsed[lang];
      // A voice must be a Flux or Aura-2 id for exactly this language: a Tamil request can never get an English voice.
      if (typeof v === "string" && /^(flux|aura-2)-[a-z]+-[a-z]{2}$/.test(v) && v.endsWith(`-${lang}`)) out[lang] = v;
    }
  } catch {
    /* invalid JSON: no voices, TTS answers unsupported_language and RailSaathi falls back */
  }
  return out;
}

export function loadConfig(env: Env): Config {
  const allowedModels = list(str(env, "GEMINI_ALLOWED_MODELS", "gemini-3.1-flash-lite"));
  const model = str(env, "GEMINI_MODEL", "gemini-3.1-flash-lite");
  // Only Flash-family models on the explicit allowlist: no caller (and no typo) can pick a paid-only model.
  const geminiModel = MODEL_ID.test(model) && model.includes("flash") && allowedModels.includes(model) ? model : null;
  const fallback = str(env, "GEMINI_FALLBACK_MODEL", "gemini-3.5-flash-lite");
  const geminiFallbackModel =
    geminiModel && fallback !== geminiModel && MODEL_ID.test(fallback) && fallback.includes("flash") && allowedModels.includes(fallback)
      ? fallback
      : null;
  const thinking = str(env, "GEMINI_THINKING_LEVEL", "low").toLowerCase();
  const region = str(env, "DEEPGRAM_REGION", "global").toLowerCase();
  const speedLanguages = list(str(env, "TTS_SPEED_LANGUAGES", "en")).filter(
    (l): l is Language => l === "en" || l === "hi" || l === "ta",
  );
  return {
    guestMode: truthy(str(env, "GUEST_MODE", "false")),
    enabled: {
      stt: str(env, "STT_ENABLED", "true").toLowerCase() !== "false",
      tts: str(env, "TTS_ENABLED", "true").toLowerCase() !== "false",
      llm: str(env, "LLM_ENABLED", "true").toLowerCase() !== "false",
    },
    allowedOrigins: list(str(env, "ALLOWED_ORIGINS")),
    sttModel: MODEL_ID.test(str(env, "DEEPGRAM_STT_MODEL", "nova-3")) ? str(env, "DEEPGRAM_STT_MODEL", "nova-3") : "nova-3",
    voices: parseVoices(str(env, "TTS_VOICES", "{}")),
    speedLanguages,
    geminiModel,
    geminiFallbackModel,
    deepgramHost: DEEPGRAM_HOSTS[region in DEEPGRAM_HOSTS ? (region as DeepgramRegion) : "global"],
    thinkingLevel: ["low", "medium", "high"].includes(thinking) ? thinking : null,
    maxAudioBytes: num(env, "MAX_AUDIO_BYTES", 1_000_000, 1024, 2_000_000),
    maxAudioSeconds: num(env, "MAX_AUDIO_SECONDS", 20, 1, 60),
    sttMinBytesPerSecond: num(env, "STT_MIN_BYTES_PER_SECOND", 2000, 500, 64_000),
    maxTtsChars: num(env, "MAX_TTS_CHARS", 500, 10, 2000),
    maxLlmInputChars: num(env, "MAX_LLM_INPUT_CHARS", 8000, 200, 32_000),
    llmMaxOutputTokensCap: num(env, "LLM_MAX_OUTPUT_TOKENS_CAP", 1024, 64, 4096),
    ipPerMinute: num(env, "IP_REQUESTS_PER_MINUTE", 15, 1, 600),
    trustedPerMinute: num(env, "TRUSTED_REQUESTS_PER_MINUTE", 60, 1, 600),
    guestPerMinute: num(env, "GUEST_REQUESTS_PER_MINUTE", 6, 1, 600),
    daily: {
      stt: num(env, "DAILY_STT_SECONDS", 3600, 0, 86_400),
      tts: num(env, "DAILY_TTS_CHARS", 30_000, 0, 1_000_000),
      llm: num(env, "DAILY_LLM_REQUESTS", 100, 0, 10_000),
    },
    guestDaily: {
      stt: num(env, "GUEST_DAILY_STT_SECONDS", 600, 0, 86_400),
      tts: num(env, "GUEST_DAILY_TTS_CHARS", 5000, 0, 1_000_000),
      llm: num(env, "GUEST_DAILY_LLM_REQUESTS", 30, 0, 10_000),
    },
    creditUsd: num(env, "DEEPGRAM_CREDIT_LIMIT_USD", 150, 0, 200),
    sttUsdPerMinute: num(env, "DEEPGRAM_STT_USD_PER_MINUTE", 0.0092, 0.001, 1),
    ttsUsdPer1kChars: num(env, "DEEPGRAM_TTS_USD_PER_1K_CHARS", 0.05, 0.001, 1),
    timeoutMs: {
      stt: num(env, "STT_TIMEOUT_MS", 9000, 1000, 25_000),
      tts: num(env, "TTS_TIMEOUT_MS", 7000, 1000, 25_000),
      llm: num(env, "LLM_TIMEOUT_MS", 7000, 1000, 25_000),
    },
  };
}

export function loadSecrets(env: Env): Secrets {
  return {
    deepgramKey: str(env, "DEEPGRAM_API_KEY"),
    geminiKey: str(env, "GEMINI_API_KEY"),
    tokens: list(str(env, "GATEWAY_TOKENS")).filter((t) => t.length >= MIN_TOKEN_LENGTH),
    ipSalt: str(env, "IP_HASH_SALT", "railsaathi"),
    killSwitch: truthy(env.KILL_SWITCH),
  };
}
