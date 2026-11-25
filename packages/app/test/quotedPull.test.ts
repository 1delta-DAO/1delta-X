import { describe, expect, it } from "vitest";
import { DELTA_VERIFY_OUTPUTS_BIT, exclusivityOverrideFor, overrideHasCarrier, unpackTiming } from "@1delta-x/sdk";
import { getAddress, zeroAddress } from "viem";

import { ROUTE_PULL_EXCLUSIVITY, parseDeployments, routePullExclusivity, signedDelivery } from "../src/config/deployments";
import { marketById, pinnedToken } from "../src/config/markets";
import { buildOrder } from "../src/lib/order";

/**
 * Task 32 part 3 item 3: a DIRECT market's `auto` quote may come back PULL priced on the
 * ROUTE (an API source beat the direct pool route on a large ticket). Such an order names
 * the quoting solver with a soft window, so no other filler takes it at the route's price
 * inside it; an INVENTORY pull quote stays plain pull (the EOA fills it).
 */
const SETTLEMENT = "0x00000000000000000000000000000000005e771e";
const PERMIT3 = "0x000000000000000000000000000000000000aaaa";
const LENS = "0x000000000000000000000000000000000000beef";
const AGG = "0x000000000000000000000000000000000000a660";
const NATIVE_BALANCE = "0x000000000000000000000000000000000000ba1a";
const DIRECT_MARKET = "rsk-30-rif-usd0";
const PULL_MARKET = "rsk-30-usdrif-usd0";
const NOW = 1_700_000_000;

const dep = (extra: Record<string, unknown> = {}) =>
  parseDeployments(JSON.stringify({ 30: { settlement: SETTLEMENT, permit3: PERMIT3, lens: LENS, solver: AGG, marketSolvers: { [PULL_MARKET]: "pull" }, ...extra } }))[30] ?? null;

const m = marketById(DIRECT_MARKET);
const base = pinnedToken(m.chainId, m.base)!;
const quote = pinnedToken(m.chainId, m.quote)!;
const common = { maker: "0x00000000000000000000000000000000000000aa" as const, amountIn: 1_000, targetOut: 50, minOut: 49.8, ttlSeconds: 300, decaySeconds: 60, nonce: 7n, now: NOW };
const legsFor = (side: "sell" | "buy") => (side === "sell" ? { pay: base, recv: quote } : { pay: quote, recv: base });

