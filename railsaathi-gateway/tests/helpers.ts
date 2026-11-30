// Test doubles. Upstream providers are MOCKED (scripted fetch); the quota ledger is the real SQL code running on
// node:sqlite (the same SQLite engine family Durable Objects use). No test here calls Deepgram or Google.
import { DatabaseSync } from "node:sqlite";
import { handle } from "../src/app";
import { loadConfig, loadSecrets } from "../src/config";
import { Ledger, type SqlLike } from "../src/quota/ledger";
import type { Deps } from "../src/routes/context";
import type { QuotaClient } from "../src/types";

export const DEEPGRAM_KEY = "dg_test_secret_KEY_0123456789abcdef";
export const GEMINI_KEY = "gm_test_secret_KEY_fedcba9876543210";
export const TOKEN = "trusted_backend_token_0123456789abcdefghijkl";
export const SECRET_STRINGS = [DEEPGRAM_KEY, GEMINI_KEY, TOKEN];

export const BASE_VARS: Record<string, string> = {
  GUEST_MODE: "false",
  STT_ENABLED: "true",
  LLM_ENABLED: "true",
  TTS_ENABLED: "true",
  ALLOWED_ORIGINS: "",
  DEEPGRAM_STT_MODEL: "nova-3",
  TTS_VOICES: JSON.stringify({ en: "flux-priya-en", hi: "flux-anjali-hi", ta: "flux-kavya-ta" }),
  TTS_SPEED_LANGUAGES: "en",
  GEMINI_MODEL: "gemini-3.8-flash",
  GEMINI_ALLOWED_MODELS: "gemini-3.8-flash,gemini-3.6-flash",
  GEMINI_THINKING_LEVEL: "low",
  STT_TIMEOUT_MS: "1000",
  TTS_TIMEOUT_MS: "1000",
  LLM_TIMEOUT_MS: "1000",
};

export function sqliteStore(path = ":memory:"): { sql: SqlLike; tx: <T>(fn: () => T) => T; db: DatabaseSync } {
  const db = new DatabaseSync(path);
  const sql: SqlLike = {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const isRead = /^\s*SELECT/i.test(query);
      const rows = isRead ? (stmt.all(...(bindings as never[])) as Record<string, unknown>[]) : (stmt.run(...(bindings as never[])), []);
      return { toArray: () => rows };
    },
  };
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  return { sql, tx, db };
}

export function memoryQuota(path?: string): { client: QuotaClient; ledger: Ledger; calls: string[] } {
  const { sql, tx } = sqliteStore(path);
  const ledger = new Ledger(sql, tx);
  const calls: string[] = [];
  return {
    ledger,
    calls,
    client: {
      reserve: async (r) => (calls.push("reserve"), ledger.reserve(r)),
      settle: async (id, u, usd) => (calls.push("settle"), ledger.settle(id, u, usd)),
      release: async (id) => (calls.push("release"), ledger.release(id)),
    },
  };
}

export interface FetchCall {
  url: string;
  init: RequestInit;
}
export type Responder = (url: string, init: RequestInit) => Response | Promise<Response>;

export function scriptedFetch(responder: Responder): { fetch: Deps["fetch"]; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return responder(url, init);
    },
  };
}

/** A fetch that never answers until aborted (provider timeout). */
export const hangingFetch: Responder = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });

export interface Harness {
  call(path: string, init?: RequestInit & { token?: string | null; ip?: string }): Promise<Response>;
  deps: Deps;
  logs: Record<string, unknown>[];
  quota: ReturnType<typeof memoryQuota>;
  fetchCalls: FetchCall[];
}

