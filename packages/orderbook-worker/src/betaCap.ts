import { isProportional, OrderSide, type Order } from "@1delta-x/sdk";

/**
 * THE PRE-AUDIT CAPS ON ANNOUNCE (task 32 part 3 item 2; grant thread #1, #21, #25).
 *
 * The app enforces them in the UI (packages/app/src/lib/betaCap.ts): no single order worth
 * more than the cap, and a wallet's OPEN orders (their unfilled rest, soft-cancelled ones
 * included: still fillable until expiry) plus the new one not either. An order posted
 * straight to the book skipped that; the book now applies the same rule to every
 * `POST /orders`, from the orders it already holds. Filled and expired orders free the room.
 *
 * VALUE. An order is worth its INPUT, the most the maker's approval lets Settlement take
 * (a rising input at its ceiling), which is what the app's ticket figure measures; an
 * input the book cannot price falls back to the OUTPUT's start. An open order counts its
 * unfilled rest (the settlement's `filled` counter, pro rata to the fill denominator).
 *
 * PRICES. $1 for the chain's stables (no lookup); every other token from Sushi's public
 * price API — the app's source (lib/usdPrices.ts) — cached {@link PRICE_TTL_MS} and kept up to
 * {@link PRICE_STALE_MS} while the API fails. Decimals come from a pinned table (the book has
 * no business reading them on a write path).
 *
 * FAIL OPEN only where it must: an order the book cannot price at all (an unknown token, no
 * stable leg while the API is down) is admitted — refusing every order of a pair whenever a
 * price API is down would close the beta, not bound it — and an unpriced OPEN order counts
 * as nothing (as in the app). A priced order over the cap is always refused.
 */

/** Per chain, in USD: the code default (`BETA_CAP_USD` overrides, `0` turns it off). */
export const BETA_CAP_USD_DEFAULT: Record<number, number> = { 30: 1_000 };
/** The app's slack: prices move between the form and the check, a ticket AT the cap must pass. */
export const CAP_SLACK = 1.005;
/** How long a fetched price table is used, ms. */
export const PRICE_TTL_MS = 5 * 60_000;
/** How long a table is still used while every refresh fails, ms. */
export const PRICE_STALE_MS = 60 * 60_000;
/** Give the price API this long, ms (it sits on the POST /orders path). */
export const PRICE_TIMEOUT_MS = 3_000;
export const SUSHI_PRICE_URL = (chainId: number) => `https://api.sushi.com/price/v1/${chainId}`;

interface TokenInfo {
  decimals: number;
  /** A $1 stable: priced without a lookup. */
  stable?: true;
}

/** Pinned per chain (lower-case address): the app's market tokens (config/markets.ts). */
export const CAP_TOKENS: Record<number, Record<string, TokenInfo>> = {
  30: {
    "0x542fda317318ebf1d3deaf76e0b632741a7e677d": { decimals: 18 }, // WRBTC
    "0x779ded0c9e1022225f8e0630b35a9b54be713736": { decimals: 6, stable: true }, // USD₮0
    "0x2f6f07cdcf3588944bf4c42ac74ff24bf56e7590": { decimals: 18 }, // WETH
    "0x3a15461d8ae0f0fb5fa2629e9da7d66a794a6e37": { decimals: 18, stable: true }, // USDRIF
    "0x2acc95758f8b5f583470ba265eb685a8f45fc9d5": { decimals: 18 }, // RIF
    "0xaf368c91793cb22739386dfcbbb2f1a9e4bcbebf": { decimals: 6, stable: true }, // USDT
    "0x74c9f2b00581f1b11aa7ff05aa9f608b7389de67": { decimals: 6, stable: true }, // USDC.e
    "0xf4d27c56595ed59b66cc7f03cff5193e4bd74a61": { decimals: 18 }, // RIFP
    "0xe700691da7b9851f2f35f8b8182c69c53ccad9db": { decimals: 18, stable: true }, // DOC
    "0x9ac7fe28967b30e3a4e6e03286d715b42b453d10": { decimals: 18 }, // MOC
  },
};
/** The wrapped native coin per chain: the NativeBalance view (a raw-coin receipt) is priced as it. */
export const WRAPPED_NATIVE: Record<number, string> = { 30: "0x542fda317318ebf1d3deaf76e0b632741a7e677d" };

/** Lower-case address → USD per whole token. */
export type UsdTable = Record<string, number>;

export interface CapContext {
  chainId: number;
  /** API prices (may be empty). */
  prices: UsdTable;
  /** The book's NativeBalance view, if any. */
  nativeBalance?: string;
}

function infoOf(token: string, ctx: CapContext): { info: TokenInfo; priceKey: string } | undefined {
  let t = token.toLowerCase();
  if (ctx.nativeBalance && t === ctx.nativeBalance.toLowerCase()) t = WRAPPED_NATIVE[ctx.chainId] ?? t;
  const info = CAP_TOKENS[ctx.chainId]?.[t];
  return info ? { info, priceKey: t } : undefined;
}

/** USD per whole `token`, or undefined. */
export function usdPer(token: string, ctx: CapContext): number | undefined {
  const i = infoOf(token, ctx);
  if (!i) return undefined;
  if (i.info.stable) return 1;
  const p = ctx.prices[i.priceKey];
  return p !== undefined && Number.isFinite(p) && p > 0 ? p : undefined;
}

/** The tokens of `order` that need an API price (known, not a stable). */
export function needsPrices(order: Order, ctx: Omit<CapContext, "prices">): boolean {
  return [...order.legsIn, ...order.legsOut].some((l) => {
    const i = infoOf(l.token, { ...ctx, prices: {} });
    return !!i && !i.info.stable;
  });
}

function legsUsd(legs: ReadonlyArray<{ token: string; amount: bigint }>, ctx: CapContext): number | undefined {
  let usd = 0;
  for (const l of legs) {
    const i = infoOf(l.token, ctx);
    const px = usdPer(l.token, ctx);
    if (!i || px === undefined) return undefined;
    usd += (Number(l.amount) / 10 ** i.info.decimals) * px;
  }
  return usd;
}

/** The whole order's USD value: its inputs at their most (a rising input's ceiling), else its outputs at start. */
export function orderUsd(order: Order, ctx: CapContext): number | undefined {
  const ins = order.legsIn.some((l) => isProportional(l.start))
    ? undefined
    : legsUsd(order.legsIn.map((l) => ({ token: l.token, amount: l.end > l.start ? l.end : l.start })), ctx);
  if (ins !== undefined) return ins;
  return legsUsd(order.legsOut.map((l) => ({ token: l.token, amount: l.start })), ctx);
}

/** The unfilled share of `order`, given the settlement's `filled` counter (null = unknown: nothing filled). */
export function restShare(order: Order, filled: bigint | null): number {
  const anchor = order.fillTotal > 0n ? order.fillTotal : order.side === OrderSide.SELL ? order.legsIn[0]?.start ?? 0n : order.legsOut[0]?.start ?? 0n;
  if (anchor === 0n || isProportional(anchor)) return 1;
  const f = filled ?? 0n;
  if (f >= anchor) return 0;
  return Number(anchor - f) / Number(anchor);
}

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
