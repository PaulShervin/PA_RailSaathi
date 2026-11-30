// Auth, abuse limits, persistent quotas, failure mapping and secret hygiene. Upstreams are MOCKED.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { audioSeconds, oggOpusSeconds, wavSeconds } from "../src/middleware/validation";
import { Ledger } from "../src/quota/ledger";
import type { ReserveRequest } from "../src/types";
import {
  bodyOf,
  SECRET_STRINGS,
  allText,
  deepgramListen,
  geminiCall,
  hangingFetch,
  harness,
  jsonResponse,
  memoryQuota,
  oggOpus,
  sqliteStore,
  wav,
  webm,
} from "./helpers";

const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
const voice = json({ task: "voice_intent", messages: [{ role: "user", text: "next step" }] });
const okGemini = () => jsonResponse(geminiCall("classify_command", { intent: "NAV_NEXT", confidence: 0.95 }));
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

describe("authentication", () => {
  it("refuses callers without a token unless guest mode is on, and wrong tokens always", async () => {
    const h = harness({ responder: okGemini });
    const none = await h.call("/api/v1/llm", { token: null, ...voice });
    expect([none.status, (await bodyOf(none)).error.code]).toEqual([401, "unauthorized"]);
    expect((await h.call("/api/v1/llm", { token: "wrong-token-wrong-token-wrong-token-xx", ...voice })).status).toBe(401);
    expect((await h.call("/api/v1/llm", { token: null, ...voice, headers: { ...voice.headers, Authorization: "Basic abc" } })).status).toBe(401);
    expect(h.fetchCalls).toHaveLength(0);

    const guest = harness({ responder: okGemini, vars: { GUEST_MODE: "true" } });
    expect((await guest.call("/api/v1/llm", { token: null, ...voice })).status).toBe(200);
    expect((await guest.call("/api/v1/llm", { token: "wrong-token-wrong-token-wrong-token-xx", ...voice })).status).toBe(401);
  });

  it("ignores configured tokens shorter than 32 characters", async () => {
    const h = harness({ responder: okGemini, secrets: { GATEWAY_TOKENS: "short" } });
    expect((await h.call("/api/v1/llm", { token: "short", ...voice })).status).toBe(401);
  });
});

describe("abuse limits", () => {
  it("rate limits guests per IP and keeps other IPs unaffected", async () => {
    const h = harness({ responder: okGemini, vars: { GUEST_MODE: "true", GUEST_REQUESTS_PER_MINUTE: "3" } });
    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await h.call("/api/v1/llm", { token: null, ...voice })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect((await h.call("/api/v1/llm", { token: null, ip: "198.51.100.9", ...voice })).status).toBe(200);
    expect(h.fetchCalls).toHaveLength(4);
  });

  it("enforces guest daily caps separately from the global cap", async () => {
    const h = harness({ responder: okGemini, vars: { GUEST_MODE: "true", GUEST_DAILY_LLM_REQUESTS: "1", DAILY_LLM_REQUESTS: "5" } });
    expect((await h.call("/api/v1/llm", { token: null, ...voice })).status).toBe(200);
    const second = await h.call("/api/v1/llm", { token: null, ip: "198.51.100.1", ...voice });
    expect([second.status, (await bodyOf(second)).error.code]).toEqual([429, "quota_exceeded"]);
    expect((await h.call("/api/v1/llm", voice)).status).toBe(200); // trusted traffic still has global budget
  });

  it("emergency kill switch refuses everything before auth, quota or upstream", async () => {
    const h = harness({ responder: okGemini, secrets: { KILL_SWITCH: "on" } });
    for (const path of ["/api/v1/llm", "/api/v1/stt", "/api/v1/tts"]) {
      const res = await h.call(path, voice);
      expect([res.status, (await bodyOf(res)).error.code]).toEqual([503, "service_disabled"]);
    }
    expect(h.fetchCalls).toHaveLength(0);
    expect(h.quota.calls).toHaveLength(0);
  });

  it("per-capability switches disable one capability only", async () => {
    const h = harness({ responder: okGemini, vars: { STT_ENABLED: "false" } });
    const stt = await h.call("/api/v1/stt", { body: wav(1), headers: { "Content-Type": "audio/wav" } });
    expect([stt.status, (await bodyOf(stt)).error.code]).toEqual([503, "capability_disabled"]);
    expect((await h.call("/api/v1/llm", voice)).status).toBe(200);
  });

  it("missing provider keys disable only that provider's capabilities", async () => {
    const h = harness({ responder: okGemini, secrets: { DEEPGRAM_API_KEY: "" } });
    const tts = await h.call("/api/v1/tts", json({ text: "hi", language: "en" }));
    expect([tts.status, (await bodyOf(tts)).error.code]).toEqual([503, "provider_not_configured"]);
    expect((await h.call("/api/v1/llm", voice)).status).toBe(200);
  });
});

