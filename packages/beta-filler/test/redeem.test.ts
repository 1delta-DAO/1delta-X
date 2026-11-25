/**
 * The REDEEM strategy (task 32 Part 1, ./src/redeem.ts): USDRIF → USD₮0 maker orders filled
 * by `UsdrifInventorySolver.executeFillAndRedeem` (payout + MoC `redeemTP` in one tx), first
 * in the dispatch order, priced no worse for the maker than the best other route, the gap
 * paid from REDEMPTION_SUBSIDY_USD; every fallback says why it is not redemption-backed.
 */
import { OrderSide, packOrder, type Order } from "@1delta-x/sdk";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, keccak256, parseTransaction, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { USDRIF_SOLVER_ABI, walletMix } from "../src/chain";
import { loadConfig, ROOTSTOCK } from "../src/config";
import { Engine } from "../src/engine";
import { fillRoute } from "../src/fillRoute";
import { GasRatios } from "../src/gasRatio";
import { Guard, type PendingTx, type Resolution } from "../src/guard";
import { rifBand } from "../src/policy";
import { netQuote, QuoteBook, Quoter, redeemQuoteOut, type PricedCandidate } from "../src/quote";
import { LOW_RBTC_OPS, NOT_REDEMPTION_BACKED, RedeemFiller, type RedeemState } from "../src/redeem";
import { MemoryStateStore } from "../src/state";

const KEY = ("0x" + "11".repeat(32)) as Hex;
const ACCOUNT = privateKeyToAccount(KEY);
const MAKER = getAddress("0x00000000000000000000000000000000000000bb");
const SOLVER = getAddress("0x000000000000000000000000000000000000d1ed");
const USD0 = getAddress(ROOTSTOCK.usdt0);
const USDRIF = getAddress(ROOTSTOCK.usdrif);
const RIF = getAddress(ROOTSTOCK.rif);
const GAS_PRICE = 26_065_600n;
const E18 = 10n ** 18n;
/** MoC's execution price at the live-fork pin (block 9,443,000): USDRIF per RIF, 1e18. */
const PACTP = 48_454_638_665_510_000n;
/** (121,491 + 255,000) × 23.696 Mwei — the exec fee at that pin. */
const EXEC_FEE = 376_491n * 23_696_000n;
const ENV = {
  PRIVATE_KEY: KEY,
  SETTLEMENT: "0x0000000000000000000000000000000000000001",
  PERMIT3: "0x0000000000000000000000000000000000000002",
  LENS: "0x0000000000000000000000000000000000000003",
  ORDERBOOK_URL: "http://unused.invalid",
  DRY_RUN: "0",
  BUY_USDRIF: "0",
  REDEEM_SOLVER: SOLVER,
};
const cfg = loadConfig(ENV);

/** RBTC at $100k: wei → USD₮0 units. */
const rbtcToUsd6 = async (wei: bigint) => (wei * 100_000n * 1_000_000n) / E18;

function order(inAmt: bigint, outAmt: bigint, over: Partial<Order> = {}): Order {
  return {
    maker: MAKER, side: OrderSide.SELL, nonce: 1n, expiry: 2_000_000_000n,
    legsIn: [{ token: USDRIF, start: inAmt, end: 0n }],
    legsOut: [{ token: USD0, start: outAmt, end: 0n, recipient: zeroAddress }],
    timing: 0n, exclusiveFiller: zeroAddress, minFillAnchor: 0n, exclusivityOverrideBps: 0n, curve: [],
    gasBumpBps: 0n, gasPriceRef: 0n, priorityScale: 0n, items: [], validators: [], invariants: [],
    fillModule: zeroAddress, fillTotal: 0n, pricingModule: zeroAddress, ...over,
  } as Order;
}
const entry = (o: Order, h = "5a") => ({
  orderHash: ("0x" + h.repeat(32)) as Hex,
  announce: { order: o, sig: "0x1234" as Hex },
  state: { ok: true, status: "Fillable", fillableAmount: o.legsIn[0]!.start, validatorsPass: true },
});

