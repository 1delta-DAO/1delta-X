import { describe, expect, it, beforeEach } from "vitest";

import { chainById } from "../src/config/chains";
import { pinnedToken } from "../src/config/markets";
import { CHAIN_POOL_TTL_MS, fetchPoolOnChain, resetChainPoolCache, ticksInWord, windowLiquidity, WINDOW_TICKS, type PoolReader } from "../src/lib/poolchain";
import { getSqrtRatioAtTick } from "../src/lib/univ3";

const POOL = "0xd845702af381f0405661747a6a20bde0401a19d6" as const;
const USDRIF = pinnedToken(30, "USDRIF")!.address;
const USD0 = pinnedToken(30, "USD₮0")!.address;

/** A pool at tick 0, spacing 10, with ticks −20 (+5), 30 (−2) and one far below the window (+7). */
function reader(): PoolReader & { calls: number } {
  const ticks = new Map<number, bigint>([
    [-20, 5n],
    [30, -2n],
    [-5000, 7n],
  ]);
  const r = {
    calls: 0,
    multicall: (async ({ contracts }: { contracts: Array<{ functionName: string; args?: readonly unknown[] }> }) => {
      r.calls++;
      return contracts.map((c) => {
        switch (c.functionName) {
          case "token0": return USDRIF;
          case "token1": return USD0;
          case "fee": return 500;
          case "tickSpacing": return 10;
          case "slot0": return [getSqrtRatioAtTick(0) + 1n, 0, 0, 0, 0, 0, true];
          case "liquidity": return 12n; // 7 (from −5000) + 5 (from −20)
          case "getBlockNumber": return 9_478_000n;
          case "tickBitmap": {
            const w = Number(c.args![0]);
            let bits = 0n;
            for (const t of ticks.keys()) if (Math.floor(Math.floor(t / 10) / 256) === w) bits |= 1n << BigInt(((Math.floor(t / 10) % 256) + 256) % 256);
            return bits;
          }
          case "ticks": return [0n, ticks.get(Number(c.args![0])) ?? 0n, 0n, 0n, 0n, 0n, 0, true];
        }
        throw new Error(`unexpected ${c.functionName}`);
      });
    }) as unknown as PoolReader["multicall"],
  };
  return r;
}

describe("on-chain pool fallback (Oku down, 2026-12-08)", () => {
  beforeEach(() => resetChainPoolCache());

  it("ticksInWord decodes a bitmap word, negative words included", () => {
    expect(ticksInWord(0, 0b101n, 10)).toEqual([0, 20]);
    expect(ticksInWord(-1, 1n << 254n, 10)).toEqual([-20]);
  });

  it("the window's edge ticks carry the liquidity active below it in and back out", () => {
    const l = windowLiquidity({ block: 1, currentTick: 0, sqrtPriceX96: getSqrtRatioAtTick(0), liquidity: 12n, tickSpacing: 10, decimals0: 18, decimals1: 6, ticks: [{ index: -20, liquidityNet: 5n }, { index: 30, liquidityNet: -2n }] });
    expect(l.ticks.map((t) => [t.index, t.liquidityNet])).toEqual([
      [-WINDOW_TICKS, 7n],
      [-20, 5n],
      [30, -2n],
      [WINDOW_TICKS, -10n],
    ]);
    // The running sum at the current price is the pool's own active liquidity.
    expect(l.ticks.slice(0, 2).reduce((s, t) => s + t.liquidityNet, 0n)).toBe(12n);
  });

  it("reads identity once, then three batched calls per refresh; cached for the TTL and shared by concurrent callers", async () => {
    const r = reader();
    const chain = chainById(30)!;
    const [a, b] = await Promise.all([fetchPoolOnChain(chain, POOL, r, 0), fetchPoolOnChain(chain, POOL, r, 0)]);
    expect(a).toBe(b);
    expect(r.calls).toBe(4); // identity + slot0/liquidity/block + bitmap + ticks
    expect(a.meta).toMatchObject({ fee: 500, token0: { symbol: "USDRIF", decimals: 18 }, token1: { symbol: "USD₮0", decimals: 6 } });
    expect(a.liquidity.ticks.map((t) => t.index)).toEqual([-WINDOW_TICKS, -20, 30, WINDOW_TICKS]);
    expect(a.liquidity.block).toBe(9_478_000);
    await fetchPoolOnChain(chain, POOL, r, CHAIN_POOL_TTL_MS - 1);
    expect(r.calls).toBe(4); // still cached
    await fetchPoolOnChain(chain, POOL, r, CHAIN_POOL_TTL_MS);
    expect(r.calls).toBe(7); // a refresh: the identity is not read again
  });

  it("refuses a pool whose tokens are not pinned", async () => {
    const r = reader();
    const bad = { multicall: (async (a: never) => (await r.multicall(a)).map((x) => (x === USDRIF ? "0x0000000000000000000000000000000000000bad" : x))) as unknown as PoolReader["multicall"] };
    await expect(fetchPoolOnChain(chainById(30)!, POOL, bad, 0)).rejects.toThrow(/not a pinned token/);
  });
});
