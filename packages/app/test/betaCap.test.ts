import { describe, expect, it } from "vitest";

import { capUsdPer, orderUsd, type Order } from "@1delta-x/sdk";
import { zeroAddress } from "viem";

import { pinnedToken } from "../src/config/markets";
import { BETA_TOTAL_FILL_CAP_USD, betaCapFor, capCheck, capLimitsNote, openUsd } from "../src/lib/betaCap";
import { buildOrder } from "../src/lib/order";
import type { RestingOrder } from "../src/lib/types";

const ME = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const USDRIF = pinnedToken(30, "USDRIF")!;
const USDT0 = pinnedToken(30, "USD₮0")!;
/** Pays `amountIn` USDRIF (sell) or up to `amountIn` USD₮0 (buy); `floor` < 1 makes it decay. */
const signed = (maker: string, side: "sell" | "buy", amountIn: number, floor = 1): Order =>
  buildOrder({
    maker: maker as `0x${string}`, side, pay: side === "sell" ? USDRIF : USDT0, recv: side === "sell" ? USDT0 : USDRIF,
    amountIn, targetOut: amountIn, minOut: amountIn * floor, ttlSeconds: 3600, decaySeconds: floor < 1 ? 60 : 0, solver: zeroAddress, nonce: 1n, now: 1_792_000_000,
  }).order;
const order = (over: Partial<RestingOrder>, maker = ME): RestingOrder =>
  ({ id: "o", marketId: "m", side: "sell", type: "limit", size: 300, filled: 100, price: 1, createdAt: 0, expiresAt: 0, mine: true, signed: { order: signed(maker, "sell", 300) } as never, ...over }) as RestingOrder;

describe("pre-audit caps (UI): $1,000 per order and per wallet's open orders; $25k total (filler)", () => {
  it("are set on Rootstock only", () => {
    expect([betaCapFor(30), BETA_TOTAL_FILL_CAP_USD[30]]).toEqual([1000, 25000]);
    expect(betaCapFor(1)).toBeUndefined();
  });

  it("open orders count their unfilled rest (soft-cancelled too), other makers' do not", () => {
    const base = { account: ME, chainId: 30, prices: {}, chainOf: (m: string) => (m === "m" ? 30 : 1) };
    expect(openUsd({ ...base, orders: [order({}), order({}, OTHER), order({ cancelled: "soft" }), order({ marketId: "x" }), order({ filled: 300 })] })).toBeCloseTo(400, 6);
    // A TWAP counts whole, from the one slice it carries: 3 × $100, a third done.
    const twap = order({ filled: 100, slices: { done: 1, total: 3, everyMin: 5, signed: 1 }, signed: { order: signed(ME, "sell", 100) } as never });
    expect(openUsd({ ...base, orders: [twap] })).toBeCloseTo(200, 6);
  });

  it("values orders as the book does: stables at $1 whatever the price API says, a rising input at its ceiling", () => {
    const prices = { [USDRIF.address.toLowerCase()]: 0.99, [USDT0.address.toLowerCase()]: 1.01 };
    const ctx = { chainId: 30, prices };
    expect([capUsdPer(USDRIF.address, ctx), capUsdPer(USDT0.address, ctx)]).toEqual([1, 1]);
    // "Max" at the $1,000 cap is an order the book values at exactly the cap (it was 1,010).
    expect(orderUsd(signed(ME, "sell", 1000 / capUsdPer(USDRIF.address, ctx)!), ctx)).toBeCloseTo(1000, 6);
    const buy = signed(ME, "buy", 500, 0.9);
    expect(buy.legsIn[0]!.start).toBeLessThan(buy.legsIn[0]!.end);
    expect(openUsd({ account: ME, chainId: 30, prices, chainOf: () => 30, orders: [order({ side: "buy", size: 450, filled: 0, signed: { order: buy } as never })] })).toBeCloseTo(500, 6);
  });

  it("a ticket over $1,000 breaks the per-order cap; within it, the open orders' room decides", () => {
    expect(capCheck(1000, 1000, 0)).toMatchObject({ over: false, leftUsd: 1000 });
    expect(capCheck(1000, 2991, 0)).toMatchObject({ over: true, kind: "order" });
    expect(capCheck(1000, 600, 700)).toMatchObject({ over: true, kind: "wallet", leftUsd: 300 });
    expect(capCheck(1000, 300, 700)).toMatchObject({ over: false });
    expect(capCheck(1000, undefined, 5000).over).toBe(false);
  });

  it("the info note states all three limits", () => {
    const n = capLimitsNote(1000, 25000);
    expect(n).toMatch(/each order is capped at \$1,000/);
    expect(n).toMatch(/open orders together may not exceed \$1,000/);
    expect(n).toMatch(/\$25,000 has been filled in total/);
  });
});
