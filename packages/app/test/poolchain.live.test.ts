/**
 * LIVE gate for the on-chain pool fallback (lib/poolchain): with both indexers made to
 * fail, each pool's book is read from Rootstock and its walk is checked against the
 * venue's QuoterV2 on the same pool, both directions, $10 / $100 / $1k.
 *
 *   LIVE_RSK=1 npx vitest run test/poolchain.live.test.ts
 */
import { createPublicClient, formatUnits, http, parseAbi, parseUnits } from "viem";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/oku", async (orig) => ({
  ...(await orig<object>()),
  fetchPoolMeta: async () => Promise.reject(new Error("oku down")),
  fetchPoolLiquidity: async () => Promise.reject(new Error("oku down")),
}));
vi.mock("../src/lib/sushi", async (orig) => ({ ...(await orig<object>()), fetchSushiPool: async () => Promise.reject(new Error("subgraph down")) }));

import { chainById } from "../src/config/chains";
import { marketById, pinnedToken } from "../src/config/markets";
import { refine, walk } from "../src/lib/ladder";
import { fetchVenue, resolveMarket } from "../src/lib/poolbook";

const QUOTERS: Record<string, `0x${string}`> = {
  "uniswap-v3": "0xb51727c996c68e60f598a923a5006853cd2feb31",
  "sushiswap-v3": "0xe43ca1dee3f0fc1e2df73a0745674545f11a59f5",
};
const abi = parseAbi(["function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256, uint160, uint32, uint256)"]);
/** USD per one token, rough: only to size the probes. */
const USD: Record<string, number> = { USDRIF: 1, "USD₮0": 1, WRBTC: 51_000, RIF: 0.033 };

describe.skipIf(!process.env.LIVE_RSK)("on-chain pool fallback vs QuoterV2 (live)", () => {
  for (const [id, poolIdx] of [
    ["rsk-30-usdrif-usd0", 0],
    ["rsk-30-wrbtc-usd0", 0],
    ["rsk-30-rif-wrbtc", 1],
  ] as const) {
    it(`${id} pool ${poolIdx}: the chain-read book walks within 5 bps of the quoter`, async () => {
      const market = marketById(id);
      const chain = chainById(30)!;
      const ref = market.pools[poolIdx]!;
      const resolved = await resolveMarket(market, chain);
      const v = await fetchVenue(ref, chain, resolved.base);
      expect(v.venue.error).toBeUndefined();
      expect(v.bids.length).toBeGreaterThan(0);
      expect(v.asks.length).toBeGreaterThan(0);
      const c = createPublicClient({ transport: http("https://public-node.rsk.co") });
      const B = pinnedToken(30, market.base)!;
      const Q = pinnedToken(30, market.quote)!;
      const quote = async (tin: typeof B, tout: typeof B, amt: number) => {
        const amountIn = parseUnits(amt.toFixed(Math.min(12, tin.decimals)), tin.decimals);
        const r = await c.simulateContract({ address: QUOTERS[ref.dex]!, abi, functionName: "quoteExactInputSingle", args: [{ tokenIn: tin.address, tokenOut: tout.address, amountIn, fee: ref.feeBps, sqrtPriceLimitX96: 0n }] });
        return Number(formatUnits(r.result[0], tout.decimals));
      };
      const rows: string[] = [];
      for (const usd of [10, 100, 1_000]) {
        const baseAmt = usd / USD[market.base]!;
        const quoteAmt = usd / USD[market.quote]!;
        const sell = walk(refine(v.bids, true), baseAmt, "sell", null).crossedOut;
        const buy = walk(refine(v.asks, false), quoteAmt, "buy", null).crossedOut;
        const dSell = (sell / (await quote(B, Q, baseAmt)) - 1) * 1e4;
        const dBuy = (buy / (await quote(Q, B, quoteAmt)) - 1) * 1e4;
        rows.push(`$${usd}: sell ${dSell.toFixed(2)} bps, buy ${dBuy.toFixed(2)} bps`);
        expect(Math.abs(dSell), `sell $${usd}`).toBeLessThan(5);
        expect(Math.abs(dBuy), `buy $${usd}`).toBeLessThan(5);
      }
      console.log(id, `block ${v.venue.block}`, rows.join(" | "));
    }, 90_000);
  }
});
