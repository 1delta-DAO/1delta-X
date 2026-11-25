/**
 * Per-source health of the API route sources (Sushi, Nordstern, SwaptoX): every call
 * the route strategy makes — fills and `/quote` alike — counted as a success, a
 * timeout or an error over a rolling window, plus how long a source has failed every
 * call since its last success.
 *
 * A miss is transient for the ORDER (./routeFiller.ts `apiRoutes`), so nothing else
 * notices a source that is down: Nordstern answered HTTP 502 for a whole day
 * (2026-11-24/25) and quotes just lost it. The host reads {@link SourceHealth.snapshot}
 * for its health endpoint and {@link SourceHealth.down} for its alert.
 *
 * Plain data, JSON-serialisable ({@link SourceHealth.toJSON} / {@link SourceHealth.load}),
 * so a host can carry it across restarts. Knobs are code constants (no new env vars:
 * the worker's wrangler.toml is at Cloudflare's binding cap).
 */

/** How a call ended: a validated route ("ok"), no answer in time, or anything else. */
export type SourceOutcome = "ok" | "timeout" | "error";

/** The rolling window the counts cover, ms (one hour). */
export const SOURCE_WINDOW_MS = 3_600_000;
/** The counts' granularity, ms (one-minute buckets). */
export const SOURCE_BUCKET_MS = 60_000;
/** A source that has failed EVERY call for this long is down, ms (one hour). */
export const SOURCE_DOWN_MS = 3_600_000;
/** …and only after at least this many failed calls (one stray miss an hour ago is not an outage). */
export const SOURCE_DOWN_MIN_CALLS = 3;

/** A timeout: our AbortSignal deadline, the SwaptoX small-ticket cap, a gateway timeout. */
export function classifyMiss(reason: string): Exclude<SourceOutcome, "ok"> {
  return /time(d)?[ -]?out|aborted|no answer within|HTTP 504/i.test(reason) ? "timeout" : "error";
}

interface Bucket {
  /** The bucket's start, ms (a multiple of {@link SOURCE_BUCKET_MS}). */
  at: number;
  ok: number;
  timeout: number;
  error: number;
}

/** What is kept per source. */
export interface SourceRecord {
  buckets: Bucket[];
  lastOkAt?: number;
  /** The first failed call after the last success (unset while the last call succeeded). */
  failingSince?: number;
  /** Failed calls since the last success. */
  failsSinceOk: number;
  lastCallAt?: number;
  lastError?: string;
}

/** One source's figures over the window, for a health endpoint. */
export interface SourceStats {
  ok: number;
  timeout: number;
  error: number;
  lastOkAt: number | null;
  lastCallAt: number | null;
  /** Failing every call since (ms), or null. */
  failingSince: number | null;
  failsSinceOk: number;
  /** {@link SourceHealth.isDown}: every call failed for at least {@link SOURCE_DOWN_MS}. */
  down: boolean;
}

export type SourceHealthJson = Record<string, SourceRecord>;

export class SourceHealth {
  private readonly sources = new Map<string, SourceRecord>();

  constructor(saved?: SourceHealthJson) {
    if (saved) this.load(saved);
  }

  /** Replace the state with a saved one (malformed entries are dropped). */
  load(saved: SourceHealthJson): void {
    this.sources.clear();
    if (!saved || typeof saved !== "object") return;
    for (const [name, r] of Object.entries(saved)) {
      if (!r || !Array.isArray(r.buckets)) continue;
      const buckets = r.buckets.filter((b) => b && Number.isFinite(b.at) && [b.ok, b.timeout, b.error].every((n) => Number.isFinite(n) && n >= 0));
      this.sources.set(name, { ...r, buckets, failsSinceOk: Number.isFinite(r.failsSinceOk) ? r.failsSinceOk : 0 });
    }
  }

  toJSON(): SourceHealthJson {
    return Object.fromEntries(this.sources);
  }

  /** Count one call of `source` that ended `outcome` at `now` (`reason`: the miss, kept for the alert text). */
  record(source: string, outcome: SourceOutcome, now: number, reason?: string): void {
    let r = this.sources.get(source);
    if (!r) {
      r = { buckets: [], failsSinceOk: 0 };
      this.sources.set(source, r);
    }
    const at = now - (now % SOURCE_BUCKET_MS);
    let b = r.buckets[r.buckets.length - 1];
    if (!b || b.at !== at) {
      b = { at, ok: 0, timeout: 0, error: 0 };
      r.buckets.push(b);
    }
    b[outcome]++;
    this.prune(r, now);
    r.lastCallAt = now;
    if (outcome === "ok") {
      r.lastOkAt = now;
      r.failingSince = undefined;
      r.failsSinceOk = 0;
    } else {
      r.failingSince ??= now;
      r.failsSinceOk++;
      if (reason !== undefined) r.lastError = reason.slice(0, 200);
    }
  }

  private prune(r: SourceRecord, now: number): void {
    const from = now - SOURCE_WINDOW_MS;
    while (r.buckets.length > 0 && r.buckets[0]!.at + SOURCE_BUCKET_MS <= from) r.buckets.shift();
  }

  /** Every call of `source` has failed for at least {@link SOURCE_DOWN_MS}, over at least {@link SOURCE_DOWN_MIN_CALLS} calls. */
  isDown(source: string, now: number): boolean {
    const r = this.sources.get(source);
    return !!r && r.failingSince !== undefined && now - r.failingSince >= SOURCE_DOWN_MS && r.failsSinceOk >= SOURCE_DOWN_MIN_CALLS;
  }

  /** The sources that are down at `now` ({@link isDown}), with what the alert says. */
  down(now: number): Array<{ source: string; since: number; calls: number; lastError?: string }> {
    const out: Array<{ source: string; since: number; calls: number; lastError?: string }> = [];
    for (const [source, r] of this.sources) {
      if (!this.isDown(source, now)) continue;
      out.push({ source, since: r.failingSince!, calls: r.failsSinceOk, ...(r.lastError !== undefined ? { lastError: r.lastError } : {}) });
    }
    return out;
  }

  /** Counts over the window (no reasons: those can quote a provider's message and stay off a public endpoint). */
  snapshot(now: number): Record<string, SourceStats> {
    const out: Record<string, SourceStats> = {};
    const from = now - SOURCE_WINDOW_MS;
    for (const [source, r] of this.sources) {
      const s = { ok: 0, timeout: 0, error: 0 };
      for (const b of r.buckets) {
        if (b.at + SOURCE_BUCKET_MS <= from) continue;
        s.ok += b.ok;
        s.timeout += b.timeout;
        s.error += b.error;
      }
      out[source] = {
        ...s,
        lastOkAt: r.lastOkAt ?? null,
        lastCallAt: r.lastCallAt ?? null,
        failingSince: r.failingSince ?? null,
        failsSinceOk: r.failsSinceOk,
        down: this.isDown(source, now),
      };
    }
    return out;
  }

  /** The last miss's reason per source (for an authenticated status page). */
  lastErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [source, r] of this.sources) if (r.lastError !== undefined) out[source] = r.lastError;
    return out;
  }
}
