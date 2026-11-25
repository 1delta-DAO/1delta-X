import { runDurableObjectAlarm } from "cloudflare:test";
import { OrderStatus } from "@1delta-x/orderbook/pure";
import { encodeProportional, OrderSide, type Order } from "@1delta-x/sdk";
import { zeroAddress, type Address } from "viem";
import { beforeEach, describe, expect, it } from "vitest";

import { BETA_CAP_USD_DEFAULT, checkBetaCap, needsPrices, orderUsd, PRICE_STALE_MS, PRICE_TTL_MS, PriceCache, restShare, type CapContext } from "../src/betaCap";
import { loadConfig, type Env } from "../src/config";
import { alice, bob, call, cancelBody, fillLog, freshBook, orderFor, resetWorld, signed, testEnv, USDRIF, USDT0, world } from "./helpers";

beforeEach(() => resetWorld());

const E18 = 10n ** 18n;
const WRBTC = "0x542fda317318ebf1d3deaf76e0b632741a7e677d" as Address;
const RIF = "0x2acc95758f8b5f583470ba265eb685a8f45fc9d5" as Address;
const NB = "0x00000000000000000000000000000000000a7b01" as Address;
const ctx = (prices: Record<string, number> = {}): CapContext => ({ chainId: 30, prices, nativeBalance: NB });
/** A USDRIF → USD₮0 SELL worth `usd` dollars. */
const usdrif = (usd: bigint, over: Partial<Order> = {}) => ({
  legsIn: [{ token: USDRIF, start: usd * E18, end: 0n }],
  legsOut: [{ token: USDT0, start: usd * 990_000n, end: 0n, recipient: zeroAddress }],
  ...over,
});

describe("valuing an order (pure)", () => {
  it("stables at $1 without a lookup; other tokens need the price table; unknown tokens are unpriced", () => {
    const o = orderFor(alice.address, usdrif(600n));
    expect(orderUsd(o, ctx())).toBeCloseTo(600, 6);
    expect(needsPrices(o, ctx())).toBe(false);
    const btc = orderFor(alice.address, { legsIn: [{ token: WRBTC, start: E18 / 100n, end: 0n }], legsOut: [{ token: RIF, start: 10_000n * E18, end: 0n, recipient: zeroAddress }] });
    expect(needsPrices(btc, ctx())).toBe(true);
    expect(orderUsd(btc, ctx())).toBeUndefined(); // neither leg priced without the table
    expect(orderUsd(btc, ctx({ [WRBTC]: 90_000 }))).toBeCloseTo(900, 6); // the input wins
    expect(orderUsd(btc, ctx({ [RIF]: 0.05 }))).toBeCloseTo(500, 6); // unpriced input: the output
    const junk = orderFor(alice.address, { legsIn: [{ token: "0x000000000000000000000000000000000000dead", start: E18, end: 0n }], legsOut: [{ token: "0x000000000000000000000000000000000000beef", start: E18, end: 0n, recipient: zeroAddress }] });
    expect(orderUsd(junk, ctx({ [WRBTC]: 90_000 }))).toBeUndefined();
  });

  it("a rising (BUY) input counts at its ceiling; a NativeBalance output is priced as WRBTC; a proportional input falls back to the output", () => {
    const buy = orderFor(alice.address, {
      side: OrderSide.BUY,
      legsIn: [{ token: USDT0, start: 990_000_000n, end: 1_000_000_000n }],
      legsOut: [{ token: WRBTC, start: E18 / 100n, end: 0n, recipient: zeroAddress }],
    });
    expect(orderUsd(buy, ctx())).toBeCloseTo(1_000, 6);
    const native = orderFor(alice.address, { legsIn: [{ token: RIF, start: 1n, end: 0n }], legsOut: [{ token: NB, start: E18 / 100n, end: 0n, recipient: zeroAddress }] });
    expect(orderUsd(native, ctx({ [WRBTC]: 90_000 }))).toBeCloseTo(900, 6);
    const prop = orderFor(alice.address, { legsIn: [{ token: USDRIF, start: encodeProportional(10_000n), end: 0n }], legsOut: [{ token: USDT0, start: 500_000_000n, end: 0n, recipient: zeroAddress }] });
    expect(orderUsd(prop, ctx())).toBeCloseTo(500, 6);
  });

  it("restShare: the unfilled share of the fill denominator (SELL input, BUY output, fillTotal)", () => {
    const sell = orderFor(alice.address, usdrif(600n));
    expect(restShare(sell, null)).toBe(1);
    expect(restShare(sell, 150n * E18)).toBeCloseTo(0.75, 9);
    expect(restShare(sell, 600n * E18)).toBe(0);
    const buy = orderFor(alice.address, { side: OrderSide.BUY, legsOut: [{ token: USDT0, start: 1_000n, end: 0n, recipient: zeroAddress }] });
    expect(restShare(buy, 250n)).toBeCloseTo(0.75, 9);
    expect(restShare(orderFor(alice.address, { fillTotal: 10n }), 9n)).toBeCloseTo(0.1, 9);
  });

  it("checkBetaCap: per order, then per wallet's open rest, with the app's 0.5 % slack; 0 = off; unpriceable = admitted", () => {
    const at = (usd: bigint) => orderFor(alice.address, usdrif(usd));
    expect(checkBetaCap(1_000, at(1_000n), [], ctx()).ok).toBe(true);
    expect(checkBetaCap(1_000, at(1_004n), [], ctx()).ok).toBe(true);
    const over = checkBetaCap(1_000, at(1_006n), [], ctx());
    expect(over.ok === false && over.reason).toMatch(/per-order limit/);
    const open = [{ order: at(600n), filled: null }];
    const wallet = checkBetaCap(1_000, at(500n), open, ctx());
    expect(wallet.ok === false && wallet.reason).toMatch(/~\$600.*per-wallet limit/);
    expect(checkBetaCap(1_000, at(400n), open, ctx()).ok).toBe(true);
    expect(checkBetaCap(1_000, at(500n), [{ order: at(600n), filled: 200n * E18 }], ctx()).ok).toBe(true); // 400 left open
    expect(checkBetaCap(0, at(50_000n), open, ctx()).ok).toBe(true);
    const btc = orderFor(alice.address, { legsIn: [{ token: WRBTC, start: E18, end: 0n }], legsOut: [{ token: RIF, start: E18, end: 0n, recipient: zeroAddress }] });
    expect(checkBetaCap(1_000, btc, open, ctx()).ok).toBe(true); // no table: cannot be priced
    expect(checkBetaCap(1_000, btc, open, ctx({ [WRBTC]: 90_000 })).ok).toBe(false);
  });
});

