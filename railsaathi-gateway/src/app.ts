// Request pipeline, free of Workers-only imports so it runs under Vitest with injected dependencies.
// Order: CORS preflight -> route -> method -> kill switch -> capability switch -> auth -> handler (validation,
// quota reservation, one upstream call, settlement). Every response carries X-Request-Id and no-store.
import { GatewayError, errorBody } from "./errors";
import { authenticate, clientKey } from "./middleware/auth";
import { corsHeaders, preflight } from "./middleware/cors";
import type { Deps, RouteContext } from "./routes/context";
import { handleLlm } from "./routes/llm";
import { handleStt } from "./routes/stt";
import { handleTts } from "./routes/tts";
import type { Capability } from "./types";

type Handler = (request: Request, ctx: RouteContext) => Promise<Response>;

const ROUTES: Record<string, { capability: Capability; handler: Handler }> = {
  "/api/v1/stt": { capability: "stt", handler: handleStt },
  "/api/v1/llm": { capability: "llm", handler: handleLlm },
  "/api/v1/tts": { capability: "tts", handler: handleTts },
};

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

function finish(response: Response, requestId: string, cors: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Request-Id", requestId);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}

export async function handle(request: Request, deps: Deps): Promise<Response> {
  const started = deps.now();
  const incoming = request.headers.get("x-request-id");
  const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
  const cors = corsHeaders(request, deps.config);
  const path = new URL(request.url).pathname;
  const route = ROUTES[path];
  let principal = "none";
  try {
    if (request.method === "OPTIONS") return finish(preflight(request, deps.config), requestId, {});
    if (!route) throw new GatewayError("not_found");
    if (request.method !== "POST") throw new GatewayError("method_not_allowed");
    if (deps.secrets.killSwitch) throw new GatewayError("service_disabled");
    if (!deps.config.enabled[route.capability]) throw new GatewayError("capability_disabled");
    const who = await authenticate(request, deps.config, deps.secrets);
    principal = who.kind;
    const ipKey = await clientKey(request, deps.secrets.ipSalt);
    const response = await route.handler(request, { deps, principal: who, ipKey, requestId });
    deps.log({ request_id: requestId, route: route.capability, status: response.status, principal, ms: deps.now() - started });
    return finish(response, requestId, cors);
  } catch (err) {
    const error = err instanceof GatewayError ? err : new GatewayError("internal_error");
    // Only the code and an exception class name are logged: never bodies, transcripts, text, keys or headers.
    deps.log({
      request_id: requestId,
      route: route?.capability ?? "unknown",
      status: error.status,
      code: error.code,
      principal,
      ms: deps.now() - started,
      ...(err instanceof GatewayError ? {} : { exception: err instanceof Error ? err.name : typeof err }),
    });
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (error.code === "method_not_allowed") headers.Allow = "POST, OPTIONS";
    return finish(new Response(errorBody(error, requestId), { status: error.status, headers }), requestId, cors);
  }
}
