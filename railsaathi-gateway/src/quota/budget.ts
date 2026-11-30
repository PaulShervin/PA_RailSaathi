// The QuotaGuard Durable Object: one SQLite-backed instance ("global") owns every counter. Its storage survives
// Worker redeployments, so daily and lifetime counters are never reset by a deploy. Called through RPC only (it has
// no fetch handler and no public route).
import { DurableObject } from "cloudflare:workers";
import type { Env, QuotaClient, ReserveRequest, ReserveResult } from "../types";
import { Ledger } from "./ledger";

export class QuotaGuard extends DurableObject<Env> {
  private ledger: Ledger;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ledger = new Ledger(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn));
  }

  reserve(req: ReserveRequest): ReserveResult {
    return this.ledger.reserve(req);
  }

  settle(id: string, units: number, usd: number): void {
    this.ledger.settle(id, units, usd);
  }

  release(id: string): void {
    this.ledger.release(id);
  }
}

interface QuotaStub {
  reserve(req: ReserveRequest): Promise<ReserveResult>;
  settle(id: string, units: number, usd: number): Promise<void>;
  release(id: string): Promise<void>;
}

export function quotaClient(env: Env): QuotaClient {
  const stub = env.QUOTA.get(env.QUOTA.idFromName("global")) as unknown as QuotaStub;
  return {
    reserve: (req) => stub.reserve(req),
    settle: (id, units, usd) => stub.settle(id, units, usd),
    release: (id) => stub.release(id),
  };
}
