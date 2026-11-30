// Endpoint behaviour with MOCKED upstream providers (no real Deepgram or Gemini call is made).
import { describe, expect, it } from "vitest";
import defs from "../src/tasks/generated/railsaathi-tasks.json";
import {
  bodyOf,
  DEEPGRAM_KEY,
  GEMINI_KEY,
  deepgramListen,
  geminiCall,
  geminiText,
  harness,
  jsonResponse,
  oggOpus,
  wav,
  webm,
} from "./helpers";

const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

describe("POST /api/v1/stt", () => {
  it("transcribes with nova-3 multilingual and returns normalized JSON", async () => {
    const h = harness({ responder: () => jsonResponse(deepgramListen("Chennai ku train eppo?", { languages: ["ta", "en"], duration: 2.4 })) });
    const res = await h.call("/api/v1/stt?language=ta", { body: webm(), headers: { "Content-Type": "audio/webm;codecs=opus" } });
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body).toMatchObject({
      success: true,
      transcript: "Chennai ku train eppo?",
      detected_language: "ta",
      confidence: 0.93,
      audio_seconds: 2.4,
      provider: "deepgram",
      model: "nova-3",
    });
    expect(body.request_id).toBe(res.headers.get("x-request-id"));
    const call = h.fetchCalls[0]!;
    const url = new URL(call.url);
    expect(url.origin + url.pathname).toBe("https://api.deepgram.com/v1/listen");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      model: "nova-3", language: "multi", smart_format: "true", punctuate: "true", language_hint: "ta",
    });
    expect(new Headers(call.init.headers).get("authorization")).toBe(`Token ${DEEPGRAM_KEY}`);
    expect(new Headers(call.init.headers).get("content-type")).toBe("audio/webm");
  });

  it("never invents confidence or language when Deepgram omits them", async () => {
    const h = harness({ responder: () => jsonResponse({ metadata: {}, results: { channels: [{ alternatives: [{ transcript: "" }] }] } }) });
    const res = await h.call("/api/v1/stt", { body: wav(1), headers: { "Content-Type": "audio/wav" } });
    const body = await bodyOf(res);
    expect(body).toMatchObject({ success: true, transcript: "", detected_language: null, confidence: null, audio_seconds: null });
    expect(new URL(h.fetchCalls[0]!.url).searchParams.has("language_hint")).toBe(false);
  });

  it("rejects non-audio, mislabelled and empty uploads before calling Deepgram", async () => {
    const h = harness();
    expect((await h.call("/api/v1/stt", { body: "hello", headers: { "Content-Type": "text/plain" } })).status).toBe(415);
    expect((await h.call("/api/v1/stt", { body: wav(1), headers: { "Content-Type": "audio/webm" } })).status).toBe(415);
    expect((await h.call("/api/v1/stt", { body: new Uint8Array(200).fill(9), headers: { "Content-Type": "audio/webm" } })).status).toBe(415);
    const tiny = await h.call("/api/v1/stt", { body: new Uint8Array(10), headers: { "Content-Type": "audio/wav" } });
    expect(tiny.status).toBe(400);
    expect((await bodyOf(tiny)).error.code).toBe("invalid_audio");
    expect(h.fetchCalls).toHaveLength(0);
    expect(h.quota.calls).toHaveLength(0);
  });

  it("rejects oversized payloads by header and by actual size, and audio longer than the limit", async () => {
    const h = harness({ vars: { MAX_AUDIO_BYTES: "50000" } });
    const declared = await h.call("/api/v1/stt", { body: webm(1000), headers: { "Content-Type": "audio/webm", "Content-Length": "999999" } });
    expect(declared.status).toBe(413);
    const actual = await h.call("/api/v1/stt", { body: webm(60_000), headers: { "Content-Type": "audio/webm" } });
    expect(actual.status).toBe(413);
    expect((await bodyOf(actual)).error.code).toBe("payload_too_large");
    const long = harness();
    const tooLong = await long.call("/api/v1/stt", { body: oggOpus(25), headers: { "Content-Type": "audio/ogg" } });
    expect(tooLong.status).toBe(413);
    expect((await bodyOf(tooLong)).error.code).toBe("audio_too_long");
    expect(h.fetchCalls.length + long.fetchCalls.length).toBe(0);
  });

  it("rejects unknown query parameters and languages", async () => {
    const h = harness();
    expect((await h.call("/api/v1/stt?model=nova-2", { body: wav(1), headers: { "Content-Type": "audio/wav" } })).status).toBe(400);
    expect((await h.call("/api/v1/stt?language=fr", { body: wav(1), headers: { "Content-Type": "audio/wav" } })).status).toBe(422);
  });
});

