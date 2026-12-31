import { isProportional } from "./proportional";
import { OrderSide, type Order } from "./types";

/**
 * What an order is WORTH for the pre-audit caps. One valuation for the two places that
 * enforce them: the app's ticket (packages/app/src/lib/betaCap.ts) and the orderbook's
 * `POST /orders` (packages/orderbook-worker/src/betaCap.ts). Two copies drifted: the app
 * priced stables from the price API and the book at $1, so a "Max" ticket was refused
 * after the maker had signed it.
 *
 * VALUE. An order is worth its INPUT, the most the maker's approval lets Settlement take
 * (a rising input at its ceiling); an input that cannot be priced falls back to the
 * OUTPUT's start.
 *
 * PRICES. $1 for the chain's stables (no lookup); every other token from the caller's
 * price table. Decimals come from the pinned table below.
 */

/** The cap per order and per wallet's open orders, in USD, by chain. */
export const BETA_CAP_USD: Record<number, number> = { 30: 1_000 };
/** Prices move between the form and the check: a ticket AT the cap must pass. */
export const CAP_SLACK = 1.005;

interface TokenInfo {
  decimals: number;
  /** A $1 stable: priced without a lookup. */
  stable?: true;
}

/** Pinned per chain (lower-case address): the app's market tokens (config/markets.ts). */
const CAP_TOKENS: Record<number, Record<string, TokenInfo>> = {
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
const WRAPPED_NATIVE: Record<number, string> = { 30: "0x542fda317318ebf1d3deaf76e0b632741a7e677d" };

/** Lower-case address → USD per whole token. */
export type UsdTable = Record<string, number>;

export interface CapContext {
  chainId: number;
  /** API prices (may be empty). */
  prices: UsdTable;
  /** The deployment's NativeBalance view, if any. */
  nativeBalance?: string;
}

/** Whether `token` is one of the chain's pinned $1 stables. */
export function isUsdStable(chainId: number, token: string): boolean {
  return CAP_TOKENS[chainId]?.[token.toLowerCase()]?.stable === true;
}

function infoOf(token: string, ctx: CapContext): { info: TokenInfo; priceKey: string } | undefined {
  let t = token.toLowerCase();
  if (ctx.nativeBalance && t === ctx.nativeBalance.toLowerCase()) t = WRAPPED_NATIVE[ctx.chainId] ?? t;
  const info = CAP_TOKENS[ctx.chainId]?.[t];
  return info ? { info, priceKey: t } : undefined;
}

/** USD per whole `token` for the caps, or undefined. */
export function capUsdPer(token: string, ctx: CapContext): number | undefined {
  const i = infoOf(token, ctx);
  if (!i) return undefined;
  if (i.info.stable) return 1;
  const p = ctx.prices[i.priceKey];
  return p !== undefined && Number.isFinite(p) && p > 0 ? p : undefined;
}

/** Whether pricing `order` needs the price table (a leg is known and not a stable). */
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
    const px = capUsdPer(l.token, ctx);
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