describe("persistent quota", () => {
  it("stops forwarding when the daily LLM quota is used up, and counts failed calls", async () => {
    let n = 0;
    const h = harness({ responder: () => (n++ === 0 ? jsonResponse({}, 500) : okGemini()), vars: { DAILY_LLM_REQUESTS: "2" } });
    expect((await h.call("/api/v1/llm", voice)).status).toBe(502);
    expect((await h.call("/api/v1/llm", voice)).status).toBe(200);
    const third = await h.call("/api/v1/llm", voice);
    expect([third.status, (await bodyOf(third)).error.code]).toEqual([429, "quota_exceeded"]);
    expect(h.fetchCalls).toHaveLength(2);
  });

  it("survives a restart (redeploy): counters live in storage, not memory", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "rs-gw-")), "quota.sqlite");
    const a = harness({ responder: okGemini, vars: { DAILY_LLM_REQUESTS: "1" }, quotaPath: path });
    expect((await a.call("/api/v1/llm", voice)).status).toBe(200);
    const b = harness({ responder: okGemini, vars: { DAILY_LLM_REQUESTS: "1" }, quotaPath: path });
    expect((await b.call("/api/v1/llm", voice)).status).toBe(429);
    expect(b.fetchCalls).toHaveLength(0);
  });

  it("reserves the maximum for audio whose duration it cannot read, then settles to Deepgram's duration", async () => {
    const h = harness({ responder: () => jsonResponse(deepgramListen("next", { duration: 3.2 })) });
    await h.call("/api/v1/stt", { body: webm(4000), headers: { "Content-Type": "audio/webm" } });
    const day = new Date(NOW).toISOString().slice(0, 10);
    const row = h.quota.ledger.usage(day).find((r) => r.capability === "stt");
    expect(row?.units).toBeCloseTo(3.2);
    expect(h.quota.ledger.lifetimeUsd()).toBeCloseTo((3.2 / 60) * 0.0092, 8);
  });

  it("refuses STT when the reservation would exceed the daily seconds, using the header duration for WAV/Ogg", async () => {
    const h = harness({ responder: () => jsonResponse(deepgramListen("x", { duration: 10 })), vars: { DAILY_STT_SECONDS: "25" } });
    expect((await h.call("/api/v1/stt", { body: oggOpus(10), headers: { "Content-Type": "audio/ogg" } })).status).toBe(200);
    expect((await h.call("/api/v1/stt", { body: wav(10), headers: { "Content-Type": "audio/wav" } })).status).toBe(200);
    // A WebM upload reserves at least MAX_AUDIO_SECONDS (20 s): 20 + 20 > 25.
    const res = await h.call("/api/v1/stt", { body: webm(), headers: { "Content-Type": "audio/webm" } });
    expect([res.status, (await bodyOf(res)).error.code]).toEqual([429, "quota_exceeded"]);
    expect(h.fetchCalls).toHaveLength(2);
  });

  it("enforces the lifetime Deepgram credit cap", async () => {
    const h = harness({ responder: () => new Response(new Uint8Array(100), { headers: { "Content-Type": "audio/mpeg" } }), vars: { DEEPGRAM_CREDIT_LIMIT_USD: "0.001" } });
    const res = await h.call("/api/v1/tts", json({ text: "x".repeat(100), language: "en" }));
    expect([res.status, (await bodyOf(res)).error.code]).toEqual([429, "quota_exceeded"]);
    expect(h.fetchCalls).toHaveLength(0);
  });

  it("keeps timed-out and 5xx Deepgram calls charged but refunds ones the provider refused", async () => {
    const day = new Date(NOW).toISOString().slice(0, 10);
    const timeout = harness({ responder: hangingFetch });
    expect((await timeout.call("/api/v1/tts", json({ text: "hello", language: "en" }))).status).toBe(504);
    expect(timeout.quota.ledger.usage(day).find((r) => r.capability === "tts")?.units).toBe(5);

    const refused = harness({ responder: () => jsonResponse({}, 401) });
    expect((await refused.call("/api/v1/tts", json({ text: "hello", language: "en" }))).status).toBe(502);
    expect(refused.quota.ledger.usage(day).find((r) => r.capability === "tts")?.units).toBe(0);
  });

  it("fails closed when the quota store is unavailable", async () => {
    const h = harness({ responder: okGemini });
    h.deps.quota = { reserve: async () => { throw new Error("DO down"); }, settle: async () => {}, release: async () => {} };
    const res = await h.call("/api/v1/llm", voice);
    expect([res.status, (await bodyOf(res)).error.code]).toEqual([503, "quota_unavailable"]);
    expect(h.fetchCalls).toHaveLength(0);
  });
});