interface World {
  /** The solver's balances, by token (lower-case). */
  solverBal: Record<string, bigint>;
  solverRbtc: bigint;
  maxFill: bigint;
  window: { start: bigint; used: bigint; limit: bigint };
  paused: boolean;
  firstOperId: bigint;
  owner: Address;
  preview: { received: bigint; paid: bigint };
  sent: Array<{ to: Address; data: Hex }>;
}

/** A fake chain answering the solver, MoC and lens reads the strategy makes. */
function fakeChain(over: Partial<World> = {}) {
  const w: World = {
    solverBal: { [USD0.toLowerCase()]: 2_000_000_000n },
    solverRbtc: 10n ** 15n,
    maxFill: 1_000_000_000n,
    window: { start: 0n, used: 0n, limit: 2_000_000_000n },
    paused: false,
    firstOperId: 2678n,
    owner: getAddress("0x00001d4754680958E7f8fe42D60842Ebde4Cb30D"),
    preview: { received: 100n * E18, paid: 99_600_000n },
    sent: [],
    ...over,
  };
  const pub: Record<string, unknown> = {
    getGasPrice: async () => GAS_PRICE,
    getBalance: async ({ address }: { address: Address }) => (address.toLowerCase() === SOLVER.toLowerCase() ? w.solverRbtc : 10n ** 16n),
    getTransactionCount: async () => w.sent.length,
    estimateGas: async () => 450_000n,
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      const t = parseTransaction(serializedTransaction);
      w.sent.push({ to: t.to!, data: t.data! });
      return keccak256(serializedTransaction);
    },
    readContract: async ({ functionName, address, args }: { functionName: string; address: string; args?: unknown[] }) => {
      switch (functionName) {
        case "previewFill":
          return [0n, [w.preview.received], [w.preview.paid]];
        case "previewBump":
          return 0n;
        case "balanceOf": {
          const who = String(args?.[0]).toLowerCase();
          return who === SOLVER.toLowerCase() ? (w.solverBal[address.toLowerCase()] ?? 0n) : 0n;
        }
        case "getPACtp":
          return PACTP;
        case "paused":
          return w.paused;
        case "liquidated":
          return false;
        case "getTotalACavailable":
          return 300_000_000n * E18;
        case "maxOutflowPerFill":
          return w.maxFill;
        case "outflowBudget":
          return [w.window.start, w.window.used, w.window.limit];
        case "getExecFee":
          return EXEC_FEE;
        case "firstOperId":
          return w.firstOperId;
        case "owner":
          return w.owner;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
    call: async () => ({ data: encodeFunctionResult({ abi: USDRIF_SOLVER_ABI, functionName: "executeFillAndRedeem", result: [[w.preview.paid], 2678n] }) }),
  };
  return { w, chain: { pub, account: ACCOUNT, me: ACCOUNT.address, chainId: 30 } as never };
}

function strategy(chain: never, state: RedeemState = {}, alt: bigint | undefined = 99_750_000n, c = cfg) {
  const guard = new Guard(c.gas);
  const logs: string[] = [];
  const rd = new RedeemFiller(c, chain, guard, new GasRatios(c.gas.defaultReceiptRatioPpm), (m) => logs.push(m), state, () => {}, { altGross: async () => alt, rbtcToUsd6 });
  return { rd, guard, logs };
}

describe("redeem config: REDEEM_SOLVER is the switch, every knob has a code default", () => {
  it("unset = off (nothing changes live); set = the defaults", () => {
    const { REDEEM_SOLVER: _, ...rest } = ENV;
    expect(loadConfig(rest).redeem).toBeUndefined();
    expect(loadConfig({ ...ENV, REDEEM_SOLVER: "" }).redeem).toBeUndefined();
    expect(loadConfig({ ...ENV, REDEEM_ENABLED: "0" }).redeem).toBeUndefined();
    expect(cfg.redeem).toEqual({ solver: SOLVER, subsidyUsd6: 250_000_000n, minFillUsd6: 5_000_000n, gasEstimate: 470_000n, slippageBps: 50n });
    expect(loadConfig({ ...ENV, REDEMPTION_SUBSIDY_USD: "10.5", REDEEM_MIN_FILL_USD: "20" }).redeem).toMatchObject({ subsidyUsd6: 10_500_000n, minFillUsd6: 20_000_000n });
    expect(() => loadConfig({ ...ENV, REDEEM_SOLVER: "0xnope" })).toThrow(/REDEEM_SOLVER/);
  });
});

describe("redeem classification (zero RPC)", () => {
  const { rd } = strategy(fakeChain().chain);
  it("takes the plain USDRIF → USD₮0 pull order, and a DIRECT one only when it names the solver", () => {
    expect(rd.accepts(entry(order(100n * E18, 99_600_000n)) as never)).toBe(true);
    expect(rd.classify(entry(order(100n * E18, 99_600_000n, { legsIn: [{ token: RIF, start: E18, end: 0n }] })) as never)).toMatchObject({ ok: false, pair: false });
    const direct = (f: Address) => order(100n * E18, 99_600_000n, { timing: 1n << 104n, exclusiveFiller: f });
    expect(rd.classify(entry(direct(SOLVER)) as never).ok).toBe(true);
    expect(rd.classify(entry(direct(getAddress("0x5987A4AFE1b680DAC657506B69C56b06FFe86cD1"))) as never)).toMatchObject({ ok: false, pair: true });
    // A gasless (permit-only) maker: the solver's `fill` cannot run the permit.
    expect(rd.classify({ ...entry(order(100n * E18, 99_600_000n)), fillPermit: {} } as never)).toMatchObject({ ok: false, reason: expect.stringMatching(/permit/) });
  });
});

describe("redeem fill: executeFillAndRedeem, qACmin at getPACtp, maxSpent = the quoted payout", () => {
  it("sends one tx to the solver with the previewed payout as maxSpent and qACmin = RIF at pACtp − fee − slippage", async () => {
    const { w, chain } = fakeChain();
    const { rd } = strategy(chain);
    const o = order(100n * E18, 99_600_000n);
    const out = await rd.consider(entry(o) as never);
    expect(out).toMatchObject({ status: "pending", strategy: "redeem", paid: 99_600_000n, received: 100n * E18, final: true });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.to.toLowerCase()).toBe(SOLVER.toLowerCase());
    const d = decodeFunctionData({ abi: USDRIF_SOLVER_ABI, data: w.sent[0]!.data });
    expect(d.functionName).toBe("executeFillAndRedeem");
    const [packed, sig, fillIn, maxSpent, qACmin] = d.args as readonly [unknown, Hex, bigint, bigint, bigint];
    expect(packed).toEqual(packOrder(o));
    expect(sig).toBe("0x1234");
    expect(fillIn).toBe(100n * E18);
    expect(maxSpent).toBe(99_600_000n);
    const rif = (100n * E18 * E18) / PACTP; // ≈ 2063.7 RIF at the live-fork pin
    expect(qACmin).toBe((rif * (10_000n - 20n - 50n)) / 10_000n);
    // Reserved subsidy = payout + gas + exec fee − the redemption's value (USDRIF at $1 − 0.2 %).
    const cost = await rbtcToUsd6(GAS_PRICE * ((450_000n * 880_000n) / 1_000_000n) + EXEC_FEE);
    expect(rd.state.reserved?.[1]).toBe(RedeemFiller.subsidyOf(99_600_000n, 100n * E18, cost).toString());
    expect(BigInt(rd.state.reserved![1])).toBeGreaterThan(0n);
  });

  it("dry run: simulated, nothing sent", async () => {
    const { w, chain } = fakeChain();
    const { rd } = strategy(chain, {}, 99_750_000n, loadConfig({ ...ENV, DRY_RUN: "1" }));
    expect(await rd.consider(entry(order(100n * E18, 99_600_000n)) as never)).toMatchObject({ status: "dry-run", strategy: "redeem" });
    expect(w.sent).toHaveLength(0);
  });
});

