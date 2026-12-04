/**
 * LIVE gate for the Money on Chain markets (2026-12-04): every pool of DOC/USD₮0,
 * MOC/WRBTC and MOC/DOC resolves against its pins and loads a two-sided book, and the
 * derived MOC/USD₮0 book (via WRBTC) agrees with QuoterV2 on the same path.
 *
 *   LIVE_RSK=1 VITE_OKU_BASE=https://cush.lat.gfx.town npx vitest run test/mocMarkets.live.test.ts
 */
import { createPublicClient, encodePacked, formatUnits, http, parseAbi, parseUnits } from "viem";
import { describe, expect, it } from "vitest";

import { chainById } from "../src/config/chains";
import { marketById, marketFor, pinnedToken, type Market } from "../src/config/markets";
import { refine, walk } from "../src/lib/ladder";
import { fetchVenue, resolveMarket, venueTokens } from "../src/lib/poolbook";
import { composeBook } from "../src/lib/synthetic";

const QUOTER = "0xb51727c996c68e60f598a923a5006853cd2feb31";
const RPC = process.env.RSK_RPC ?? "https://rpc-gateway.1delta.io/30";
const quoterAbi = parseAbi(["function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] a, uint32[] b, uint256 gas)"]);

async function load(market: Market) {
  const chain = chainById(30)!;
  const resolved = await resolveMarket(market, chain);
  return Promise.all(market.pools.map((p) => fetchVenue(p, chain, venueTokens(market, resolved, p.address).base, undefined, venueTokens(market, resolved, p.address))));
}

describe.skipIf(!process.env.LIVE_RSK)("Money on Chain markets (live)", () => {
  for (const id of ["rsk-30-doc-usd0", "rsk-30-moc-wrbtc", "rsk-30-moc-doc"]) {
    it(`${id}: every pool resolves and books both sides`, async () => {
      for (const r of await load(marketById(id))) {
        expect(r.venue.error, r.venue.pool).toBeUndefined();
        expect(r.bids.length, r.venue.pool).toBeGreaterThan(0);
        expect(r.asks.length, r.venue.pool).toBeGreaterThan(0);
      }
    }, 60_000);
  }

  it("derived MOC/USD₮0 (via WRBTC) within 5 bps of QuoterV2 at $10 / $100 / $1k", async () => {
    const full = marketFor(30, "MOC", "USD₮0")!;
    expect(full.id).toBe("rsk-30-moc-usd₮0");
    const via = full.via!.map((h) => ({ ...h, pools: h.pools.filter((p) => p.dex === "uniswap-v3") }));
    const market: Market = { ...full, via, pools: via.flatMap((h) => h.pools) };
    const results = await load(market);
    for (const r of results) expect(r.venue.error, r.venue.pool).toBeUndefined();
    const hops = via.map((h) => {
      const mine = results.filter((r) => h.pools.some((p) => p.address === r.venue.pool));
      return { base: h.base, quote: h.quote, bids: mine.flatMap((r) => r.bids), asks: mine.flatMap((r) => r.asks) };
    });
    const book = composeBook(hops, "MOC", "USD₮0");

    const c = createPublicClient({ transport: http(RPC) });
    const M = pinnedToken(30, "MOC")!;
    const W = pinnedToken(30, "WRBTC")!;
    const U = pinnedToken(30, "USD₮0")!;
    const quoteOut = async (path: `0x${string}`, amountIn: bigint) =>
      (await c.simulateContract({ address: QUOTER, abi: quoterAbi, functionName: "quoteExactInput", args: [path, amountIn] })).result[0];
    const sellPath = encodePacked(["address", "uint24", "address", "uint24", "address"], [M.address, 3000, W.address, 3000, U.address]);
    const buyPath = encodePacked(["address", "uint24", "address", "uint24", "address"], [U.address, 3000, W.address, 3000, M.address]);
    const mid = book.bids[0]!.price; // USD₮0 per MOC at the top of the book

    const rows: string[] = [];
    for (const usd of [10, 100, 1_000]) {
      const moc = usd / mid;
      const composedSell = walk(refine(book.bids, true), moc, "sell", null).crossedOut;
      const onchainSell = Number(formatUnits(await quoteOut(sellPath, parseUnits(moc.toFixed(18), 18)), U.decimals));
      const composedBuy = walk(refine(book.asks, false), usd, "buy", null).crossedOut;
      const onchainBuy = Number(formatUnits(await quoteOut(buyPath, parseUnits(String(usd), U.decimals)), M.decimals));
      const dSell = (composedSell / onchainSell - 1) * 1e4;
      const dBuy = (composedBuy / onchainBuy - 1) * 1e4;
      rows.push(`$${usd}: sell ${dSell.toFixed(2)} bps, buy ${dBuy.toFixed(2)} bps`);
      expect(Math.abs(dSell), `sell $${usd}`).toBeLessThan(5);
      expect(Math.abs(dBuy), `buy $${usd}`).toBeLessThan(5);
    }
    console.log(rows.join("\n"));
  }, 60_000);
});