export function harness(opts: { vars?: Record<string, string>; secrets?: Record<string, string>; responder?: Responder; quotaPath?: string; now?: () => number } = {}): Harness {
  const env = { ...BASE_VARS, DEEPGRAM_API_KEY: DEEPGRAM_KEY, GEMINI_API_KEY: GEMINI_KEY, GATEWAY_TOKENS: TOKEN, ...opts.vars, ...opts.secrets };
  const quota = memoryQuota(opts.quotaPath);
  const fetcher = scriptedFetch(opts.responder ?? (() => new Response("unexpected upstream call", { status: 500 })));
  const logs: Record<string, unknown>[] = [];
  const deps: Deps = {
    config: loadConfig(env as never),
    secrets: loadSecrets(env as never),
    quota: quota.client,
    fetch: fetcher.fetch,
    now: opts.now ?? (() => Date.UTC(2026, 10, 29, 12, 0, 0)),
    log: (f) => logs.push(f),
  };
  return {
    deps,
    logs,
    quota,
    fetchCalls: fetcher.calls,
    call: (path, init = {}) => {
      const headers = new Headers(init.headers);
      const token = init.token === undefined ? TOKEN : init.token;
      if (token !== null) headers.set("Authorization", `Bearer ${token}`);
      headers.set("CF-Connecting-IP", init.ip ?? "203.0.113.7");
      return handle(new Request(`https://gw.example.workers.dev${path}`, { method: "POST", ...init, headers }), deps);
    },
  };
}

// ---- audio fixtures ------------------------------------------------------------------------------------------------

export function wav(seconds: number, rate = 16_000): Uint8Array {
  const dataBytes = Math.round(seconds * rate) * 2;
  const b = new Uint8Array(44 + dataBytes);
  const v = new DataView(b.buffer);
  const put = (at: number, s: string) => [...s].forEach((c, i) => (b[at + i] = c.charCodeAt(0)));
  put(0, "RIFF");
  v.setUint32(4, 36 + dataBytes, true);
  put(8, "WAVE");
  put(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  put(36, "data");
  v.setUint32(40, dataBytes, true);
  return b;
}

/** Minimal Ogg Opus: an OpusHead page and a final page whose granule position encodes the length. */
export function oggOpus(seconds: number, preSkip = 312): Uint8Array {
  const page = (granule: bigint, payload: Uint8Array) => {
    const b = new Uint8Array(27 + 1 + payload.length);
    const v = new DataView(b.buffer);
    [..."OggS"].forEach((c, i) => (b[i] = c.charCodeAt(0)));
    v.setBigUint64(6, granule, true);
    b[26] = 1;
    b[27] = payload.length;
    b.set(payload, 28);
    return b;
  };
  const head = new Uint8Array(19);
  [..."OpusHead"].forEach((c, i) => (head[i] = c.charCodeAt(0)));
  head[8] = 1;
  head[9] = 1;
  new DataView(head.buffer).setUint16(10, preSkip, true);
  const first = page(0n, head);
  const filler = new Uint8Array(200).fill(7);
  const last = page(BigInt(Math.round(seconds * 48_000) + preSkip), new Uint8Array(40).fill(1));
  const out = new Uint8Array(first.length + filler.length + last.length);
  out.set(first, 0);
  out.set(filler, first.length);
  out.set(last, first.length + filler.length);
  return out;
}

/** WebM/EBML magic plus filler: the gateway cannot read its duration and reserves conservatively. */
export function webm(bytes = 4000): Uint8Array {
  const b = new Uint8Array(bytes).fill(3);
  b.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  return b;
}

export function deepgramListen(transcript: string, extra: { duration?: number; languages?: string[]; confidence?: number } = {}) {
  return {
    metadata: { request_id: "dg-req", duration: extra.duration ?? 2.5 },
    results: {
      channels: [{ alternatives: [{ transcript, confidence: extra.confidence ?? 0.93, ...(extra.languages ? { languages: extra.languages } : {}) }] }],
    },
  };
}

export function geminiCall(name: string, args: Record<string, unknown>, signature = "sig-abc") {
  return { candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args }, thoughtSignature: signature }] }, finishReason: "STOP" }] };
}

export function geminiText(text: string) {
  return { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] };
}

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export async function allText(res: Response): Promise<string> {
  const headers = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  return `${headers}\n${await res.clone().text()}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const bodyOf = (res: Response): Promise<any> => res.json();