describe("redeem falls back — every reason 'not redemption-backed', never final", () => {
  const cases: Array<[string, Partial<World>, RegExp, RedeemState?, bigint?]> = [
    ["MoC paused", { paused: true }, /MoC is paused/],
    ["the solver's USD₮0 float short (fill-once)", { solverBal: { [USD0.toLowerCase()]: 50_000_000n } }, /capacity|exceeds/],
    ["the on-chain window budget used up", { window: { start: BigInt(Math.floor(Date.now() / 1000)) - (BigInt(Math.floor(Date.now() / 1000)) % 3600n), used: 2_000_000_000n, limit: 2_000_000_000n } }, /capacity exhausted/],
    ["the RBTC float below one exec fee", { solverRbtc: EXEC_FEE - 1n }, /RBTC float/],
    ["below REDEEM_MIN_FILL_USD", { preview: { received: 4n * E18, paid: 3_990_000n } }, /REDEEM_MIN_FILL_USD/],
    ["the subsidy budget spent", {}, /subsidy budget spent/, { subsidySpentUsd6: "249500000" }],
    ["the order asks more than the best other route would pay", {}, /above the best other route/, {}, 99_500_000n],
  ];
  for (const [name, over, re, state, alt] of cases) {
    it(name, async () => {
      const { w, chain } = fakeChain(over);
      const { rd, logs } = strategy(chain, state ?? {}, alt ?? 99_750_000n);
      const o = order(over.preview?.received ?? 100n * E18, over.preview?.paid ?? 99_600_000n, name.includes("fill-once") ? { timing: 1n << 100n } : {});
      const out = await rd.consider(entry(o) as never);
      expect(out.status).toBe("skipped");
      expect(out.final).toBeFalsy();
      expect(out.reason).toMatch(new RegExp(`^${NOT_REDEMPTION_BACKED}: `));
      expect(out.reason).toMatch(re);
      expect(w.sent).toHaveLength(0);
      expect(rd.fallbackReason(entry(o).orderHash)).toBe(out.reason);
      expect(logs.some((l) => l.includes(NOT_REDEMPTION_BACKED))).toBe(true);
    });
  }
});

