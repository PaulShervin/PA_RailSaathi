// The LLM task allowlist. Each task is one existing RailSaathi LLM use; its system prompt, tool declarations and JSON
// schema come from RailSaathi itself (generated/railsaathi-tasks.json, exported by
// backend/scripts/export_gateway_tasks.py). Callers choose a task and send the conversation; they can never send a
// system prompt, a model name, a tool definition, a URL or a grounding option.
//
//   voice_intent        one utterance -> one forced `classify_command` call (backend app/voice)
//   journey_extract     one planner message -> IntentUpdate JSON (structured output; backend app/intent)
//   ticketing_guidance  multi-turn guidance with RailSaathi's allowlisted tool declarations; the model may only
//                       REQUEST a tool call, RailSaathi validates and executes it (backend app/agent)
//
// Context-aware clarification is not a separate LLM task in RailSaathi: clarifying questions are chosen by the
// deterministic workflow engine, and pending-answer context is part of journey_extract's input.
import { GatewayError } from "../errors";
import type { GeminiContent, GeminiPart, GeminiRequest, GeminiResult } from "../providers/gemini";
import defs from "./generated/railsaathi-tasks.json";

export type TaskName = "voice_intent" | "journey_extract" | "ticketing_guidance";
export const TASKS: readonly TaskName[] = ["voice_intent", "journey_extract", "ticketing_guidance"];

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const VOICE_TOOL = defs.voice_intent.tool as ToolDef;
const TICKETING_TOOLS = new Map((defs.ticketing_guidance.tools as ToolDef[]).map((t) => [t.name, t]));
const VOICE_INTENTS = new Set<string>(
  ((VOICE_TOOL.parameters.properties as Record<string, { enum?: string[] }>).intent?.enum ?? []) as string[],
);

/** Output token budget per task. Gemini counts thinking tokens against maxOutputTokens, and the existing journey
 * extraction already allows 800 output tokens, so only voice_intent fits the 512 default. All are capped by
 * LLM_MAX_OUTPUT_TOKENS_CAP. */
const SPEC: Record<TaskName, { maxOutputTokens: number; temperature: number }> = {
  voice_intent: { maxOutputTokens: 512, temperature: 0 },
  journey_extract: { maxOutputTokens: 1024, temperature: 0 },
  ticketing_guidance: { maxOutputTokens: 1024, temperature: 0.3 },
};

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_MESSAGES = 24;
const MAX_STATE_PARTS = 16;
const MAX_STATE_CHARS = 48_000;
const MAX_ANSWER_CHARS = 8000;
/** Documented Gemini placeholder for replaying a function call whose real thought signature is not available. */
const SKIP_SIGNATURE = "skip_thought_signature_validator";

interface ToolCallIn {
  name: string;
  args: Record<string, unknown>;
}
interface ToolResultIn {
  name: string;
  response: Record<string, unknown>;
}
export interface MessageIn {
  role: "user" | "assistant" | "tool";
  text: string;
  toolCalls: ToolCallIn[];
  toolResults: ToolResultIn[];
  state: GeminiPart[] | null;
}
export interface LlmInput {
  task: TaskName;
  messages: MessageIn[];
  tools: string[];
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function bad(): never {
  throw new GatewayError("invalid_request");
}

function parseState(raw: unknown, allowed: Set<string>): GeminiPart[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_STATE_PARTS || JSON.stringify(raw).length > MAX_STATE_CHARS) bad();
  return raw.map((r) => {
    const p = obj(r) ?? bad();
    const sig = p.thoughtSignature;
    if (sig !== undefined && typeof sig !== "string") bad();
    const signature = typeof sig === "string" ? { thoughtSignature: sig } : {};
    const fc = obj(p.functionCall);
    if (fc) {
      if (typeof fc.name !== "string" || !allowed.has(fc.name)) bad();
      return { functionCall: { name: fc.name, args: obj(fc.args) ?? {} }, ...signature };
    }
    if (typeof p.text === "string") return { text: p.text, ...signature };
    return bad();
  });
}

function parseMessage(raw: unknown, allowedCalls: Set<string>): MessageIn {
  const m = obj(raw) ?? bad();
  const role = m.role;
  if (role !== "user" && role !== "assistant" && role !== "tool") bad();
  const text = m.text === undefined ? "" : typeof m.text === "string" ? m.text : bad();
  const toolCalls = (Array.isArray(m.tool_calls) ? m.tool_calls : m.tool_calls === undefined ? [] : bad()).map((c) => {
    const o = obj(c) ?? bad();
    if (typeof o.name !== "string" || !NAME.test(o.name) || !allowedCalls.has(o.name)) bad();
    return { name: o.name, args: obj(o.args) ?? {} };
  });
  const toolResults = (Array.isArray(m.tool_results) ? m.tool_results : m.tool_results === undefined ? [] : bad()).map((r) => {
    const o = obj(r) ?? bad();
    if (typeof o.name !== "string" || !NAME.test(o.name)) bad();
    return { name: o.name, response: obj(o.response) ?? bad() };
  });
  if (role === "user" && (!text.trim() || toolCalls.length || toolResults.length)) bad();
  if (role === "tool" && (toolResults.length === 0 || toolCalls.length || text)) bad();
  if (role === "assistant" && toolResults.length) bad();
  const state = role === "assistant" ? parseState(m.provider_state, allowedCalls) : null;
  return { role, text, toolCalls, toolResults, state };
}