describe("concurrent reservations", () => {
  const req = (over: Partial<ReserveRequest> = {}): ReserveRequest => ({
    capability: "llm", guest: false, rateKey: "k", rateLimit: 1000, units: 1, usd: 0, nowMs: NOW,
    limits: { daily: 3, guestDaily: 3, creditUsd: 1 }, ...over,
  });

  it("never grants more than the remaining quota to simultaneous requests", async () => {
    const q = memoryQuota();
    const results = await Promise.all(Array.from({ length: 20 }, () => q.client.reserve(req())));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
  });

  it("serializes many concurrent HTTP requests against one budget", async () => {
    const h = harness({ responder: okGemini, vars: { DAILY_LLM_REQUESTS: "5", TRUSTED_REQUESTS_PER_MINUTE: "100" } });
    const statuses = await Promise.all(Array.from({ length: 12 }, () => h.call("/api/v1/llm", voice).then((r) => r.status)));
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(7);
    expect(h.fetchCalls).toHaveLength(5);
  });

  it("rolls back a reservation transaction that fails midway", () => {
    const { sql, tx } = sqliteStore();
    let id = 0;
    const ledger = new Ledger(sql, tx, () => (id++ === 0 ? "dup" : "dup")); // second insert violates the primary key
    expect(ledger.reserve(req({ usd: 0.1 })).ok).toBe(true);
    expect(() => ledger.reserve(req({ usd: 0.1 }))).toThrow();
    expect(ledger.lifetimeUsd()).toBeCloseTo(0.1); // the failed reservation left nothing behind
  });

  it("settle across midnight adjusts the reservation's own day", () => {
    const q = memoryQuota();
    const r = q.ledger.reserve(req({ capability: "stt", units: 20, usd: 0.003, limits: { daily: 100, guestDaily: 100, creditUsd: 1 } }));
    if (!r.ok) throw new Error("expected ok");
    q.ledger.settle(r.id, 4, 0.0006);
    expect(q.ledger.usage("2026-11-29")[0]?.units).toBe(4);
    q.ledger.settle(r.id, 50, 1); // settling twice is ignored
    expect(q.ledger.usage("2026-11-29")[0]?.units).toBe(4);
  });
});

describe("provider failures are normalized and sanitized", () => {
  const cases: [string, () => Response | Promise<Response>, number, string][] = [
    ["auth failure", () => jsonResponse({ error: { message: `API key ${"AIza-leaky"} invalid` } }, 401), 502, "provider_auth_failed"],
    ["rate limit", () => jsonResponse({ error: "slow down" }, 429), 429, "provider_rate_limited"],
    ["server error", () => new Response("<html>stack trace at /srv/app.py</html>", { status: 503 }), 502, "provider_error"],
    ["garbage body", () => new Response("not json", { status: 200 }), 502, "invalid_provider_response"],
    ["network", () => Promise.reject(new TypeError("connect ECONNREFUSED 10.0.0.1")), 502, "provider_unavailable"],
  ];
  for (const [label, responder, status, code] of cases) {
    it(`${label} -> ${code}`, async () => {
      const h = harness({ responder });
      const res = await h.call("/api/v1/llm", voice);
      const text = await allText(res);
      expect([res.status, (await bodyOf(res)).error.code]).toEqual([status, code]);
      expect(text).not.toMatch(/AIza|stack trace|ECONNREFUSED|slow down|10\.0\.0\.1/);
    });
  }

  it("times out a hanging provider", async () => {
    const h = harness({ responder: hangingFetch });
    const res = await h.call("/api/v1/stt", { body: wav(1), headers: { "Content-Type": "audio/wav" } });
    expect([res.status, (await bodyOf(res)).error.code]).toEqual([504, "provider_timeout"]);
  });

  it("never leaks credentials in responses, headers or logs across every scenario", async () => {
    const scenarios = [
      harness({ responder: okGemini }),
      harness({ responder: () => jsonResponse(deepgramListen("hi")) }),
      harness({ responder: () => jsonResponse({}, 401) }),
      harness({ responder: hangingFetch }),
    ];
    const seen: string[] = [];
    for (const h of scenarios) {
      seen.push(await allText(await h.call("/api/v1/llm", voice)));
      seen.push(await allText(await h.call("/api/v1/stt", { body: wav(1), headers: { "Content-Type": "audio/wav" } })));
      seen.push(await allText(await h.call("/api/v1/tts", json({ text: "hi", language: "en" }))));
      seen.push(await allText(await h.call("/api/v1/tts", { token: null, ...json({ text: "hi", language: "en" }) })));
      seen.push(JSON.stringify(h.logs));
    }
    const blob = seen.join("\n");
    for (const secret of SECRET_STRINGS) expect(blob).not.toContain(secret);
    expect(blob).not.toMatch(/authorization:|x-goog-api-key|Token dg_/i);
  });
});

describe("audio duration parsing", () => {
  it("reads exact WAV and Ogg Opus durations and declines WebM", () => {
    expect(wavSeconds(wav(2.5))).toBeCloseTo(2.5);
    expect(oggOpusSeconds(oggOpus(7.25))).toBeCloseTo(7.25);
    expect(audioSeconds("webm", webm())).toBeNull();
    expect(oggOpusSeconds(new Uint8Array(100))).toBeNull();
  });
});
