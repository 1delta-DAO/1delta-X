/**
 * What an order IS, at every moment, as the UI says it — pure, so the labels on
 * the order card and in the orders table are pinned by tests rather than
 * assembled inline in JSX.
 *
 * 2026-10-11: a filled market order showed as type "Limit", status "PARTIAL"
 * with its bar at 100 %, then vanished when its 300 s life ran out — and Recent
 * fills stayed empty, because the fill row waited on the fill index and the
 * expiry dropped the order (and its pending fill) first. The rules here:
 *
 *   • type: a market ticket's order says "Market" (it is a short Dutch auction
 *     from the filler's quote), a limit "Limit", a TWAP "TWAP".
 *   • status: "filled" once filled ≥ size, "partial" only for 0 < filled < size.
 *   • an order LEAVES the open orders when it is done — filled, expired or
 *     cancelled on-chain — and always leaves a row in Recent fills saying which
 *     ({@link outcomeOf}); with a transaction link when one is known.
 */
import { msg, t } from "../i18n";
import type { Fill, RestingOrder } from "./types";

/** Fraction of `size` treated as "all of it" (float dust from wei → human). */
const FULL = 1 - 1e-6;

export function orderTypeLabel(o: Pick<RestingOrder, "type">): string {
  return o.type === "market" ? t("Market") : o.type === "twap" ? "TWAP" : t("Limit");
}

/** Whether `filled` covers `size` (to float dust). */
export function isFull(filled: number, size: number): boolean {
  return size > 0 && filled >= size * FULL;
}

export type RowStatus =
  | "open"
  | "partial"
  | "filling"
  | "fill-pending"
  | "filled"
  | "expired"
  | "soft-cancelled"
  | "off-book";

/**
 * The open-orders status column. Order of precedence: what the maker did (soft
 * cancel), then what the chain did (filled), then what is in flight (a filler's
 * submitted fill), then what the book did (off book), then the clock.
 */
export function rowStatus(o: RestingOrder, now: number = Date.now()): RowStatus {
  if (o.cancelled === "soft") return "soft-cancelled";
  if (isFull(o.filled, o.size)) return "filled";
  if (o.pendingFill) return "fill-pending";
  if (o.offBook) return "off-book";
  if (o.expiresAt <= now) return "expired";
  if (o.slices && o.slices.done > 0) return "filling";
  return o.filled > 0 ? "partial" : "open";
}

const ROW_STATUS_LABEL: Record<RowStatus, string> = {
  open: msg("open"),
  partial: msg("partial"),
  filling: msg("filling"),
  "fill-pending": msg("fill submitted"),
  filled: msg("filled"),
  expired: msg("expired"),
  "soft-cancelled": msg("hidden · still fillable"),
  "off-book": msg("off book · still fillable"),
};

export function rowStatusLabel(s: RowStatus): string {
  return t(ROW_STATUS_LABEL[s]);
}

/** How a finished order ended. */
export type Outcome = "filled" | "partially-filled" | "expired" | "cancelled";

/** `Settlement.filled(hash)` == this means cancelled on-chain (OrderState.sol). */
export const CANCELLED_SENTINEL = (1n << 256n) - 1n;

/**
 * The outcome of an order that left the book, from its on-chain fill state in
 * ANCHOR wei (`Settlement.filled(hash)`).
 */
export function outcomeOf(a: { filledWei: bigint; anchor: bigint; cancelled?: boolean }): Outcome {
  if (a.filledWei === CANCELLED_SENTINEL) return "cancelled";
  if (a.anchor > 0n && a.filledWei >= a.anchor) return "filled";
  if (a.cancelled) return "cancelled";
  return a.filledWei > 0n ? "partially-filled" : "expired";
}

/**
 * Read a chain fill state (lib/chain.ts `readFillState`) into progress + a cancel flag.
 *
 * A FILL-ONCE order (`timing` bit 100) records its fill by consuming its NONCE, not
 * in `filled(hash)` (which stays 0) — and a nonce cancel consumes the same bit. The
 * chain cannot tell the two apart; the app can, for its own cancels:
 *   • the app sent an on-chain cancel for it (`userCancelled`) → cancelled;
 *   • otherwise a consumed nonce is the fill → filled = the whole anchor (a fill-once
 *     fill is all-or-nothing: the core reverts `FillOnceMustBeFull` on anything less).
 * A SOFT cancel does not count: it never touches the nonce (the order stays fillable
 * on-chain until expiry), so a nonce consumed after one is the fill it did not stop.
 * The by-hash sentinel in `filled` is a cancel whatever the order's shape.
 */