describe("the solver's MoC ops are its own (B.5), the subsidy settles to the receipt", () => {
  const pending = (over: Partial<PendingTx> = {}): PendingTx => ({
    hash: ("0x" + "ab".repeat(32)) as Hex, nonce: 0, gasLimit: "560000", gasPrice: GAS_PRICE.toString(), kind: "fill", strategy: "redeem", expiry: "0", sentAt: 0,
    info: { paid: "99600000", received: (100n * E18).toString(), payToken: USD0, recvToken: USDRIF, execFee: EXEC_FEE.toString() }, ...over,
  });
  const initiated = (opId: bigint) => ({
    address: SOLVER,
    topics: encodeEventTopics({ abi: USDRIF_SOLVER_ABI, eventName: "RedemptionInitiated", args: { opId } }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [100n * E18, 2_049n * E18, EXEC_FEE]),
  });

  it("success: the opId from RedemptionInitiated, the fill + volume counted, the subsidy at the real gas", async () => {
    const { w, chain } = fakeChain();
    const { rd } = strategy(chain, { reserved: [pending().hash, "2000000"] });
    const res: Resolution = { status: "success", pending: pending(), gasUsed: 420_000n, gasCostWei: 420_000n * GAS_PRICE, logs: [initiated(2678n)] };
    await rd.onResolved(res);
    expect(rd.state.reserved).toBeUndefined();
    expect(rd.state.ops).toMatchObject([{ opId: "2678", qTP: (100n * E18).toString() }]);
    expect(rd.state.fills).toBe(1);
    expect(rd.state.volumeUsdrif).toBe((100n * E18).toString());
    const cost = await rbtcToUsd6(420_000n * GAS_PRICE + EXEC_FEE);
    expect(rd.subsidySpentUsd6).toBe(RedeemFiller.subsidyOf(99_600_000n, 100n * E18, cost));
    // The queue head passes it: the op is done, independent of the EOA's pendingOp.
    w.firstOperId = 2679n;
    await rd.refreshOps(Date.now(), 0);
    expect(rd.state.ops).toEqual([]);
    expect(rd.state.opsDone).toBe(1);
    expect(rd.health()).toMatchObject({ pendingOpIds: [], opsExecuted: 1, redemptionBacked: { fills: 1, volumeUsdrif: "100.000000" } });
  });

  it("a revert: the burnt gas is subsidy too; a non-redeem USDRIF sell is counted as NOT redemption-backed", async () => {
    const { chain } = fakeChain();
    const { rd } = strategy(chain);
    await rd.onResolved({ status: "reverted", pending: pending(), gasUsed: 100_000n, gasCostWei: 100_000n * GAS_PRICE });
    expect(rd.subsidySpentUsd6).toBe(await rbtcToUsd6(100_000n * GAS_PRICE));
    expect(rd.state.fills ?? 0).toBe(0);
    rd.noteOtherFill(pending({ strategy: "inventory" }));
    rd.noteOtherFill(pending({ strategy: "route", info: { payToken: USDRIF, recvToken: USD0, received: "1" } })); // the other direction: not counted
    expect(rd.health()).toMatchObject({ notRedemptionBacked: { fills: 1, volumeUsdrif: "100.000000" } });
  });

  it("floats and the low-float alerts: USD₮0 below one max fill, RBTC below 20 exec fees", async () => {
    const { chain } = fakeChain({ solverBal: { [USD0.toLowerCase()]: 900_000_000n }, solverRbtc: EXEC_FEE * (LOW_RBTC_OPS - 1n) });
    const { rd } = strategy(chain);
    const f = await rd.readFloats();
    expect(f).toMatchObject({ usdt0: 900_000_000n, maxFill: 1_000_000_000n, lowUsdt0: true, lowRbtc: true, execFee: EXEC_FEE });
    const ok = await strategy(fakeChain({ solverRbtc: EXEC_FEE * LOW_RBTC_OPS }).chain).rd.readFloats();
    expect(ok).toMatchObject({ lowUsdt0: false, lowRbtc: false });
  });

  it("withdraw (B.4 option a): owner-only — sendable only when the owner IS the operator EOA", async () => {
    const { chain } = fakeChain({ solverBal: { [USD0.toLowerCase()]: 1n, [RIF.toLowerCase()]: 2_000n * E18 } });
    const w1 = await strategy(chain).rd.withdrawRifCall();
    expect(w1).toMatchObject({ to: SOLVER, amount: 2_000n * E18, sendable: false });
    const d = decodeFunctionData({ abi: USDRIF_SOLVER_ABI, data: w1.data });
    expect(d).toMatchObject({ functionName: "withdraw", args: [RIF, 2_000n * E18, ACCOUNT.address] });
    const w2 = await strategy(fakeChain({ owner: ACCOUNT.address, solverBal: { [RIF.toLowerCase()]: 1n } }).chain).rd.withdrawRifCall();
    expect(w2.sendable).toBe(true);
  });
});