function size(m: MessageIn): number {
  let n = m.text.length;
  for (const c of m.toolCalls) n += c.name.length + JSON.stringify(c.args).length;
  for (const r of m.toolResults) n += r.name.length + JSON.stringify(r.response).length;
  return n;
}

export function parseLlmInput(body: Record<string, unknown>, maxInputChars: number): LlmInput {
  const task = body.task;
  if (typeof task !== "string" || !(TASKS as readonly string[]).includes(task)) throw new GatewayError("invalid_task");
  for (const key of Object.keys(body)) if (!["task", "messages", "tools"].includes(key)) bad(); // no model, prompt, url
  const name = task as TaskName;

  let tools: string[] = [];
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.some((t) => typeof t !== "string")) bad();
    tools = [...new Set(body.tools as string[])];
  }
  if (name === "voice_intent") {
    if (tools.some((t) => t !== VOICE_TOOL.name)) throw new GatewayError("invalid_task");
    tools = [VOICE_TOOL.name];
  } else if (name === "journey_extract") {
    if (tools.length) throw new GatewayError("invalid_task");
  } else if (tools.some((t) => !TICKETING_TOOLS.has(t))) {
    throw new GatewayError("invalid_task");
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > MAX_MESSAGES) bad();
  const messages = body.messages.map((m) => parseMessage(m, new Set(name === "ticketing_guidance" ? TICKETING_TOOLS.keys() : [])));
  if (name !== "ticketing_guidance" && (messages.length !== 1 || messages[0]?.role !== "user")) bad();
  if (messages.reduce((n, m) => n + size(m), 0) > maxInputChars) throw new GatewayError("payload_too_large");
  return { task: name, messages, tools };
}

function contents(messages: MessageIn[]): GeminiContent[] {
  return messages.map((m): GeminiContent => {
    if (m.role === "user") return { role: "user", parts: [{ text: m.text }] };
    if (m.role === "tool") {
      return { role: "user", parts: m.toolResults.map((r) => ({ functionResponse: { name: r.name, response: r.response } })) };
    }
    if (m.state && m.state.length) return { role: "model", parts: m.state };
    const parts: GeminiPart[] = m.text ? [{ text: m.text }] : [];
    for (const c of m.toolCalls) parts.push({ functionCall: { name: c.name, args: c.args }, thoughtSignature: SKIP_SIGNATURE });
    return { role: "model", parts: parts.length ? parts : [{ text: "" }] };
  });
}

export function buildRequest(input: LlmInput, outputTokenCap: number, thinkingLevel: string | null): GeminiRequest {
  const spec = SPEC[input.task];
  const generationConfig: GeminiRequest["generationConfig"] = {
    temperature: spec.temperature,
    maxOutputTokens: Math.min(spec.maxOutputTokens, outputTokenCap),
    ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
  };
  if (input.task === "voice_intent") {
    return {
      systemInstruction: { parts: [{ text: defs.voice_intent.system }] },
      contents: contents(input.messages),
      tools: [{ functionDeclarations: [{ name: VOICE_TOOL.name, description: VOICE_TOOL.description, parametersJsonSchema: VOICE_TOOL.parameters }] }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [VOICE_TOOL.name] } },
      generationConfig,
    };
  }
  if (input.task === "journey_extract") {
    return {
      systemInstruction: { parts: [{ text: defs.journey_extract.system }] },
      contents: contents(input.messages),
      generationConfig: { ...generationConfig, responseMimeType: "application/json", responseJsonSchema: defs.journey_extract.schema },
    };
  }
  const declared = input.tools.map((t) => TICKETING_TOOLS.get(t)!);
  return {
    systemInstruction: { parts: [{ text: defs.ticketing_guidance.system }] },
    contents: contents(input.messages),
    ...(declared.length
      ? {
          tools: [{ functionDeclarations: declared.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }],
          toolConfig: { functionCallingConfig: { mode: "AUTO" as const } },
        }
      : {}),
    generationConfig,
  };
}

export interface LlmOutput {
  text: string;
  tool_calls: { name: string; args: Record<string, unknown> }[];
  json?: Record<string, unknown>;
  provider_state?: GeminiPart[];
}

/** Validate the model's answer for the task before it leaves the gateway. Anything unexpected is an error, so
 * RailSaathi falls back instead of acting on it. RailSaathi validates again on its side. */
export function shapeOutput(input: LlmInput, result: GeminiResult): LlmOutput {
  if (result.finishReason === "MAX_TOKENS" && result.calls.length === 0) throw new GatewayError("invalid_provider_response");
  if (input.task === "voice_intent") {
    const call = result.calls.find((c) => c.name === VOICE_TOOL.name);
    const intent = call?.args.intent;
    const confidence = call?.args.confidence;
    if (!call || typeof intent !== "string" || !VOICE_INTENTS.has(intent)) throw new GatewayError("invalid_provider_response");
    if (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1)) throw new GatewayError("invalid_provider_response");
    return { text: "", tool_calls: [{ name: call.name, args: call.args }] };
  }
  if (input.task === "journey_extract") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.text);
    } catch {
      throw new GatewayError("invalid_provider_response");
    }
    const json = obj(parsed);
    if (!json) throw new GatewayError("invalid_provider_response");
    return { text: "", tool_calls: [], json };
  }
  const allowed = new Set(input.tools);
  if (result.calls.some((c) => !allowed.has(c.name))) throw new GatewayError("invalid_provider_response");
  if (!result.calls.length && !result.text.trim()) throw new GatewayError("invalid_provider_response");
  return {
    text: result.text.slice(0, MAX_ANSWER_CHARS),
    tool_calls: result.calls,
    provider_state: result.parts,
  };
}