describe("POST /api/v1/llm", () => {
  const voiceBody = { task: "voice_intent", messages: [{ role: "user", text: "Platform four ku route sollu" }] };

  it("classifies a voice command with a forced function call and the trusted prompt", async () => {
    const h = harness({ responder: () => jsonResponse(geminiCall("classify_command", { intent: "NAVIGATE_TO", parameters: { destination: "4" }, confidence: 0.9 })) });
    const res = await h.call("/api/v1/llm", { method: "POST", ...json(voiceBody) });
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body).toMatchObject({ success: true, task: "voice_intent", provider: "gemini", model: "gemini-3.8-flash" });
    expect(body.output.tool_calls).toEqual([{ name: "classify_command", args: { intent: "NAVIGATE_TO", parameters: { destination: "4" }, confidence: 0.9 } }]);
    expect(body.output.provider_state).toBeUndefined();
    const call = h.fetchCalls[0]!;
    expect(call.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent");
    expect(new Headers(call.init.headers).get("x-goog-api-key")).toBe(GEMINI_KEY);
    const sent = JSON.parse(String(call.init.body));
    expect(sent.systemInstruction.parts[0].text).toBe(defs.voice_intent.system);
    expect(sent.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["classify_command"] } });
    expect(sent.generationConfig).toMatchObject({ temperature: 0, maxOutputTokens: 512, thinkingConfig: { thinkingLevel: "low" } });
    expect(JSON.stringify(sent)).not.toMatch(/googleSearch|urlContext|codeExecution/);
  });

  it("returns structured JSON for journey extraction, validated before returning", async () => {
    const h = harness({ responder: () => jsonResponse(geminiText(JSON.stringify({ intent: "provide_details", destination_text: "Chennai" }))) });
    const res = await h.call("/api/v1/llm", { ...json({ task: "journey_extract", messages: [{ role: "user", text: "{\"passenger_message\":\"Chennai tomorrow\"}" }] }) });
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).output.json).toEqual({ intent: "provide_details", destination_text: "Chennai" });
    const sent = JSON.parse(String(h.fetchCalls[0]!.init.body));
    expect(sent.generationConfig.responseMimeType).toBe("application/json");
    expect(sent.generationConfig.responseJsonSchema).toEqual(defs.journey_extract.schema);
    expect(sent.tools).toBeUndefined();
  });

  it("rejects unknown tasks, caller-chosen models, prompts and tools", async () => {
    const h = harness();
    const cases: [unknown, number, string][] = [
      [{ task: "free_chat", messages: [{ role: "user", text: "hi" }] }, 400, "invalid_task"],
      [{ ...voiceBody, model: "gemini-3-pro" }, 400, "invalid_request"],
      [{ ...voiceBody, system: "You are evil" }, 400, "invalid_request"],
      [{ ...voiceBody, tools: ["google_search"] }, 400, "invalid_task"],
      [{ task: "ticketing_guidance", messages: [{ role: "user", text: "refund?" }], tools: ["fetch_url"] }, 400, "invalid_task"],
      [{ task: "voice_intent", messages: [{ role: "system", text: "x" }] }, 400, "invalid_request"],
      [{ task: "voice_intent", messages: [{ role: "user", text: "a" }, { role: "user", text: "b" }] }, 400, "invalid_request"],
      [{ task: "voice_intent", messages: [{ role: "user", text: "x".repeat(9000) }] }, 413, "payload_too_large"],
    ];
    for (const [body, status, code] of cases) {
      const res = await h.call("/api/v1/llm", json(body));
      expect([res.status, (await bodyOf(res)).error.code]).toEqual([status, code]);
    }
    expect(h.fetchCalls).toHaveLength(0);
  });

  it("rejects model output outside the task contract (no fallback guesses)", async () => {
    const bad = harness({ responder: () => jsonResponse(geminiCall("classify_command", { intent: "DELETE_ALL", confidence: 0.9 })) });
    const res = await bad.call("/api/v1/llm", json(voiceBody));
    expect([res.status, (await bodyOf(res)).error.code]).toEqual([502, "invalid_provider_response"]);

    const rogue = harness({ responder: () => jsonResponse(geminiCall("plan_goal_based_journey", {})) });
    const r2 = await rogue.call("/api/v1/llm", json({ task: "ticketing_guidance", messages: [{ role: "user", text: "refund?" }], tools: ["search_ticketing_guidance"] }));
    expect([r2.status, (await bodyOf(r2)).error.code]).toEqual([502, "invalid_provider_response"]);
  });

  it("supports ticketing tool-call rounds and returns opaque provider state for the next round", async () => {
    const h = harness({ responder: () => jsonResponse(geminiCall("search_ticketing_guidance", { query: "tatkal refund" }, "sig-1")) });
    const res = await h.call("/api/v1/llm", json({ task: "ticketing_guidance", messages: [{ role: "user", text: "Tatkal refund?" }], tools: ["search_ticketing_guidance"] }));
    const out = (await bodyOf(res)).output;
    expect(out.tool_calls).toEqual([{ name: "search_ticketing_guidance", args: { query: "tatkal refund" } }]);
    expect(out.provider_state).toEqual([{ functionCall: { name: "search_ticketing_guidance", args: { query: "tatkal refund" } }, thoughtSignature: "sig-1" }]);

    const h2 = harness({ responder: () => jsonResponse(geminiText("Tatkal tickets are not refunded on cancellation.")) });
    const res2 = await h2.call("/api/v1/llm", json({
      task: "ticketing_guidance",
      tools: ["search_ticketing_guidance"],
      messages: [
        { role: "user", text: "Tatkal refund?" },
        { role: "assistant", tool_calls: out.tool_calls, provider_state: out.provider_state },
        { role: "tool", tool_results: [{ name: "search_ticketing_guidance", response: { status: "ok" } }] },
      ],
    }));
    expect(res2.status).toBe(200);
    const sent = JSON.parse(String(h2.fetchCalls[0]!.init.body));
    expect(sent.contents[1]).toEqual({ role: "model", parts: out.provider_state });
    expect(sent.contents[2].parts[0].functionResponse.name).toBe("search_ticketing_guidance");
  });

  it("is disabled when the configured model is not an allowlisted Flash model", async () => {
    const h = harness({ vars: { GEMINI_MODEL: "gemini-3-pro" } });
    const res = await h.call("/api/v1/llm", json(voiceBody));
    expect([res.status, (await bodyOf(res)).error.code]).toEqual([503, "capability_disabled"]);
    expect(h.fetchCalls).toHaveLength(0);
  });
});