export function chainFillOutcome(a: {
  filled: bigint;
  nonceConsumed: boolean;
  fillOnce: boolean;
  anchor: bigint;
  userCancelled: boolean;
}): { filledWei: bigint; cancelled: boolean } {
  if (a.filled === CANCELLED_SENTINEL) return { filledWei: 0n, cancelled: true };
  if (a.fillOnce && a.nonceConsumed) return a.userCancelled ? { filledWei: 0n, cancelled: true } : { filledWei: a.anchor, cancelled: false };
  return { filledWei: a.filled > a.anchor ? a.anchor : a.filled, cancelled: false };
}

const OUTCOME_LABEL: Record<Outcome, string> = {
  filled: msg("filled"),
  "partially-filled": msg("partially filled"),
  expired: msg("expired"),
  cancelled: msg("cancelled"),
};

export function outcomeLabel(o: Outcome): string {
  return t(OUTCOME_LABEL[o]);
}

/**
 * Whether an open row is done and must move to Recent fills now.
 * `pendingIndex`: the chain moved further than any fill row explains yet.
 */
export function retireReason(
  o: Pick<RestingOrder, "size" | "filled" | "expiresAt">,
  a: { now: number; cancelledOnChain?: boolean },
): Outcome | null {
  if (isFull(o.filled, o.size)) return "filled";
  if (a.cancelledOnChain) return "cancelled";
  if (o.expiresAt <= a.now) return o.filled > 0 ? "partially-filled" : "expired";
  return null;
}

/** The row an order leaves in Recent fills when it finishes with nothing (more) to show as a fill. */
export function outcomeEntry(
  o: Pick<RestingOrder, "id" | "marketId" | "side" | "type" | "size" | "filled" | "price" | "signed" | "native">,
  outcome: Outcome,
  at: number,
): Fill {
  return {
    id: `${o.id}-${outcome}`,
    ...(o.native ? { native: true } : {}),
    ...(o.signed ? { maker: o.signed.order.maker } : {}),
    orderHash: o.id,
    orderType: o.type,
    marketId: o.marketId,
    side: o.side,
    size: 0,
    orderSize: o.size,
    filledPct: o.size > 0 ? Math.min(100, (o.filled / o.size) * 100) : 0,
    price: o.price,
    source: "LMT",
    filler: "—",
    tx: "",
    at,
    mine: true,
    simulated: false,
    status: outcome,
  };
}

/** The Recent-fills status cell for one entry. */
export function fillStatusLabel(f: Pick<Fill, "status" | "filledPct" | "size">): string {
  const s = f.status ?? "filled";
  if ((s === "expired" || s === "cancelled") && f.filledPct !== undefined && f.filledPct > 0) {
    const pct = f.filledPct.toFixed(0);
    return s === "expired" ? t("expired · {pct}% filled", { pct }) : t("cancelled · {pct}% filled", { pct });
  }
  return s === "partial" ? t("partial fill") : outcomeLabel(s);
}

// ---------------------------------------------------------------- the order card

/**
 * The one status line under a signed ticket:
 *   Signing… → Posted to the orderbook → Fill submitted · tx ↗ → Filled · tx ↗
 *   (or Partially filled / Expired / Cancelled / Off book).
 */
export type OrderPhase =
  | { kind: "signing" }
  /** Signed while its funding transactions mine (task 32): posted when the last receipt lands. */
  | { kind: "funding" }
  /** Signed, but the funding did not complete (a rejected or failed step): posted once it does. */
  | { kind: "held" }
  | { kind: "posting" }
  | { kind: "posted"; simulated: boolean }
  | { kind: "fill-pending"; tx: string }
  | { kind: "partial"; pct: number; tx: string }
  | { kind: "filled"; tx: string }
  | { kind: "expired"; pct: number }
  | { kind: "cancelled"; pct: number }
  | { kind: "off-book"; reason: string }
  | { kind: "unknown" };

