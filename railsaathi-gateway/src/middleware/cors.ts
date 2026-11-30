// Restricted CORS. RailSaathi calls the gateway from its backend, so no browser origin is allowed by default
// (ALLOWED_ORIGINS empty). CORS only limits browsers; it is never treated as authorization.
import type { Config } from "../config";

export function corsHeaders(request: Request, config: Config): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin || !config.allowedOrigins.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Expose-Headers": "X-Request-Id, X-Provider",
    Vary: "Origin",
  };
}

export function preflight(request: Request, config: Config): Response {
  const base = corsHeaders(request, config);
  const headers: Record<string, string> = { "Cache-Control": "no-store", ...base };
  if (base["Access-Control-Allow-Origin"]) {
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-Request-Id";
    headers["Access-Control-Max-Age"] = "600";
  }
  return new Response(null, { status: 204, headers });
}