describe("PriceCache", () => {
  it("fresh for PRICE_TTL_MS; a failing refresh keeps the stale table up to PRICE_STALE_MS, tried at most once a minute", async () => {
    let calls = 0;
    let fail = false;
    const cache = new PriceCache(async () => {
      calls++;
      if (fail) throw new Error("down");
      return { [WRBTC]: 90_000 + calls };
    });
    const T = 1_000_000;
    expect(await cache.get(T)).toEqual({ [WRBTC]: 90_001 });
    expect(await cache.get(T + PRICE_TTL_MS - 1)).toEqual({ [WRBTC]: 90_001 });
    expect(calls).toBe(1);
    fail = true;
    expect(await cache.get(T + PRICE_TTL_MS)).toEqual({ [WRBTC]: 90_001 }); // stale, kept
    expect(await cache.get(T + PRICE_TTL_MS + 1_000)).toEqual({ [WRBTC]: 90_001 });
    expect(calls).toBe(2); // not retried within the minute
    expect(await cache.get(T + PRICE_STALE_MS)).toEqual({}); // too old: stables only
  });
});

describe("config", () => {
  it("BETA_CAP_USD: code default $1,000 on Rootstock (no wrangler var), 0 elsewhere; settable; 0 = off", () => {
    expect(BETA_CAP_USD_DEFAULT[30]).toBe(1_000);
    expect(loadConfig(testEnv).betaCapUsd).toBe(1_000);
    expect(loadConfig({ ...testEnv, CHAIN_ID: "31" } as Env).betaCapUsd).toBe(0);
    expect(loadConfig({ ...testEnv, BETA_CAP_USD: "250" } as Env).betaCapUsd).toBe(250);
    expect(loadConfig({ ...testEnv, BETA_CAP_USD: "0" } as Env).betaCapUsd).toBe(0);
    expect(() => loadConfig({ ...testEnv, BETA_CAP_USD: "lots" } as Env)).toThrow(/BETA_CAP_USD/);
  });
});

