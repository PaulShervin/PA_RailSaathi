// Persistent quota ledger on SQLite (Durable Object storage in production, node:sqlite in tests).
//
// Every provider call is preceded by reserve(): in ONE synchronous transaction it checks the per-key rate window,
// the daily caps (global, and guest when the caller is a guest) and the lifetime Deepgram credit cap, then charges
// the reservation. A Durable Object runs one event at a time and the transaction has no await inside, so two
// concurrent requests can never both take the last unit. After the call, settle() swaps the reserved amounts for
// the actual ones, or release() refunds them when the provider provably did no billable work. A reservation that is
// never settled (crash, timeout) simply stays charged: failures cost quota, never money.
import type { Capability, ReserveRequest, ReserveResult } from "../types";

export interface SqlCursor {
  toArray(): Record<string, unknown>[];
}
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}
export type Transaction = <T>(fn: () => T) => T;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS usage_daily (day TEXT NOT NULL, scope TEXT NOT NULL, capability TEXT NOT NULL,
     units REAL NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, scope, capability))`,
  `CREATE TABLE IF NOT EXISTS lifetime (provider TEXT PRIMARY KEY, usd REAL NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS rate_window (key TEXT NOT NULL, minute INTEGER NOT NULL, count INTEGER NOT NULL,
     PRIMARY KEY (key, minute))`,
  `CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, day TEXT NOT NULL, capability TEXT NOT NULL,
     guest INTEGER NOT NULL, units REAL NOT NULL, usd REAL NOT NULL, created_ms INTEGER NOT NULL)`,
];
const DEEPGRAM = "deepgram";
const STALE_RESERVATION_MS = 2 * 86_400_000;

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export class Ledger {
  constructor(private sql: SqlLike, private tx: Transaction, private newId: () => string = () => crypto.randomUUID()) {
    for (const stmt of SCHEMA) this.sql.exec(stmt);
  }

  private scalar(query: string, ...bindings: unknown[]): number {
    const row = this.sql.exec(query, ...bindings).toArray()[0];
    const v = row ? Object.values(row)[0] : 0;
    return typeof v === "number" ? v : Number(v ?? 0) || 0;
  }

  private used(day: string, scope: string, cap: Capability): number {
    return this.scalar("SELECT units FROM usage_daily WHERE day = ? AND scope = ? AND capability = ?", day, scope, cap);
  }

  private add(day: string, scope: string, cap: Capability, units: number, requests: number): void {
    this.sql.exec(
      `INSERT INTO usage_daily (day, scope, capability, units, requests) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (day, scope, capability) DO UPDATE SET units = MAX(0, units + excluded.units),
       requests = requests + excluded.requests`,
      day, scope, cap, units, requests,
    );
  }

  private addUsd(usd: number): void {
    if (usd === 0) return;
    this.sql.exec("INSERT OR IGNORE INTO lifetime (provider, usd) VALUES (?, 0)", DEEPGRAM);
    this.sql.exec("UPDATE lifetime SET usd = MAX(0, usd + ?) WHERE provider = ?", usd, DEEPGRAM);
  }

  reserve(r: ReserveRequest): ReserveResult {
    return this.tx(() => {
      const minute = Math.floor(r.nowMs / 60_000);
      this.sql.exec("DELETE FROM rate_window WHERE minute < ?", minute - 1);
      const count = this.scalar("SELECT count FROM rate_window WHERE key = ? AND minute = ?", r.rateKey, minute);
      if (count >= r.rateLimit) return { ok: false, code: "rate_limited", scope: "rate" } as const;
      this.sql.exec(
        `INSERT INTO rate_window (key, minute, count) VALUES (?, ?, 1)
         ON CONFLICT (key, minute) DO UPDATE SET count = count + 1`,
        r.rateKey, minute,
      );

      const day = utcDay(r.nowMs);
      if (this.used(day, "global", r.capability) + r.units > r.limits.daily) {
        return { ok: false, code: "quota_exceeded", scope: "daily" } as const;
      }
      if (r.guest && this.used(day, "guest", r.capability) + r.units > r.limits.guestDaily) {
        return { ok: false, code: "quota_exceeded", scope: "guest_daily" } as const;
      }
      if (r.usd > 0 && this.lifetimeUsd() + r.usd > r.limits.creditUsd) {
        return { ok: false, code: "quota_exceeded", scope: "credit" } as const;
      }

      this.add(day, "global", r.capability, r.units, 1);
      if (r.guest) this.add(day, "guest", r.capability, r.units, 1);
      this.addUsd(r.usd);
      const id = this.newId();
      this.sql.exec(
        "INSERT INTO reservations (id, day, capability, guest, units, usd, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id, day, r.capability, r.guest ? 1 : 0, r.units, r.usd, r.nowMs,
      );
      this.sql.exec("DELETE FROM reservations WHERE created_ms < ?", r.nowMs - STALE_RESERVATION_MS);
      return { ok: true, id } as const;
    });
  }

  /** Replace the reserved amounts with the actual ones. Unknown or already-settled ids are ignored. */
  settle(id: string, units: number, usd: number): void {
    this.tx(() => {
      const row = this.sql.exec("SELECT day, capability, guest, units, usd FROM reservations WHERE id = ?", id).toArray()[0];
      if (!row) return;
      const day = String(row.day);
      const cap = String(row.capability) as Capability;
      const du = Math.max(0, units) - Number(row.units);
      const dusd = Math.max(0, usd) - Number(row.usd);
      if (du !== 0) {
        this.add(day, "global", cap, du, 0);
        if (Number(row.guest) === 1) this.add(day, "guest", cap, du, 0);
      }
      this.addUsd(dusd);
      this.sql.exec("DELETE FROM reservations WHERE id = ?", id);
    });
  }

  release(id: string): void {
    this.settle(id, 0, 0);
  }

  lifetimeUsd(): number {
    return this.scalar("SELECT usd FROM lifetime WHERE provider = ?", DEEPGRAM);
  }

  usage(day: string): Record<string, unknown>[] {
    return this.sql.exec("SELECT scope, capability, units, requests FROM usage_daily WHERE day = ?", day).toArray();
  }
}