/**
 * Where the order behind `hash` stands, from the live rows and the fills list.
 * A row still open wins; a finished order is read from its Recent-fills entries.
 */
export function orderPhase(hash: string, orders: readonly RestingOrder[], fills: readonly Fill[], now: number = Date.now()): OrderPhase {
  const h = hash.toLowerCase();
  const row = orders.find((o) => o.id.toLowerCase() === h || o.signedOrders?.some((s) => s.hash.toLowerCase() === h));
  const mine = fills.filter((f) => f.orderHash?.toLowerCase() === h || f.id.toLowerCase().includes(h));
  const lastTx = mine.find((f) => f.tx)?.tx ?? "";
  if (row) {
    const s = rowStatus(row, now);
    const pct = row.size > 0 ? Math.min(100, (row.filled / row.size) * 100) : 0;
    if (s === "filled") return { kind: "filled", tx: lastTx };
    if (s === "fill-pending") return { kind: "fill-pending", tx: row.pendingFill!.txHash };
    if (s === "off-book") return { kind: "off-book", reason: row.offBook ?? "" };
    if (s === "expired") return { kind: "expired", pct };
    if (row.filled > 0) return { kind: "partial", pct, tx: lastTx };
    return { kind: "posted", simulated: row.book !== "remote" };
  }
  if (!mine.length) return { kind: "unknown" };
  // fills() is newest first: the newest entry carries the final word.
  const final = mine.find((f) => f.status === "expired" || f.status === "cancelled");
  if (final) return { kind: final.status as "expired" | "cancelled", pct: final.filledPct ?? 0 };
  if (mine.some((f) => f.status === "filled")) return { kind: "filled", tx: lastTx };
  const pct = mine.reduce((p, f) => p + (f.orderSize ? (f.size / f.orderSize) * 100 : 0), 0);
  return { kind: "partial", pct: Math.min(100, pct), tx: lastTx };
}

export interface PhaseLine {
  text: string;
  tone: "busy" | "ok" | "done" | "warn" | "dim";
  tx?: string;
}

export function phaseLine(p: OrderPhase): PhaseLine {
  switch (p.kind) {
    case "signing":
      return { text: t("Signing… confirm in your wallet"), tone: "busy" };
    case "funding":
      return { text: t("Signed · funding confirms, then the order is posted…"), tone: "busy" };
    case "held":
      return { text: t("Signed · not posted yet: finish the funding step above and it posts"), tone: "warn" };
    case "posting":
      return { text: t("Posting to the orderbook…"), tone: "busy" };
    case "posted":
      return p.simulated
        ? { text: t("Signed · in the simulated book (nothing broadcast)"), tone: "dim" }
        : { text: t("Posted to the orderbook · waiting for a filler"), tone: "busy" };
    case "fill-pending":
      return { text: t("Fill submitted"), tone: "busy", tx: p.tx };
    case "partial":
      return { text: t("Partially filled · {pct}%", { pct: p.pct.toFixed(0) }), tone: "ok", tx: p.tx || undefined };
    case "filled":
      return { text: t("Filled ✓"), tone: "done", tx: p.tx || undefined };
    case "expired":
      return { text: p.pct > 0 ? t("Expired · {pct}% filled", { pct: p.pct.toFixed(0) }) : t("Expired · not filled"), tone: "dim" };
    case "cancelled":
      return { text: p.pct > 0 ? t("Cancelled · {pct}% filled", { pct: p.pct.toFixed(0) }) : t("Cancelled"), tone: "dim" };
    case "off-book":
      return { text: t("Off the book · still fillable until expiry"), tone: "warn" };
    case "unknown":
      return { text: t("Signed"), tone: "dim" };
  }
}

/**
 * Whether an Orders-panel entry belongs to `account`. The book holds every wallet
 * this tab restored or signed with (switching wallets does not clear it), so the
 * panel scopes to the connected one. An entry with no known maker, or no
 * connected account, matches.
 */
export function belongsTo(maker: string | undefined, account: string | undefined): boolean {
  return !maker || !account || maker.toLowerCase() === account.toLowerCase();
}