describe("signedDelivery: who a quoted pull order names", () => {
  it("a ROUTE pull quote: pull (no solver, no delta-verify) + the quoting solver's window; the code default when the deployment configures none", () => {
    expect(ROUTE_PULL_EXCLUSIVITY).toEqual({ seconds: 60, overrideBps: 5 });
    const d = dep();
    expect(d!.pullExclusivity.seconds).toBe(0); // the live beta: no window configured
    expect(signedDelivery(d, DIRECT_MARKET, { pull: true, quoteStrategy: "route" })).toEqual({
      solver: zeroAddress,
      exclusivity: { filler: getAddress(AGG), seconds: 60, overrideBps: 5 },
    });
  });

  it("an INVENTORY pull quote stays plain pull: no solver, no window (the EOA would be an outsider)", () => {
    expect(signedDelivery(dep(), DIRECT_MARKET, { pull: true, quoteStrategy: "inventory" })).toEqual({ solver: zeroAddress, exclusivity: undefined });
    expect(signedDelivery(dep(), DIRECT_MARKET, { pull: true })).toEqual({ solver: zeroAddress, exclusivity: undefined });
  });

  it("a configured window wins over the code default (market first, then deployment-wide)", () => {
    expect(routePullExclusivity(dep({ pullExclusivity: { seconds: 90, overrideBps: 20 } }), DIRECT_MARKET)).toEqual({ filler: getAddress(AGG), seconds: 90, overrideBps: 20 });
    expect(routePullExclusivity(dep({ pullExclusivity: { seconds: 90 }, marketExclusivity: { [DIRECT_MARKET]: { seconds: 30 } } }), DIRECT_MARKET)).toEqual({ filler: getAddress(AGG), seconds: 30, overrideBps: 5 });
    // A per-market solver is the one named.
    const OTHER = "0x000000000000000000000000000000000000b0b0";
    expect(routePullExclusivity(dep({ marketSolvers: { [DIRECT_MARKET]: OTHER } }), DIRECT_MARKET)!.filler).toBe(getAddress(OTHER));
    expect(routePullExclusivity(null, DIRECT_MARKET)).toBeUndefined();
    expect(routePullExclusivity(dep({ solver: zeroAddress, marketSolvers: {} }), DIRECT_MARKET)).toBeUndefined();
  });

  it("unchanged: a direct market's own delivery, a pull market's, and the native-out shapes", () => {
    const d = dep({ nativeBalance: NATIVE_BALANCE });
    expect(signedDelivery(d, DIRECT_MARKET, {})).toEqual({ solver: getAddress(AGG), exclusivity: undefined });
    expect(signedDelivery(d, PULL_MARKET, {})).toEqual({ solver: zeroAddress, exclusivity: undefined });
    expect(signedDelivery(dep({ pullExclusivity: { seconds: 60 } }), PULL_MARKET, {})).toEqual({ solver: zeroAddress, exclusivity: { filler: getAddress(AGG), seconds: 60, overrideBps: 5 } });
    expect(signedDelivery(d, DIRECT_MARKET, { nativeOut: { nativeBalance: getAddress(NATIVE_BALANCE) } })).toEqual({ solver: getAddress(AGG), exclusivity: undefined });
    expect(signedDelivery(d, DIRECT_MARKET, { nativeOut: { module: getAddress(NATIVE_BALANCE) } })).toEqual({ solver: zeroAddress, exclusivity: undefined });
  });
});

describe("the signed ROUTE pull order", () => {
  const build = (side: "sell" | "buy", quoteStrategy: string) => {
    const { solver, exclusivity } = signedDelivery(dep(), DIRECT_MARKET, { pull: true, quoteStrategy });
    return buildOrder({ ...common, ...legsFor(side), side, solver, exclusivity }).order;
  };

  it("SELL and BUY: pull (no delta-verify bit), names the solver until now + 60, 5 bps on a valid carrier leg", () => {
    for (const side of ["sell", "buy"] as const) {
      const o = build(side, "route");
      expect((o.timing >> DELTA_VERIFY_OUTPUTS_BIT) & 1n).toBe(0n);
      expect(o.exclusiveFiller).toBe(getAddress(AGG));
      expect(o.exclusivityOverrideBps).toBe(5n);
      expect(unpackTiming(o.timing).exclusivityEndTime).toBe(NOW + 60);
      // Without a carrier the core would make the window HARD.
      expect(overrideHasCarrier(o)).toBe(true);
      expect(o.expiry).toBe(BigInt(NOW + 300));
    }
  });

  it("the window is soft: the solver pays nothing, an outsider pays 5 bps inside it and nothing after", () => {
    const o = build("sell", "route");
    const OUTSIDER = "0x00000000000000000000000000000000000000cc" as const;
    expect(exclusivityOverrideFor(o, getAddress(AGG), BigInt(NOW + 1))).toBe(0n);
    expect(exclusivityOverrideFor(o, OUTSIDER, BigInt(NOW + 59))).toBe(5n);
    expect(exclusivityOverrideFor(o, OUTSIDER, BigInt(NOW + 60))).toBe(0n);
  });

  it("an inventory pull quote signs the order exactly as before: open from the start", () => {
    for (const side of ["sell", "buy"] as const) {
      const o = build(side, "inventory");
      expect(o.exclusiveFiller).toBe(zeroAddress);
      expect(o.exclusivityOverrideBps).toBe(0n);
      expect(unpackTiming(o.timing).exclusivityEndTime).toBe(0);
    }
  });
});
