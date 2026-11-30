// Gemini Developer API (free tier): POST /v1beta/models/<model>:generateContent with the key in x-goog-api-key.
// The model comes from server config (allowlisted Flash models only); no tools are executed, no Google Search
// grounding, no URL context. Only text and function-call parts (and their opaque thought signatures) come back.
import { GatewayError } from "../errors";
import { callUpstream, jsonOf, type FetchLike } from "./http";

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface GeminiRequest {
  systemInstruction: { parts: { text: string }[] };
  contents: GeminiContent[];
  tools?: { functionDeclarations: { name: string; description: string; parametersJsonSchema: unknown }[] }[];
  toolConfig?: { functionCallingConfig: { mode: "ANY" | "AUTO" | "NONE"; allowedFunctionNames?: string[] } };
  generationConfig: {
    temperature: number;
    maxOutputTokens: number;
    responseMimeType?: string;
    responseJsonSchema?: unknown;
    thinkingConfig?: { thinkingLevel: string };
  };
}

export interface GeminiResult {
  /** Model parts with thoughts removed but thought signatures kept (needed to continue a function-calling turn). */
  parts: GeminiPart[];
  text: string;
  calls: { name: string; args: Record<string, unknown> }[];
  finishReason: string | null;
}

export function generateUrl(model: string): string {
  return `${GEMINI_BASE_URL}/${encodeURIComponent(model)}:generateContent`;
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function parseGenerate(body: unknown): GeminiResult {
  const root = obj(body);
  const candidate = obj((root?.candidates as unknown[] | undefined)?.[0]);
  const content = obj(candidate?.content);
  const rawParts = Array.isArray(content?.parts) ? (content.parts as unknown[]) : null;
  if (!candidate || !rawParts) throw new GatewayError("invalid_provider_response"); // blocked or empty
  const parts: GeminiPart[] = [];
  const texts: string[] = [];
  const calls: GeminiResult["calls"] = [];
  for (const raw of rawParts) {
    const p = obj(raw);
    if (!p) continue;
    const signature = typeof p.thoughtSignature === "string" ? p.thoughtSignature : undefined;
    if (p.thought === true) continue; // thought summaries are never forwarded
    const fc = obj(p.functionCall);
    if (fc && typeof fc.name === "string") {
      const args = obj(fc.args) ?? {};
      calls.push({ name: fc.name, args });
      parts.push({ functionCall: { name: fc.name, args }, ...(signature ? { thoughtSignature: signature } : {}) });
    } else if (typeof p.text === "string") {
      texts.push(p.text);
      parts.push({ text: p.text, ...(signature ? { thoughtSignature: signature } : {}) });
    }
  }
  return {
    parts,
    text: texts.join(""),
    calls,
    finishReason: typeof candidate.finishReason === "string" ? candidate.finishReason : null,
  };
}

export async function generate(
  fetcher: FetchLike,
  key: string,
  model: string,
  request: GeminiRequest,
  timeoutMs: number,
): Promise<GeminiResult> {
  const up = await callUpstream(
    fetcher,
    generateUrl(model),
    { method: "POST", headers: { "x-goog-api-key": key, "Content-Type": "application/json" }, body: JSON.stringify(request) },
    timeoutMs,
  );
  return parseGenerate(await jsonOf(up));
}