describe("POST /orders enforces the caps (the app's rule, for orders posted straight to the book)", () => {
  const post = async (book: DurableObjectStub, account: typeof alice, usd: bigint, over: Partial<Order> = {}) => {
    const o = await signed(account, usdrif(usd, over));
    return { ...o, res: await call(book, "POST", "/orders", o.body) };
  };

  it("per order: above $1,000 is refused (422), at it passes", async () => {
    const book = freshBook();
    const big = await post(book, alice, 1_100n);
    expect(big.res.status).toBe(422);
    expect(String(big.res.body.error)).toMatch(/pre-audit beta cap.*per-order limit/);
    expect((await post(book, alice, 1_000n)).res.status).toBe(202);
  });

  it("per wallet: the open orders' rest plus the new one; other makers are separate", async () => {
    const book = freshBook();
    expect((await post(book, alice, 600n)).res.status).toBe(202);
    const refused = await post(book, alice, 500n);
    expect(refused.res.status).toBe(422);
    expect(String(refused.res.body.error)).toMatch(/per-wallet limit/);
    expect((await post(book, alice, 400n)).res.status).toBe(202);
    expect((await post(book, alice, 1n)).res.status).toBe(422); // exactly full ($1,000 open)
    expect((await post(book, bob, 900n)).res.status).toBe(202);
  });

  it("fills free the room: a partial fill counts only the rest, a full fill nothing", async () => {
    const book = freshBook();
    const a = await post(book, alice, 600n);
    const b = await post(book, alice, 400n);
    expect([a.res.status, b.res.status]).toEqual([202, 202]);
    expect((await post(book, alice, 300n)).res.status).toBe(422);
    world.head = 50n;
    world.logs = [fillLog(a.hash, alice.address, 10n, 1)];
    world.filled.set(`${a.hash}@10`, 300n * E18); // half of the 600 filled
    world.lens.set(a.hash, { ok: true, status: OrderStatus.Fillable, fillableAmount: 300n * E18, isSignatureValid: true, validatorsPass: true });
    expect(await runDurableObjectAlarm(book)).toBe(true);
    expect((await call(book, "GET", `/orders/${a.hash}/status`)).body).toMatchObject({ live: true, filledAmount: (300n * E18).toString() });
    expect((await post(book, alice, 300n)).res.status).toBe(202); // 300 + 400 + 300
    // The 400 fills in full: it leaves the book and the wallet's room with it.
    world.head = 60n;
    world.logs = [fillLog(b.hash, alice.address, 55n, 1)]; // past the first pass's cursor
    world.filled.set(`${b.hash}@55`, 400n * E18);
    expect(await runDurableObjectAlarm(book)).toBe(true);
    expect((await call(book, "GET", `/orders/${b.hash}/status`)).body).toMatchObject({ live: false, reason: "filled" });
    expect((await post(book, alice, 450n)).res.status).toBe(422); // 300 + 300 + 450
    world.offset = 1_000; // the maker bucket refills (the test book bills 3 orders per maker at most)
    expect((await post(book, alice, 400n)).res.status).toBe(202); // 300 + 300 + 400
  });

  it("a soft-cancelled order still counts until it expires (it stays fillable on-chain); expiry frees the room", async () => {
    const book = freshBook();
    const a = await post(book, alice, 900n, { expiry: BigInt(Math.floor(Date.now() / 1000) + 600) });
    expect(a.res.status).toBe(202);
    expect((await call(book, "POST", "/cancels", await cancelBody(alice, alice.address, [a.hash]))).status).toBe(202);
    expect((await call(book, "GET", `/orders/${a.hash}/status`)).body).toMatchObject({ live: false, reason: "soft-cancelled" });
    expect((await post(book, alice, 500n)).res.status).toBe(422);
    world.offset = 601; // the cancelled order's expiry has passed
    expect((await post(book, alice, 500n)).res.status).toBe(202);
  });

  it("an order the book cannot price (no stable leg, no price table) is admitted: fail open", async () => {
    const book = freshBook();
    const o = await signed(alice, { legsIn: [{ token: WRBTC, start: 10n * E18, end: 0n }], legsOut: [{ token: RIF, start: 10n * E18, end: 0n, recipient: zeroAddress }] });
    expect((await call(book, "POST", "/orders", o.body)).status).toBe(202);
  });
});
