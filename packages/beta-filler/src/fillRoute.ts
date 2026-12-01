/**
 * How a fill was made, in the vocabulary of the redemption-backed report (task 32 C,
 * e2e/redemption-report.ts): ONE rule shared by the filler's own log (stamped on every fill
 * it sends, `TxInfo.route`) and the report, which derives the same facts from chain data
 * alone — so the two agree on every fill.
 *
 *   redemption     the redeem strategy: `executeFillAndRedeem`, MoC `redeemTP` in the
 *                  fill tx (on chain: the solver's `RedemptionInitiated` in the receipt)
 *   mint           the redeem strategy's mint-backed entries (`executeFillAndMint`,
 *                  `executeSwapFillAndMint`, `executeFillSwapAndMint`): MoC `mintTP` in
 *                  the fill tx (on chain: the solver's `MintInitiated`, or any `mintTP`
 *                  enqueue by our own address, in the receipt)
 *   dex            the route strategy: an AggregatorFillSolver routed it (on chain: the
 *                  `OrderFilled` solver is one of ours)
 *   spot           the operator EOA's spot reserve: `fillUpTo` from the wallet, a ticket of
 *                  at most SPOT_MAX_TICKET_USD (on chain: the EOA filled it, notional ≤ the
 *                  spot ceiling — the chain cannot tell spot from the inventory directions,
 *                  so the size decides, exactly as the live dispatcher does: spot takes the
 *                  small tickets, the directions the rest)
 *   inventory-eoa  the operator EOA's inventory directions (the RIF rail, the USDRIF buy side)
 *   external       someone else's filler (report only)
 */
export type FillRoute = "redemption" | "mint" | "dex" | "spot" | "inventory-eoa" | "external";

export interface FillFacts {
  /** The strategy that sent it (filler log), or what the chain shows (report). */
  by: "redeem" | "route" | "eoa" | "external";
  /** The fill tx enqueued a MoC redemption of the USDRIF it received (report) / was sent by the redeem strategy. */
  redeemed?: boolean;
  /** The fill tx enqueued a MoC mint (the report; the filler stamps its mint fills itself). */
  minted?: boolean;
  /** USD₮0 notional of the fill, 6 dec (the EOA's spot / inventory split). */
  usd6?: bigint;
  /** The spot strategy's ticket ceiling, 6 dec (SPOT_MAX_TICKET_USD; 0 = spot off). */
  spotMaxUsd6: bigint;
  /** The filler log only: the EOA fill came from the spot path (it knows; the chain does not). */
  spot?: boolean;
}

export function fillRoute(f: FillFacts): FillRoute {
  if (f.minted) return "mint";
  if (f.by === "redeem" || f.redeemed) return "redemption";
  if (f.by === "route") return "dex";
  if (f.by === "external") return "external";
  if (f.spot !== undefined) return f.spot ? "spot" : "inventory-eoa";
  return f.spotMaxUsd6 > 0n && f.usd6 !== undefined && f.usd6 <= f.spotMaxUsd6 ? "spot" : "inventory-eoa";
}