describe("the RIF band counts the solver's RIF and USD₮0 (B.4)", () => {
  it("walletMix reads them with REDEEM_SOLVER set; rifBand values them, the EOA float stays the EOA's", async () => {
    const { chain } = fakeChain({ solverBal: { [USD0.toLowerCase()]: 500_000_000n, [RIF.toLowerCase()]: 4_000n * E18 } });
    const m = await walletMix(chain, cfg);
    expect(m).toMatchObject({ rif: 0n, usdt0: 0n, extRif: 4_000n * E18, extUsdt0: 500_000_000n });
    const b = rifBand(m, cfg.policy);
    const rif18 = (4_000n * E18 * PACTP) / E18;
    expect(b.rif18).toBe(rif18);
    expect(b.total18).toBe(500n * E18 + rif18);
    const { REDEEM_SOLVER: _, ...off } = ENV;
    expect(await walletMix(chain, loadConfig(off))).not.toHaveProperty("extRif");
  });
});

describe("pricing: the maker never gets less than the best other route at the same block (pinned quote set)", () => {
  const margin = { gasMarginBps: 1_000n, toleranceBps: 0n };
  // 100 USDRIF: the redemption is worth 99.80; its own cost (470k gas × 0.88 + the exec fee) ≈ $1.97.
  const cost = 1_970_000n;
  const rc = (room: bigint, capOut = 1_000_000_000n): PricedCandidate => ({ strategy: "redeem", delivery: "pull", grossOut: 99_800_000n, costOut: cost, capOut, gasUnits: 413_600n, source: "redemption", subsidyRoomOut: room });
  // The pinned set of other candidates at that block: a pull pool route and the spot reserve.
  const others: PricedCandidate[] = [
    { strategy: "route", delivery: "pull", grossOut: 99_752_000n, costOut: 520_000n, gasUnits: 250_000n, source: "oku" },
    { strategy: "inventory", delivery: "pull", grossOut: 99_776_000n, costOut: 330_000n, gasUnits: 132_000n, source: "inventory-spot" },
  ];
  const bestOther = others.map((c) => netQuote({ grossOut: c.grossOut, costOut: c.costOut, ...margin }).amountOut).reduce((a, b) => (a > b ? a : b));

  it("with budget: matches the best other net exactly (the subsidy pays its own extra cost)", () => {
    const own = netQuote({ grossOut: 99_800_000n, costOut: cost, ...margin }).amountOut;
    expect(own).toBeLessThan(bestOther); // on its own the redemption would quote worse
    const out = redeemQuoteOut(rc(250_000_000n), bestOther, margin);
    expect(out).toBe(bestOther);
    expect(out).toBeGreaterThanOrEqual(bestOther);
  });

  it("better than the others on its own: keeps its own (higher) price", () => {
    const cheap = { ...rc(0n), costOut: 100_000n };
    const own = netQuote({ grossOut: 99_800_000n, costOut: 100_000n, ...margin }).amountOut;
    expect(own).toBeGreaterThan(bestOther);
    expect(redeemQuoteOut(cheap, bestOther, margin)).toBe(own);
  });

  it("no budget left, or no capacity: 0 — the others quote alone (never a worse redeem quote)", () => {
    expect(redeemQuoteOut(rc(0n), bestOther, margin)).toBe(0n);
    expect(redeemQuoteOut(rc(250_000_000n, 50_000_000n), bestOther, margin)).toBe(0n);
  });

  it("the fill gate: an order priced at the best other route's output passes; one cent above it falls back", async () => {
    const { chain } = fakeChain({ preview: { received: 100n * E18, paid: 99_752_000n } });
    expect((await strategy(chain, {}, 99_752_000n).rd.consider(entry(order(100n * E18, 99_752_000n)) as never)).status).toBe("pending");
    const { chain: c2 } = fakeChain({ preview: { received: 100n * E18, paid: 99_762_000n } });
    expect((await strategy(c2, {}, 99_752_000n).rd.consider(entry(order(100n * E18, 99_762_000n)) as never)).reason).toMatch(/above the best other route/);
  });
});

