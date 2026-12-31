import { BETA_CAP_USD, CAP_SLACK, orderUsd, type CapContext } from "@1delta-x/sdk";

import { t } from "../i18n";
import type { RestingOrder } from "./types";

/**
 * THE PRE-AUDIT CAPS (2026-10-22; Rootstock grant thread #1, #21, #25), in USD at today's
 * prices, Rootstock only:
 *  • per ORDER: no single order (a TWAP's whole size) worth more than the cap;
 *  • per WALLET: the wallet's OPEN orders (what they can still fill, i.e. what its exact
 *    approvals still let Settlement take) plus the new one may not pass the cap either.
 *    Filled orders no longer count: room frees up as orders fill or expire.
 *  • the TOTAL filled before the audit is enforced by the filler (beta-filler totalCap.ts,
 *    {@link BETA_TOTAL_FILL_CAP_USD}): it stops quoting and filling once reached.
 *
 * The per-order and per-wallet caps are enforced here (the UI) AND by the orderbook on every
 * POST /orders (packages/orderbook-worker/src/betaCap.ts), so an order posted straight to
 * the book cannot skip them. Both value an order with the SDK's `orderUsd` (stables at $1,
 * a rising input at its ceiling): a ticket this lets through is one the book takes.
 */
export const BETA_TOTAL_FILL_CAP_USD: Record<number, number> = { 30: 25_000 };

export function betaCapFor(chainId: number): number | undefined {
  return BETA_CAP_USD[chainId];
}

const same = (a: string | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();

/**
 * USD the wallet's open orders can still fill (soft-cancelled ones too: fillable until
 * expiry). Unpriced rests are skipped. A TWAP counts whole: `signed` is one slice of it.
 */
export function openUsd(a: {
  account: string;
  chainId: number;
  orders: readonly RestingOrder[];
  /** The API prices and the deployment's NativeBalance view. */
  prices: CapContext["prices"];
  nativeBalance?: string;
  chainOf: (marketId: string) => number;
}): number {
  const ctx: CapContext = { chainId: a.chainId, prices: a.prices, ...(a.nativeBalance ? { nativeBalance: a.nativeBalance } : {}) };
  let usd = 0;
  for (const o of a.orders) {
    if (!o.mine || !o.signed || !same(o.signed.order.maker, a.account) || a.chainOf(o.marketId) !== a.chainId) continue;
    const rest = o.size - o.filled;
    if (!(rest > 0)) continue;
    const whole = orderUsd(o.signed.order, ctx);
    if (whole !== undefined) usd += whole * (o.slices?.total ?? 1) * (rest / o.size);
  }
  return usd;
}

export interface CapVerdict {
  capUsd: number;
  /** Room the wallet's open orders leave (= capUsd without open orders). */
  leftUsd: number;
  over: boolean;
  /** Which cap the ticket breaks: the per-order one, or the wallet's open-order one. */
  kind?: "order" | "wallet";
}

/** The verdict for a ticket worth `ticketUsd`, with the wallet's open orders worth `open`. */
export function capCheck(capUsd: number, ticketUsd: number | undefined, open = 0): CapVerdict {
  const leftUsd = Math.max(0, capUsd - open);
  if (ticketUsd === undefined) return { capUsd, leftUsd, over: false };
  if (ticketUsd > capUsd * CAP_SLACK) return { capUsd, leftUsd, over: true, kind: "order" };
  if (ticketUsd > leftUsd * CAP_SLACK) return { capUsd, leftUsd, over: true, kind: "wallet" };
  return { capUsd, leftUsd, over: false };
}

/** The tooltip that states every pre-audit limit. */
export function capLimitsNote(capUsd: number, totalUsd: number | undefined): string {
  const fmt = (v: number) => `$${v.toLocaleString("en-US")}`;
  return totalUsd !== undefined
    ? t(
        "Pre-audit limits: each order is capped at {cap}, and a wallet's open orders together may not exceed {cap} (filled or expired orders no longer count). The beta also stops filling once {total} has been filled in total, until the audit is done.",
        { cap: fmt(capUsd), total: fmt(totalUsd) },
      )
    : t("Pre-audit limits: each order is capped at {cap}, and a wallet's open orders together may not exceed {cap} (filled or expired orders no longer count).", {
        cap: fmt(capUsd),
      });
}
