// What every route handler receives, and the reserve -> call -> settle/release wrapper they all use.
import type { Config, Secrets } from "../config";
import { GatewayError } from "../errors";
import { reserve } from "../middleware/rate-limit";
import type { FetchLike } from "../providers/http";
import type { Capability, Logger, Principal, QuotaClient } from "../types";

export interface Deps {
  config: Config;
  secrets: Secrets;
  quota: QuotaClient;
  fetch: FetchLike;
  now: () => number;
  log: Logger;
}

export interface RouteContext {
  deps: Deps;
  principal: Principal;
  ipKey: string;
  requestId: string;
}

export interface Metered {
  response: Response;
  /** Actual usage reported by the provider; the reserved amount is kept when absent. */
  units?: number;
  usd?: number;
}

/**
 * Reserve quota, run the provider call, then settle to the actual usage. On failure the reservation is refunded only
 * when `refundable` and the provider provably did no billable work (it refused the request); otherwise it stays
 * charged, because a timed-out or failed call may still have been billed.
 */
export async function metered(
  ctx: RouteContext,
  capability: Capability,
  units: number,
  usd: number,
  refundable: boolean,
  call: () => Promise<Metered>,
): Promise<Response> {
  const { deps } = ctx;
  const reservation = await reserve(deps.quota, deps.config, ctx.principal, ctx.ipKey, capability, units, usd, deps.now());
  let outcome: Metered;
  try {
    outcome = await call();
  } catch (err) {
    const refund = refundable && err instanceof GatewayError && err.notBilled;
    await (refund ? deps.quota.release(reservation.id) : deps.quota.settle(reservation.id, units, usd)).catch(() =>
      deps.log({ request_id: ctx.requestId, event: "quota_settle_failed" }),
    );
    throw err;
  }
  await deps.quota
    .settle(reservation.id, outcome.units ?? units, outcome.usd ?? usd)
    .catch(() => deps.log({ request_id: ctx.requestId, event: "quota_settle_failed" }));
  return outcome.response;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

export function onlyParams(url: URL, allowed: string[]): void {
  for (const key of url.searchParams.keys()) if (!allowed.includes(key)) throw new GatewayError("invalid_request");
}