describe("engine: redeem is dispatched FIRST; a fallback fill is stamped not redemption-backed", () => {
  it("strategy order, and the stamp on a fill another strategy sends", async () => {
    const { w, chain } = fakeChain({ paused: true });
    const engine = await Engine.create({ cfg, chain, store: new MemoryStateStore(), log: () => {} });
    expect(engine.strategies.map((s) => s.name)).toEqual(["redeem", "inventory"]);
    // The inventory strategy stubbed to "send" a spot fill for the order the redeem strategy passed on.
    const inv = engine.strategies[1]!;
    inv.accepts = () => true;
    inv.consider = async (e) => {
      engine.guard.setPending({ hash: ("0x" + "cd".repeat(32)) as Hex, nonce: 0, gasLimit: "1", gasPrice: "1", kind: "fill", strategy: "inventory", orderHash: e.orderHash, expiry: "0", sentAt: Date.now(), info: { tag: `spot ${e.orderHash}`, payToken: USD0, recvToken: USDRIF } });
      return { orderHash: e.orderHash, status: "pending", strategy: "inventory", final: true };
    };
    const e = entry(order(100n * E18, 99_600_000n));
    const sw = await engine.sweep([e] as never);
    expect(sw.outcomes[0]).toMatchObject({ status: "pending", strategy: "inventory" });
    expect(engine.pending?.info).toMatchObject({ route: "spot", fallback: `${NOT_REDEMPTION_BACKED}: MoC is paused` });
    expect(w.sent).toHaveLength(0);
  });

  it("fillRoute: the filler log and the chain-only report share one vocabulary", () => {
    const spotMaxUsd6 = 100_000_000n;
    expect(fillRoute({ by: "redeem", spotMaxUsd6 })).toBe("redemption");
    expect(fillRoute({ by: "eoa", redeemed: true, spotMaxUsd6 })).toBe("redemption");
    expect(fillRoute({ by: "route", spotMaxUsd6 })).toBe("dex");
    expect(fillRoute({ by: "eoa", spot: true, spotMaxUsd6 })).toBe("spot");
    expect(fillRoute({ by: "eoa", spot: false, spotMaxUsd6 })).toBe("inventory-eoa");
    expect(fillRoute({ by: "eoa", usd6: 100_000_000n, spotMaxUsd6 })).toBe("spot");
    expect(fillRoute({ by: "eoa", usd6: 100_000_001n, spotMaxUsd6 })).toBe("inventory-eoa");
    expect(fillRoute({ by: "external", spotMaxUsd6 })).toBe("external");
  });
});