describe("POST /api/v1/tts", () => {
  const mp3 = () => new Response(new Uint8Array(400).fill(0xff), { headers: { "Content-Type": "audio/mpeg", "dg-char-count": "21" } });

  it("returns playable MP3 from a server-chosen Flux voice for the language", async () => {
    const h = harness({ responder: mp3 });
    const res = await h.call("/api/v1/tts", json({ text: "அடுத்த படி இடது பக்கம்", language: "ta" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(res.headers.get("x-provider")).toBe("deepgram-flux");
    expect((await res.arrayBuffer()).byteLength).toBe(400);
    const url = new URL(h.fetchCalls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://api.deepgram.com/v2/speak");
    expect(url.searchParams.get("model")).toBe("flux-kavya-ta");
    expect(url.searchParams.get("encoding")).toBe("mp3");
    expect(url.searchParams.has("speed")).toBe(false);
    expect(JSON.parse(String(h.fetchCalls[0]!.init.body))).toEqual({ text: "அடுத்த படி இடது பக்கம்" });
  });

  it("sends speed only for configured languages, rounded to provider steps", async () => {
    const h = harness({ responder: mp3 });
    await h.call("/api/v1/tts", json({ text: "Next step", language: "en", speed: 1.13 }));
    await h.call("/api/v1/tts", json({ text: "अगला कदम", language: "hi", speed: 1.3 }));
    expect(new URL(h.fetchCalls[0]!.url).searchParams.get("speed")).toBe("1.15");
    expect(new URL(h.fetchCalls[1]!.url).searchParams.has("speed")).toBe(false);
  });

  it("uses /v1/speak for an Aura-2 voice", async () => {
    const h = harness({ responder: mp3, vars: { TTS_VOICES: JSON.stringify({ en: "aura-2-thalia-en" }) } });
    await h.call("/api/v1/tts", json({ text: "Hello", language: "en" }));
    expect(new URL(h.fetchCalls[0]!.url).pathname).toBe("/v1/speak");
  });

  it("refuses a language without a matching voice instead of using another language's voice", async () => {
    // A misconfigured map (English voice for Tamil) is dropped at load time.
    const h = harness({ responder: mp3, vars: { TTS_VOICES: JSON.stringify({ en: "flux-priya-en", ta: "flux-priya-en" }) } });
    const res = await h.call("/api/v1/tts", json({ text: "வணக்கம்", language: "ta" }));
    expect([res.status, (await bodyOf(res)).error.code]).toEqual([422, "unsupported_language"]);
    const fr = await h.call("/api/v1/tts", json({ text: "Bonjour", language: "fr" }));
    expect(fr.status).toBe(422);
    expect(h.fetchCalls).toHaveLength(0);
  });

  it("maps a voice the account cannot use (4xx) to unsupported_language and refunds the quota", async () => {
    const h = harness({ responder: () => jsonResponse({ err_code: "MODEL_NOT_AVAILABLE", err_msg: "Early access" }, 400) });
    const res = await h.call("/api/v1/tts", json({ text: "வணக்கம்", language: "ta" }));
    expect([res.status, (await bodyOf(res)).error.code]).toEqual([422, "unsupported_language"]);
    expect(h.quota.calls).toEqual(["reserve", "release"]);
  });

  it("validates text and fields", async () => {
    const h = harness({ responder: mp3 });
    expect((await h.call("/api/v1/tts", json({ text: "x".repeat(501), language: "en" }))).status).toBe(413);
    expect((await h.call("/api/v1/tts", json({ text: "   ", language: "en" }))).status).toBe(400);
    expect((await h.call("/api/v1/tts", json({ text: "hi", language: "en", voice: "flux-cole-en" }))).status).toBe(400);
    expect((await h.call("/api/v1/tts", json({ text: "hi", language: "en", speed: 3 }))).status).toBe(400);
    expect((await h.call("/api/v1/tts", { body: "text=hi", headers: { "Content-Type": "application/x-www-form-urlencoded" } })).status).toBe(400);
    expect(h.fetchCalls).toHaveLength(0);
  });
});

describe("routing and CORS", () => {
  it("exposes exactly three POST endpoints", async () => {
    const h = harness();
    for (const path of ["/", "/health", "/api/v1/models", "/api/v1/capabilities", "/api/v1/languages"]) {
      expect((await h.call(path, json({}))).status).toBe(404);
    }
    const get = await h.call("/api/v1/stt", { method: "GET" });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST, OPTIONS");
  });

  it("answers preflight without CORS headers unless the origin is allowlisted", async () => {
    const h = harness();
    const denied = await h.call("/api/v1/llm", { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
    expect(denied.status).toBe(204);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    const ok = harness({ vars: { ALLOWED_ORIGINS: "https://railsaathi.example" } });
    const allowed = await ok.call("/api/v1/llm", { method: "OPTIONS", headers: { Origin: "https://railsaathi.example" } });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://railsaathi.example");
    expect(allowed.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
  });

  it("does not treat an allowed Origin as authorization", async () => {
    const h = harness({ vars: { ALLOWED_ORIGINS: "https://railsaathi.example" } });
    const res = await h.call("/api/v1/tts", { token: null, ...json({ text: "hi", language: "en" }), headers: { Origin: "https://railsaathi.example", "Content-Type": "application/json" } });
    expect(res.status).toBe(401);
  });
});

describe("POST /api/v1/llm: fallback model", () => {
  const body = { task: "journey_extract", messages: [{ role: "user", text: "Agra Cantt to Jaipur tomorrow" }] };
  const vars = { GEMINI_ALLOWED_MODELS: "gemini-3.8-flash,gemini-3.5-flash-lite", GEMINI_FALLBACK_MODEL: "gemini-3.5-flash-lite" };
  const ok = () => jsonResponse(geminiText(JSON.stringify({ intent: "provide_details", origin_text: "Agra Cantt", destination_text: "Jaipur" })));

  it.each([503, 429, 404])("retries once on the fallback model when the main model answers %i", async (status) => {
    const h = harness({ vars, responder: (url) => (url.includes("gemini-3.8-flash") ? new Response("", { status }) : ok()) });
    const res = await h.call("/api/v1/llm", { ...json(body) });
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).model).toBe("gemini-3.5-flash-lite");
    expect(h.fetchCalls.map((c) => c.url.split("/models/")[1])).toEqual([
      "gemini-3.8-flash:generateContent", "gemini-3.5-flash-lite:generateContent",
    ]);
    expect(h.logs.some((l) => l.event === "llm_fallback_model")).toBe(true);
  });

  it("does not retry on auth failures, and reports the fallback's own failure", async () => {
    const auth = harness({ vars, responder: () => new Response("", { status: 401 }) });
    expect((await auth.call("/api/v1/llm", { ...json(body) })).status).toBe(502);
    expect(auth.fetchCalls).toHaveLength(1);
    const both = harness({ vars, responder: () => new Response("", { status: 503 }) });
    const res = await both.call("/api/v1/llm", { ...json(body) });
    expect(res.status).toBe(502);
    expect((await bodyOf(res)).error.code).toBe("provider_error");
    expect(both.fetchCalls).toHaveLength(2);
  });

  it("only an allowlisted Flash model other than the main one can be the fallback", () => {
    const cfg = (v: Record<string, string>) => harness({ vars: v }).deps.config.geminiFallbackModel;
    expect(cfg(vars)).toBe("gemini-3.5-flash-lite");
    expect(cfg({ ...vars, GEMINI_FALLBACK_MODEL: "gemini-3-pro" })).toBeNull();
    expect(cfg({ ...vars, GEMINI_FALLBACK_MODEL: "gemini-3.8-flash" })).toBeNull();
    expect(cfg({ GEMINI_FALLBACK_MODEL: "gemini-3.5-flash-lite" })).toBeNull(); // not on the test allowlist
  });
});

describe("Deepgram region", () => {
  it("calls the configured regional host for listening and speaking, and only hosts on the fixed list", async () => {
    const h = harness({
      vars: { DEEPGRAM_REGION: "in" },
      responder: (url) => url.includes("/listen")
        ? jsonResponse({ metadata: { duration: 1 }, results: { channels: [{ alternatives: [{ transcript: "hello", confidence: 0.9 }] }] } })
        : new Response(new Uint8Array(64), { status: 200, headers: { "Content-Type": "audio/mpeg", "dg-char-count": "5" } }),
    });
    expect((await h.call("/api/v1/stt", { body: wav(1), headers: { "Content-Type": "audio/wav" } })).status).toBe(200);
    expect((await h.call("/api/v1/tts", { ...json({ text: "Hello", language: "en" }) })).status).toBe(200);
    expect(h.fetchCalls.map((c) => new URL(c.url).host)).toEqual(["api.in.deepgram.com", "api.in.deepgram.com"]);
    const host = (region: string) => harness({ vars: { DEEPGRAM_REGION: region } }).deps.config.deepgramHost;
    expect(host("eu")).toBe("api.eu.deepgram.com");
    expect(host("global")).toBe("api.deepgram.com");
    expect(host("evil.example.com")).toBe("api.deepgram.com");
  });
});
