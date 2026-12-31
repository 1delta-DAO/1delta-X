import { CAP_SLACK, orderUsd, restShare, type CapContext, type Order, type UsdTable } from "@1delta-x/sdk";

/**
 * THE PRE-AUDIT CAPS ON ANNOUNCE (task 32 part 3 item 2; grant thread #1, #21, #25).
 *
 * The app enforces them in the UI (packages/app/src/lib/betaCap.ts): no single order worth
 * more than the cap, and a wallet's OPEN orders (their unfilled rest, soft-cancelled ones
 * included: still fillable until expiry) plus the new one not either. An order posted
 * straight to the book skipped that; the book now applies the same rule to every
 * `POST /orders`, from the orders it already holds. Filled and expired orders free the room.
 *
 * VALUE. The SDK's `orderUsd`, the one valuation the app uses too: the INPUT at its most,
 * stables at $1. An open order counts its unfilled rest (the settlement's `filled` counter,
 * pro rata to the fill denominator).
 *
 * PRICES. Tokens that are not a $1 stable come from Sushi's public price API — the app's
 * source (lib/usdPrices.ts) — cached {@link PRICE_TTL_MS} and kept up to
 * {@link PRICE_STALE_MS} while the API fails.
 *
 * FAIL OPEN only where it must: an order the book cannot price at all (an unknown token, no
 * stable leg while the API is down) is admitted — refusing every order of a pair whenever a
 * price API is down would close the beta, not bound it — and an unpriced OPEN order counts
 * as nothing (as in the app). A priced order over the cap is always refused.
 */

/** How long a fetched price table is used, ms. */
export const PRICE_TTL_MS = 5 * 60_000;
/** How long a table is still used while every refresh fails, ms. */
export const PRICE_STALE_MS = 60 * 60_000;
/** Give the price API this long, ms (it sits on the POST /orders path). */
export const PRICE_TIMEOUT_MS = 3_000;
export const SUSHI_PRICE_URL = (chainId: number) => `https://api.sushi.com/price/v1/${chainId}`;

export type CapVerdict = { ok: true } | { ok: false; reason: string };

/**
 * The verdict for `order` with the maker's open orders `open` (each with its filled
 * counter). `capUsd` 0 = off.
 */
export function checkBetaCap(capUsd: number, order: Order, open: ReadonlyArray<{ order: Order; filled: bigint | null }>, ctx: CapContext): CapVerdict {
  if (!(capUsd > 0)) return { ok: true };
  const usd = orderUsd(order, ctx);
  if (usd === undefined) return { ok: true }; // unpriceable: fail open (see the header)
  const fmt = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
  if (usd > capUsd * CAP_SLACK) return { ok: false, reason: `pre-audit beta cap: this order is worth ~${fmt(usd)}, above the ${fmt(capUsd)} per-order limit` };
  let openUsd = 0;
  for (const o of open) {
    const v = orderUsd(o.order, ctx);
    if (v !== undefined) openUsd += v * restShare(o.order, o.filled);
  }
  const left = Math.max(0, capUsd - openUsd);
  if (usd > left * CAP_SLACK) {
    return { ok: false, reason: `pre-audit beta cap: this wallet's open orders are worth ~${fmt(openUsd)}; with this one (~${fmt(usd)}) they would pass the ${fmt(capUsd)} per-wallet limit (filled or expired orders free the room)` };
  }
  return { ok: true };
}

/** Parse the price API body: finite positive prices under 0x-addresses, lower-cased (the app's parser). */
export function parseUsdTable(raw: unknown): UsdTable {
  const out: UsdTable = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (/^0x[0-9a-fA-F]{40}$/.test(k) && typeof v === "number" && Number.isFinite(v) && v > 0 && v < 1e12) out[k.toLowerCase()] = v;
  }
  return out;
}

/** Sushi's price table for `chainId`; throws on any HTTP / timeout / shape failure. */
export async function fetchSushiPrices(chainId: number, doFetch: typeof fetch = fetch): Promise<UsdTable> {
  const res = await doFetch(SUSHI_PRICE_URL(chainId), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(PRICE_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`prices: HTTP ${res.status}`);
  return parseUsdTable(await res.json());
}

/** A cached price table: fresh for {@link PRICE_TTL_MS}, kept up to {@link PRICE_STALE_MS} while refreshes fail. */
export class PriceCache {
  private table: UsdTable | undefined;
  private at = 0;
  private triedAt = 0;

  constructor(private readonly load: () => Promise<UsdTable>) {}

  async get(nowMs: number): Promise<UsdTable> {
    if (this.table && nowMs - this.at < PRICE_TTL_MS) return this.table;
    // A refresh (failed or not) is tried at most once per minute: a down API costs one
    // POST the timeout, not every POST.
    if (this.triedAt === 0 || nowMs - this.triedAt >= 60_000) {
      this.triedAt = nowMs;
      try {
        this.table = await this.load();
        this.at = nowMs;
        return this.table;
      } catch {
        // fall through to the stale table
      }
    }
    return this.table && nowMs - this.at < PRICE_STALE_MS ? this.table : {};
  }
}
