// Shared types. `Env` mirrors wrangler.jsonc (vars) plus the Workers Secrets; every value is a string or absent.

export type Capability = "stt" | "tts" | "llm";
export type Language = "en" | "hi" | "ta";
export const LANGUAGES: readonly Language[] = ["en", "hi", "ta"];

export interface Env {
  QUOTA: DurableObjectNamespace;
  // Secrets
  DEEPGRAM_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GATEWAY_TOKENS?: string;
  IP_HASH_SALT?: string;
  KILL_SWITCH?: string;
  // Vars (see wrangler.jsonc); read through config.ts only
  [name: string]: unknown;
}

export interface Principal {
  kind: "trusted" | "guest";
}

export interface ReserveRequest {
  capability: Capability;
  guest: boolean;
  rateKey: string;
  rateLimit: number;
  /** Seconds (stt), characters (tts) or requests (llm). */
  units: number;
  /** Estimated Deepgram cost charged against the lifetime credit cap (0 for Gemini). */
  usd: number;
  nowMs: number;
  limits: { daily: number; guestDaily: number; creditUsd: number };
}

export type ReserveResult =
  | { ok: true; id: string }
  | { ok: false; code: "rate_limited" | "quota_exceeded"; scope: string };

/** The quota store as the request handlers see it (a Durable Object stub in production, in-memory in tests). */
export interface QuotaClient {
  reserve(req: ReserveRequest): Promise<ReserveResult>;
  /** Replace the reserved amounts with the actual ones (the provider reported them). */
  settle(id: string, units: number, usd: number): Promise<void>;
  /** The upstream provably did no billable work: refund the reservation completely. */
  release(id: string): Promise<void>;
}

export interface Logger {
  (fields: Record<string, unknown>): void;
}
