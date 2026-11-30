// Gateway authorization. CORS, Origin and RailSaathi's own session tokens are NOT authorization: only a privately
// provisioned bearer token (GATEWAY_TOKENS secret) makes a caller trusted. Without a token the caller is a guest,
// which is refused unless GUEST_MODE is explicitly on (and then tightly quota limited).
import type { Config, Secrets } from "../config";
import { GatewayError } from "../errors";
import type { Principal } from "../types";

const encoder = new TextEncoder();

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

/** Constant-time comparison of two equal-length digests. */
function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export async function authenticate(request: Request, config: Config, secrets: Secrets): Promise<Principal> {
  const header = request.headers.get("authorization");
  if (header !== null) {
    const match = /^Bearer\s+(\S{1,512})$/i.exec(header.trim());
    if (!match || secrets.tokens.length === 0) throw new GatewayError("unauthorized");
    const presented = await digest(match[1] ?? "");
    let ok = false;
    for (const token of secrets.tokens) {
      // Compare every token (no early exit) so timing does not reveal how many exist or which matched.
      if (same(presented, await digest(token))) ok = true;
    }
    if (!ok) throw new GatewayError("unauthorized");
    return { kind: "trusted" };
  }
  if (config.guestMode) return { kind: "guest" };
  throw new GatewayError("unauthorized");
}

/** Salted SHA-256 of the client IP (CF-Connecting-IP is set by Cloudflare and cannot be forged by the client). */
export async function clientKey(request: Request, salt: string): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const bytes = await digest(`${salt}:${ip}`);
  return Array.from(bytes.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}
