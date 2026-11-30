// Per-caller rate limit and quota reservation in front of every provider call. The counting itself happens
// atomically in the QuotaGuard Durable Object (quota/ledger.ts); this module only decides the key, the limits and
// what to do when the store cannot be reached (fail closed: no reservation, no provider call).
import type { Config } from "../config";
import { GatewayError } from "../errors";
import type { Capability, Principal, QuotaClient } from "../types";

export interface Reservation {
  id: string;
}

export async function reserve(
  quota: QuotaClient,
  config: Config,
  principal: Principal,
  ipKey: string,
  capability: Capability,
  units: number,
  usd: number,
  nowMs: number,
): Promise<Reservation> {
  // Guests are limited per IP. The trusted RailSaathi backend sends every passenger's traffic from its own IP,
  // so it gets its own (higher) per-IP budget instead of sharing the anonymous one.
  const guest = principal.kind === "guest";
  const rateKey = guest ? `guest:${ipKey}` : `trusted:${ipKey}`;
  const rateLimit = guest ? Math.min(config.guestPerMinute, config.ipPerMinute) : config.trustedPerMinute;
  let result;
  try {
    result = await quota.reserve({
      capability,
      guest,
      rateKey,
      rateLimit,
      units,
      usd,
      nowMs,
      limits: { daily: config.daily[capability], guestDaily: config.guestDaily[capability], creditUsd: config.creditUsd },
    });
  } catch {
    throw new GatewayError("quota_unavailable");
  }
  if (!result.ok) throw new GatewayError(result.code);
  return { id: result.id };
}
