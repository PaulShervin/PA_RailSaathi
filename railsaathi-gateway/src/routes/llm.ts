// POST /api/v1/llm  {"task": "voice_intent"|"journey_extract"|"ticketing_guidance", "messages": [...], "tools"?: [...]}
// 200 {success, task, output: {text, tool_calls, json?, provider_state?}, provider, model, request_id}
// Every forwarded request counts against the daily LLM quota, even if Gemini fails (it may still count upstream).
import { GatewayError } from "../errors";
import { readJson } from "../middleware/validation";
import { generate } from "../providers/gemini";
import { buildRequest, parseLlmInput, shapeOutput } from "../tasks";
import { json, metered, onlyParams, type RouteContext } from "./context";

const MAX_BODY_BYTES = 262_144; // conversation text is limited separately (MAX_LLM_INPUT_CHARS)
// Errors worth one more try on the fallback model (overload, per-model rate limit, Google's intermittent empty 404).
// Not auth failures (same key) and not timeouts (the time is already spent).
const RETRY_ON_FALLBACK = new Set([
  "provider_error", "provider_rate_limited", "provider_rejected", "provider_unavailable", "invalid_provider_response",
]);
const MIN_FALLBACK_MS = 2500; // or half the LLM timeout, when that is shorter

export async function handleLlm(request: Request, ctx: RouteContext): Promise<Response> {
  const { config, secrets } = ctx.deps;
  if (!config.geminiModel) throw new GatewayError("capability_disabled");
  if (!secrets.geminiKey) throw new GatewayError("provider_not_configured");
  onlyParams(new URL(request.url), []);
  const input = parseLlmInput(await readJson(request, MAX_BODY_BYTES), config.maxLlmInputChars);
  const model = config.geminiModel;

  return metered(ctx, "llm", 1, 0, false, async () => {
    const body = buildRequest(input, config.llmMaxOutputTokensCap, config.thinkingLevel);
    const started = Date.now();
    let used = model;
    let result;
    try {
      result = await generate(ctx.deps.fetch, secrets.geminiKey, model, body, config.timeoutMs.llm);
    } catch (err) {
      // The main model is overloaded or refused this call fast: try the fallback model once, in the time left.
      const fallback = config.geminiFallbackModel;
      const left = config.timeoutMs.llm - (Date.now() - started);
      if (!fallback || !(err instanceof GatewayError) || !RETRY_ON_FALLBACK.has(err.code) || left < Math.min(MIN_FALLBACK_MS, config.timeoutMs.llm / 2)) throw err;
      ctx.deps.log({ request_id: ctx.requestId, event: "llm_fallback_model", code: err.code });
      used = fallback;
      result = await generate(ctx.deps.fetch, secrets.geminiKey, fallback, body, left);
    }
    return {
      response: json({
        success: true,
        task: input.task,
        output: shapeOutput(input, result),
        provider: "gemini",
        model: used,
        request_id: ctx.requestId,
      }),
    };
  });
}