describe("Quoter: a USDRIF → USD₮0 ticket quotes the redemption at no less than the best other route", () => {
  const routeCand = (direct: boolean): PricedCandidate => ({ strategy: "route", grossOut: direct ? 99_752_000n : 99_740_000n, costOut: direct ? 450_000n : 520_000n, gasUnits: 250_000n, source: "oku" });
  function quoter(redeemOk: boolean) {
    const route = { autoPullWorthIt: async () => false, quoteRoute: async (a: { direct: boolean }) => ({ ok: true as const, candidate: routeCand(a.direct) }) };
    const redeem = {
      quote: async () =>
        redeemOk
          ? { ok: true as const, candidate: { strategy: "redeem" as const, delivery: "pull" as const, grossOut: 99_800_000n, costOut: 1_970_000n, capOut: 1_000_000_000n, gasUnits: 413_600n, source: "redemption", subsidyRoomOut: 250_000_000n } }
          : { ok: false as const, reason: "redeem: MoC is paused" },
    };
    return new Quoter(loadConfig({ ...ENV, AGGREGATOR_SOLVER: "0x00000000000000000000000000000000000050a1" }), { pub: { getGasPrice: async () => GAS_PRICE } }, { checkGasPrice: () => undefined }, new QuoteBook(), { route: route as never, redeem: redeem as never });
  }
  const req = { chainId: 30, tokenIn: USDRIF, tokenOut: USD0, amountIn: 100n * E18, side: "sell" as const, delivery: "auto" as const };

  it("the redemption wins at the best other route's net, PULL delivery, source `redemption`", async () => {
    const v = await quoter(true).quote(req);
    if (!v.ok) throw new Error(v.reason);
    const direct = netQuote({ grossOut: 99_752_000n, costOut: 450_000n, gasMarginBps: cfg.quote.gasMarginBps, toleranceBps: cfg.quote.toleranceBps }).amountOut;
    expect(v.quote).toMatchObject({ strategy: "redeem", delivery: "pull", amountOut: direct, route: { source: "redemption" } });
  });

  it("redeem unavailable: the route quotes alone (the maker is quoted the same, not redemption-backed)", async () => {
    const v = await quoter(false).quote(req);
    if (!v.ok) throw new Error(v.reason);
    expect(v.quote).toMatchObject({ strategy: "route", route: { source: "oku" } });
  });

  it("a DIRECT-only request never prices the redemption (it would name another solver)", async () => {
    const v = await quoter(true).quote({ ...req, delivery: "direct" });
    if (!v.ok) throw new Error(v.reason);
    expect(v.quote.strategy).toBe("route");
  });
});
