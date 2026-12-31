/**
 * The REDEEM strategy (task 32 Part 1, ./src/redeem.ts): USDRIF → USD₮0 maker orders filled
 * by `RootstockInventorySolver.executeFillAndRedeem` (payout + MoC `redeemTP` in one tx), first
 * in the dispatch order, priced no worse for the maker than the best other route, the gap
 * paid from REDEMPTION_SUBSIDY_USD; every fallback says why it is not redemption-backed.
 */
import { OrderSide, packOrder, packTiming, type Order } from "@1delta-x/sdk";
import { decodeFunctionData, encodeAbiParameters, erc20Abi, encodeEventTopics, encodeFunctionResult, getAddress, keccak256, parseTransaction, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { SWAP_ROUTER02_ABI, INVENTORY_SOLVER_ABI, REDEEM_V2_ABI, walletMix } from "../src/chain";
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
const WRBTC = getAddress(ROOTSTOCK.wrbtc);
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
  previewScale?: boolean;
  /** The RIF caps (`maxOutflowPerFill` / `outflowBudget` read with RIF). */
  rifMaxFill: bigint;
  rifWindow: { start: bigint; used: bigint; limit: bigint };
  /** QuoterV2: what `quoteExactInputSingle` returns, and `quoteExactOutputSingle`. */
  quoteIn: bigint;
  quoteOut: bigint;
  /** The solver's funder, its RIF and its RIF allowance to the solver. */
  funder: Address;
  funderRif: bigint;
  funderAllowance: bigint;
  /** `owedToFunder(funder, RIF)`. */
  owed: bigint;
  /** The funder's USDRIF and its USDRIF allowance (unset = the RIF allowance); the USDRIF caps. */
  funderUsdrif: bigint;
  funderUsdrifAllowance?: bigint;
  usdrifMaxFill: bigint;
  usdrifWindow: { start: bigint; used: bigint; limit: bigint };
  sent: Array<{ to: Address; data: Hex; value?: bigint }>;
  /** The solver is v2 (`fill` returns `uint256[][]`); the funder's USD₮0. */
  v2?: boolean;
  funderUsdt0?: bigint;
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
    rifMaxFill: 20_000n * E18,
    rifWindow: { start: 0n, used: 0n, limit: 40_000n * E18 },
    quoteIn: 0n,
    quoteOut: 0n,
    funder: zeroAddress,
    funderRif: 0n,
    funderAllowance: 0n,
    owed: 0n,
    funderUsdrif: 0n,
    usdrifMaxFill: 1_000n * E18,
    usdrifWindow: { start: 0n, used: 0n, limit: 2_000n * E18 },
    sent: [],
    ...over,
  };
  /** With `previewScale`: what the last partial preview paid (the simulation then pays the same). */
  let simPaid: bigint | undefined;
  const pub: Record<string, unknown> = {
    getGasPrice: async () => GAS_PRICE,
    getBalance: async ({ address }: { address: Address }) => (address.toLowerCase() === SOLVER.toLowerCase() ? w.solverRbtc : 10n ** 16n),
    getTransactionCount: async () => w.sent.length,
    estimateGas: async () => 450_000n,
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      const t = parseTransaction(serializedTransaction);
      w.sent.push({ to: t.to!, data: t.data!, ...(t.value ? { value: t.value } : {}) });
      return keccak256(serializedTransaction);
    },
    readContract: async ({ functionName, address, args }: { functionName: string; address: string; args?: unknown[] }) => {
      switch (functionName) {
        case "previewFill": {
          // `previewScale`: a partial fill previews pro rata (the default answers the whole order).
          const fill = args?.[1] as bigint;
          if (!w.previewScale || fill >= w.preview.received) return [0n, [w.preview.received], [w.preview.paid]];
          simPaid = (w.preview.paid * fill) / w.preview.received;
          return [0n, [fill], [simPaid]];
        }
        case "previewBump":
          return 0n;
        case "balanceOf": {
          const who = String(args?.[0]).toLowerCase();
          if (who === w.funder.toLowerCase() && address.toLowerCase() === RIF.toLowerCase()) return w.funderRif;
          if (who === w.funder.toLowerCase() && address.toLowerCase() === USDRIF.toLowerCase()) return w.funderUsdrif;
          if (who === w.funder.toLowerCase() && address.toLowerCase() === USD0.toLowerCase()) return w.funderUsdt0 ?? 0n;
          return who === SOLVER.toLowerCase() ? (w.solverBal[address.toLowerCase()] ?? 0n) : 0n;
        }
        case "funder":
          return w.funder;
        case "owedToFunder":
          return w.owed;
        case "allowance":
          if (String(args?.[0]).toLowerCase() !== w.funder.toLowerCase()) return 0n;
          return address.toLowerCase() === USDRIF.toLowerCase() ? (w.funderUsdrifAllowance ?? w.funderAllowance) : w.funderAllowance;
        case "getPACtp":
          return PACTP;
        case "paused":
          return w.paused;
        case "liquidated":
          return false;
        case "getTotalACavailable":
          return 300_000_000n * E18;
        case "maxOutflowPerFill": {
          const t = String(args?.[0]).toLowerCase();
          return t === RIF.toLowerCase() ? w.rifMaxFill : t === USDRIF.toLowerCase() ? w.usdrifMaxFill : w.maxFill;
        }
        case "outflowBudget": {
          const t = String(args?.[0]).toLowerCase();
          const b = t === RIF.toLowerCase() ? w.rifWindow : t === USDRIF.toLowerCase() ? w.usdrifWindow : w.window;
          return [b.start, b.used, b.limit];
        }
        case "getExecFee":
          return EXEC_FEE;
        case "firstOperId":
          return w.firstOperId;
        case "owner":
          return w.owner;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
    simulateContract: async ({ functionName }: { functionName: string }) => ({ result: [functionName === "quoteExactOutputSingle" ? w.quoteOut : w.quoteIn, 0n, 0, 0n] }),
    call: async () => ({
      data: w.v2
        ? encodeFunctionResult({ abi: REDEEM_V2_ABI, functionName: "fill", result: [[[simPaid ?? w.preview.paid]], 2678n] })
        : encodeFunctionResult({ abi: INVENTORY_SOLVER_ABI, functionName: "executeFillAndRedeem", result: [[simPaid ?? w.preview.paid], 2678n] }),
    }),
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
    expect(cfg.redeem).toEqual({
      solver: SOLVER,
      subsidyUsd6: 250_000_000n,
      minFillUsd6: 5_000_000n,
      gasEstimate: 470_000n,
      slippageBps: 50n,
      swapOut: [
        { token: WRBTC, fee: 3000 },
        { token: RIF, fee: 3000 },
      ],
      rifFill: true,
      swapGasEstimate: 640_000n,
      rifGasEstimate: 560_000n,
      rifSlippageBps: 20n,
      mintFill: true,
      mintGasEstimate: 500_000n,
      rifTarget: 0n,
      rifShareBps: 0n,
      overInventory: true,
      v2: false,
    });
    expect(loadConfig({ ...ENV, REDEEM_RIF_TARGET: "20000" }).redeem).toMatchObject({ rifTarget: 20_000n * E18 });
    expect(loadConfig({ ...ENV, REDEEM_SWAP_OUT: "", REDEEM_RIF_FILL: "0" }).redeem).toMatchObject({ swapOut: [], rifFill: false });
    expect(loadConfig({ ...ENV, REDEMPTION_SUBSIDY_USD: "10.5", REDEEM_MIN_FILL_USD: "20" }).redeem).toMatchObject({ subsidyUsd6: 10_500_000n, minFillUsd6: 20_000_000n });
    expect(() => loadConfig({ ...ENV, REDEEM_SOLVER: "0xnope" })).toThrow(/REDEEM_SOLVER/);
  });
});

describe("redeem classification (zero RPC)", () => {
  const { rd } = strategy(fakeChain().chain);
  it("takes the plain USDRIF → USD₮0 pull order, and a DIRECT one only when it names the solver", () => {
    expect(rd.accepts(entry(order(100n * E18, 99_600_000n)) as never)).toBe(true);
    expect(rd.classify(entry(order(100n * E18, 99_600_000n, { legsIn: [{ token: WRBTC, start: E18, end: 0n }] })) as never)).toMatchObject({ ok: false, pair: false });
    const direct = (f: Address) => order(100n * E18, 99_600_000n, { timing: 1n << 104n, exclusiveFiller: f });
    expect(rd.classify(entry(direct(SOLVER)) as never).ok).toBe(true);
    expect(rd.classify(entry(direct(getAddress("0x5987A4AFE1b680DAC657506B69C56b06FFe86cD1"))) as never)).toMatchObject({ ok: false, pair: true });
    // A gasless (permit-only) maker: taken (the EOA relays the permit first) only when it is the
    // input token's permit to Settlement.
    const permit = { token: USDRIF, spender: getAddress(cfg.settlement), value: 100n * E18, nonce: 0n, deadline: 2n ** 40n, v: 27, r: `0x${"11".repeat(32)}`, s: `0x${"22".repeat(32)}` };
    expect(rd.classify({ ...entry(order(100n * E18, 99_600_000n)), fillPermit: permit } as never).ok).toBe(true);
    expect(rd.classify({ ...entry(order(100n * E18, 99_600_000n)), fillPermit: { ...permit, spender: MAKER } } as never)).toMatchObject({ ok: false, reason: expect.stringMatching(/not for Settlement/) });
    expect(rd.classify({ ...entry(order(100n * E18, 99_600_000n)), fillPermit: { ...permit, token: RIF } } as never)).toMatchObject({ ok: false, reason: expect.stringMatching(/not for the input token/) });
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
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data });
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
    topics: encodeEventTopics({ abi: INVENTORY_SOLVER_ABI, eventName: "RedemptionInitiated", args: { opId } }) as Hex[],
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

  it("withdraw: the operator's returnToFunder of the loan when this EOA is the funder (no owner tx); beyond it, the owner's withdraw", async () => {
    const { chain } = fakeChain({ funder: ACCOUNT.address, owed: 500n * E18, solverBal: { [RIF.toLowerCase()]: 2_000n * E18 } });
    const w = await strategy(chain).rd.withdrawRifCall();
    expect(w).toMatchObject({ sendable: true, amount: 500n * E18 });
    expect(decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.data })).toMatchObject({ functionName: "returnToFunder", args: [RIF, 500n * E18] });
    const none = await strategy(fakeChain({ funder: ACCOUNT.address, solverBal: { [RIF.toLowerCase()]: 2_000n * E18 } }).chain).rd.withdrawRifCall();
    expect(decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: none.data }).functionName).toBe("withdraw");
  });

  it("withdraw (no funder): owner-only — sendable only when the owner IS the operator EOA", async () => {
    const { chain } = fakeChain({ solverBal: { [USD0.toLowerCase()]: 1n, [RIF.toLowerCase()]: 2_000n * E18 } });
    const w1 = await strategy(chain).rd.withdrawRifCall();
    expect(w1).toMatchObject({ to: SOLVER, amount: 2_000n * E18, sendable: false });
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w1.data });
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

  it("RIF lent to the solver counts while its redemption waits (solver 0 RIF): no false refill (2026-12-03)", async () => {
    const pending = fakeChain({ owed: 2_490n * E18, solverBal: {} });
    expect(await walletMix(pending.chain, cfg)).toMatchObject({ extRif: 2_490n * E18 });
    // Landed: the solver's balance (the loan + the redemption's margin) is what counts.
    const landed = fakeChain({ owed: 2_490n * E18, solverBal: { [RIF.toLowerCase()]: 2_518n * E18 } });
    expect(await walletMix(landed.chain, cfg)).toMatchObject({ extRif: 2_518n * E18 });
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
      quotes: () => true,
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

describe("v2 (REDEEM_SOLVER_VERSION=2, task 34): one fill entry, payouts from the EOA, the permit inside", () => {
  const v2 = loadConfig({ ...ENV, REDEEM_SOLVER_VERSION: "2" });
  const decode = (data: Hex) => decodeFunctionData({ abi: REDEEM_V2_ABI, data }) as unknown as { functionName: string; args: [Array<{ kind: number; draw: bigint; maxSpent: bigint; swap: { venue: Address } }>, Array<{ owner: Address }>, { kind: number; qTP: bigint; limit: bigint; draw: bigint }] };
  const rifOrder = (inTok: Address, inAmt: bigint, rifOut: bigint) => order(inAmt, 0n, { legsIn: [{ token: inTok, start: inAmt, end: 0n }], legsOut: [{ token: RIF, start: rifOut, end: 0n, recipient: zeroAddress }] });
  const world = { v2: true, funder: ACCOUNT.address, funderRif: 30_000n * E18, funderUsdrif: 1_000n * E18, funderUsdt0: 5_000_000_000n, funderAllowance: 2n ** 255n };

  it("a RIF buy paid in USD₮0 with USDRIF in the EOA: no swap; the RIF and the EOA's USDRIF drawn; the exec fee sent with the tx", async () => {
    const { w, chain } = fakeChain({ ...world, preview: { received: 100_000_000n, paid: 2_000n * E18 }, quoteIn: 100_400_000_000_000_000_000n });
    expect(await strategy(chain, {}, 0n, v2).rd.consider(entry(rifOrder(USD0, 100_000_000n, 2_000n * E18)) as never)).toMatchObject({ status: "pending" });
    const d = decode(w.sent[0]!.data);
    expect(d.functionName).toBe("fill");
    const [fills, permits, op] = d.args;
    expect(fills[0]).toMatchObject({ kind: 0, draw: 2_000n * E18, maxSpent: 2_000n * E18 });
    expect(permits).toHaveLength(0);
    expect(op.kind).toBe(1);
    expect(op.draw).toBe(op.qTP); // the EOA's USDRIF is what is redeemed
    expect(op.limit).toBeGreaterThanOrEqual(2_000n * E18); // qACmin covers the RIF paid
    expect(w.sent[0]!.value).toBe(EXEC_FEE);
  });

  it("not enough USDRIF in the EOA: the maker's USD₮0 is swapped in the fill (kind 2), as v1", async () => {
    const { w, chain } = fakeChain({ ...world, funderUsdrif: 1n * E18, preview: { received: 100_000_000n, paid: 2_000n * E18 }, quoteIn: 100_400_000_000_000_000_000n });
    await strategy(chain, {}, 0n, v2).rd.consider(entry(rifOrder(USD0, 100_000_000n, 2_000n * E18)) as never);
    const [fills, , op] = decode(w.sent[0]!.data).args;
    expect(fills[0]!.kind).toBe(2);
    expect(getAddress(fills[0]!.swap.venue)).toBe(getAddress(ROOTSTOCK.swapRouter));
    expect(op).toMatchObject({ kind: 1, draw: 0n });
  });

  it("a gasless maker: the permit goes INTO the fill (no relay tx)", async () => {
    const permit = { token: USD0, spender: getAddress(v2.settlement), value: 100_000_000n, nonce: 0n, deadline: 2n ** 40n, v: 27, r: `0x${"11".repeat(32)}` as Hex, s: `0x${"22".repeat(32)}` as Hex };
    const { w, chain } = fakeChain({ ...world, preview: { received: 100_000_000n, paid: 2_000n * E18 }, quoteIn: 100_400_000_000_000_000_000n });
    const e = { ...entry(rifOrder(USD0, 100_000_000n, 2_000n * E18)), fillPermit: permit };
    expect(await strategy(chain, {}, 0n, v2).rd.consider(e as never)).toMatchObject({ status: "pending" });
    expect(w.sent).toHaveLength(1);
    expect(getAddress(w.sent[0]!.to)).toBe(SOLVER);
    const [, permits] = decode(w.sent[0]!.data).args;
    expect(getAddress(permits[0]!.owner)).toBe(getAddress(e.announce.order.maker));
  });

  it("AuctionNotStarted in the simulation: a skip for the next tick, no backoff (2026-12-03, order 0x63a9…f059)", async () => {
    const { w, chain } = fakeChain({ ...world, preview: { received: 100_000_000n, paid: 2_000n * E18 }, quoteIn: 100_400_000_000_000_000_000n });
    const pub = (chain as unknown as { pub: { call: () => Promise<unknown> } }).pub;
    const call = pub.call;
    pub.call = async () => {
      throw Object.assign(new Error("RPC Request failed."), { cause: { data: "0xeffaea80" } });
    };
    const { rd, guard } = strategy(chain, {}, 0n, v2);
    const e = entry(rifOrder(USD0, 100_000_000n, 2_000n * E18));
    expect(await rd.consider(e as never)).toMatchObject({ status: "skipped", reason: "auction not started at the latest block" });
    expect(guard.admit(e.orderHash, "redeem", Date.now())).toBeUndefined();
    pub.call = call;
    expect(await rd.consider(e as never)).toMatchObject({ status: "pending" });
    expect(w.sent).toHaveLength(1);
  });

  it("a bare revert (the node drops the data) before the order's own start is the same skip; after it, a backoff", async () => {
    const start = 1_800_000_000;
    const run = async (timestamp: bigint) => {
      const { chain } = fakeChain({ ...world, preview: { received: 100_000_000n, paid: 2_000n * E18 }, quoteIn: 100_400_000_000_000_000_000n });
      const pub = (chain as unknown as { pub: Record<string, unknown> }).pub;
      pub.call = async () => {
        throw new Error("RPC Request failed.");
      };
      pub.getBlock = async () => ({ number: 9n, timestamp });
      const { rd, guard } = strategy(chain, {}, 0n, v2);
      const o = rifOrder(USD0, 100_000_000n, 2_000n * E18);
      const e = entry({ ...o, timing: packTiming(start, 60, 0), legsOut: [{ ...o.legsOut[0]!, end: 1_900n * E18 }] } as Order);
      return { r: await rd.consider(e as never), blocked: guard.admit(e.orderHash, "redeem", Date.now()) };
    };
    const early = await run(BigInt(start) - 12n);
    expect(early.r).toMatchObject({ status: "skipped", reason: expect.stringMatching(/auction not started.*12s before its start/) });
    expect(early.blocked).toBeUndefined();
    const late = await run(BigInt(start) + 12n);
    expect(late.r).toMatchObject({ status: "failed" });
    expect(late.blocked).toBeDefined();
  });

  it("low USD₮0 on v2: what it can draw is below the smallest fill, not below the per-fill cap", async () => {
    const low = async (funderUsdt0: bigint, funderAllowance = world.funderAllowance) => (await strategy(fakeChain({ ...world, funderUsdt0, funderAllowance }).chain, {}, 0n, v2).rd.readFloats()).lowUsdt0;
    expect(await low(900_000_000n)).toBe(false); // under the $1,000 cap: normal for v2
    expect(await low(4_999_999n)).toBe(true);
    expect(await low(900_000_000n, 0n)).toBe(true); // the approval is gone
  });

  it("carriesPermit: v2 claims a gasless order of its pairs, so spot does not relay it", () => {
    const permit = { token: USD0, spender: getAddress(v2.settlement), value: 100_000_000n, nonce: 0n, deadline: 2n ** 40n, v: 27, r: `0x${"11".repeat(32)}` as Hex, s: `0x${"22".repeat(32)}` as Hex };
    const { chain } = fakeChain(world);
    const e = entry(rifOrder(USD0, 100_000_000n, 2_000n * E18));
    expect(strategy(chain, {}, 0n, v2).rd.carriesPermit({ ...e, fillPermit: permit } as never)).toBe(true);
    expect(strategy(chain, {}, 0n, v2).rd.carriesPermit(e as never)).toBe(false);
    expect(strategy(chain, {}, 0n, cfg).rd.carriesPermit({ ...e, fillPermit: permit } as never)).toBe(false); // v1 relays its own
  });

  it("a USDRIF sell: USD₮0 drawn from the EOA, the maker's USDRIF redeemed in the fill", async () => {
    const { w, chain } = fakeChain({ ...world, preview: { received: 100n * E18, paid: 99_600_000n } });
    expect(await strategy(chain, {}, 99_750_000n, v2).rd.consider(entry(order(100n * E18, 99_600_000n)) as never)).toMatchObject({ status: "pending" });
    const [fills, , op] = decode(w.sent[0]!.data).args;
    expect(fills[0]).toMatchObject({ kind: 0, draw: 99_600_000n });
    expect(op).toMatchObject({ kind: 1, qTP: 2n ** 256n - 1n, draw: 0n });
  });

  it("the band counts the RIF its queued redemptions will deliver", () => {
    const { rd } = strategy(fakeChain(world).chain, { ops: [{ opId: "1", tx: "0x", qTP: "1", qACmin: (500n * E18).toString(), at: 0 }, { opId: "2", tx: "0x", qTP: "1", qACmin: "7", at: 0, mint: true }] }, 0n, v2);
    expect(rd.pendingRedemptionRif()).toBe(500n * E18);
  });
});

describe("REDEEM_OVER_INVENTORY: a redemption that beats the DEX wins over our own spot inventory (M1)", () => {
  // $70 USD₮0 → RIF at 2026-12-03 prices: spot 2,225 RIF, the redemption's refill 2,215, the DEX ~2,200.
  const R = 10n ** 18n;
  const routeCand: PricedCandidate = { strategy: "route", grossOut: 2_213n * R, costOut: 13n * R, gasUnits: 300_000n, source: "oku" };
  const spotCand: PricedCandidate = { strategy: "inventory", delivery: "pull", grossOut: 2_230n * R, costOut: 5n * R, gasUnits: 150_000n, source: "inventory-spot" };
  const redeemCand = { strategy: "redeem" as const, delivery: "pull" as const, grossOut: 2_215n * R, costOut: 40n * R, capOut: 5_000n * R, gasUnits: 560_000n, source: "redemption", subsidyRoomOut: 40n * R };
  function quoter(env: Record<string, string> = {}) {
    const route = { autoPullWorthIt: async () => false, quoteRoute: async () => ({ ok: true as const, candidate: routeCand }) };
    const inventory = { quoteInventory: async () => ({ ok: true as const, candidate: spotCand }) };
    const redeem = { quotes: () => true, quote: async () => ({ ok: true as const, candidate: redeemCand }) };
    return new Quoter(loadConfig({ ...ENV, AGGREGATOR_SOLVER: "0x00000000000000000000000000000000000050a1", ...env }), { pub: { getGasPrice: async () => GAS_PRICE } }, { checkGasPrice: () => undefined }, new QuoteBook(), { route: route as never, inventory: inventory as never, redeem: redeem as never });
  }
  const req = { chainId: 30, tokenIn: USD0, tokenOut: RIF, amountIn: 70_000_000n, side: "buy" as const, delivery: "auto" as const };
  const net = (c: PricedCandidate) => netQuote({ grossOut: c.grossOut, costOut: c.costOut, gasMarginBps: cfg.quote.gasMarginBps, toleranceBps: cfg.quote.toleranceBps }).amountOut;

  it("on (default): the redemption wins, quoted up to its refill (between the DEX and spot)", async () => {
    const v = await quoter().quote(req);
    if (!v.ok) throw new Error(v.reason);
    expect(v.quote).toMatchObject({ strategy: "redeem", delivery: "pull", route: { source: "redemption" } });
    expect(v.quote.amountOut).toBe(redeemCand.grossOut); // the whole room: value + subsidy (= the gas) − the gas
    expect(v.quote.amountOut).toBeGreaterThan(net(routeCand));
    expect(v.quote.amountOut).toBeLessThan(net(spotCand));
  });

  it("off: spot keeps the ticket (the redemption cannot match it)", async () => {
    const v = await quoter({ REDEEM_OVER_INVENTORY: "0" }).quote(req);
    if (!v.ok) throw new Error(v.reason);
    expect(v.quote).toMatchObject({ strategy: "inventory", amountOut: net(spotCand) });
  });
});

describe("redeem pairs: USDRIF → any (swap-funded) and → RIF (float + same-tx refill)", () => {
  const ROUTER = getAddress(ROOTSTOCK.swapRouter);
  const rifOrder = (inTok: Address, inAmt: bigint, rifOut: bigint) => order(inAmt, 0n, { legsIn: [{ token: inTok, start: inAmt, end: 0n }], legsOut: [{ token: RIF, start: rifOut, end: 0n, recipient: zeroAddress }] });
  const wrbtcOrder = (paid: bigint) => order(100n * E18, 0n, { legsOut: [{ token: WRBTC, start: paid, end: 0n, recipient: zeroAddress }] });
  const decodeSwap = (data: Hex) => decodeFunctionData({ abi: [...SWAP_ROUTER02_ABI], data });

  it("kinds: the pairs and which entry fills each", () => {
    const { rd } = strategy(fakeChain().chain);
    expect(rd.kindOfPair(USDRIF, USD0)).toEqual({ kind: "usdt0" });
    expect(rd.kindOfPair(USDRIF, WRBTC)).toEqual({ kind: "swapOut", out: WRBTC, fee: 3000 });
    expect(rd.kindOfPair(USDRIF, RIF)).toEqual({ kind: "rifOut" });
    expect(rd.kindOfPair(USD0, RIF)).toEqual({ kind: "rifOut", via: 500 });
    expect(rd.kindOfPair(USD0, WRBTC)).toBeUndefined();
    const off = strategy(fakeChain().chain, {}, 0n, loadConfig({ ...ENV, REDEEM_RIF_FILL: "0" })).rd;
    expect(off.kindOfPair(USDRIF, RIF)).toEqual({ kind: "swapOut", out: RIF, fee: 3000 });
    expect(off.kindOfPair(USD0, RIF)).toBeUndefined();
  });

  it("USDRIF → WRBTC: the payout bought EXACTLY with USD₮0 in the fill tx, ≤ quote + 20 bps, maxSpent = the payout", async () => {
    const paid = 1_000_000_000_000_000n; // 0.001 WRBTC
    const { w, chain } = fakeChain({ preview: { received: 100n * E18, paid }, quoteOut: 99_000_000n });
    const { rd } = strategy(chain, {}, paid + 1n);
    expect(await rd.consider(entry(wrbtcOrder(paid)) as never)).toMatchObject({ status: "pending", strategy: "redeem", paid });
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data });
    expect(d.functionName).toBe("executeSwapFillAndRedeem");
    const [, , fillIn, maxSpent, qACmin, leg] = d.args as readonly [unknown, Hex, bigint, bigint, bigint, { venue: Address; tokenIn: Address; amountIn: bigint; data: Hex }];
    expect(fillIn).toBe(100n * E18);
    expect(maxSpent).toBe(paid);
    expect(qACmin).toBe((((100n * E18 * E18) / PACTP) * (10_000n - 20n - 50n)) / 10_000n);
    const maxIn = (99_000_000n * 10_020n + 9_999n) / 10_000n;
    expect(leg).toMatchObject({ venue: ROUTER, tokenIn: USD0, amountIn: maxIn });
    const sw = decodeSwap(leg.data);
    expect(sw.functionName).toBe("exactOutputSingle");
    expect(sw.args[0]).toMatchObject({ tokenIn: USD0, tokenOut: WRBTC, fee: 3000, recipient: SOLVER, amountOut: paid, amountInMaximum: maxIn });
  });

  it("USDRIF → WRBTC falls back above the best other route's WRBTC, or when the swap costs more than par", async () => {
    const paid = 1_000_000_000_000_000n;
    const above = strategy(fakeChain({ preview: { received: 100n * E18, paid }, quoteOut: 99_000_000n }).chain, {}, paid - 1n).rd;
    expect((await above.consider(entry(wrbtcOrder(paid)) as never)).reason).toMatch(/not redemption-backed: .*above the best other route/);
    const overPar = strategy(fakeChain({ preview: { received: 100n * E18, paid }, quoteOut: 99_900_000n }).chain, {}, paid + 1n).rd;
    expect((await overPar.consider(entry(wrbtcOrder(paid)) as never)).reason).toMatch(/above par/);
  });

  it("USD₮0 → RIF: paid from the RIF float, the USD₮0 swapped to USDRIF and redeemed with qACmin ≥ the payout", async () => {
    const swapped = 199_900_000_000_000_000_000n; // 199.9 USDRIF for 200 USD₮0
    const minUsdrif = (swapped * 9_980n) / 10_000n;
    const qFloor = ((((minUsdrif * E18) / PACTP) * (10_000n - 20n - 20n)) / 10_000n);
    const paid = qFloor - E18;
    const { w, chain } = fakeChain({ solverBal: { [USD0.toLowerCase()]: 2_000_000_000n, [RIF.toLowerCase()]: 30_000n * E18 }, preview: { received: 200_000_000n, paid }, quoteIn: swapped });
    const { rd } = strategy(chain);
    expect(await rd.consider(entry(rifOrder(USD0, 200_000_000n, paid)) as never)).toMatchObject({ status: "pending", paid });
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data });
    expect(d.functionName).toBe("executeFillSwapAndRedeem");
    const [, , fillIn, maxSpent, qACmin, fromFunder, leg] = d.args as readonly [unknown, Hex, bigint, bigint, bigint, bigint, { venue: Address; tokenIn: Address; amountIn: bigint; data: Hex }];
    expect([fillIn, maxSpent, qACmin, fromFunder]).toEqual([200_000_000n, paid, qFloor, 0n]);
    expect(leg).toMatchObject({ venue: ROUTER, tokenIn: USD0, amountIn: 0n });
    expect(decodeSwap(leg.data).args[0]).toMatchObject({ tokenIn: USD0, tokenOut: USDRIF, fee: 500, recipient: SOLVER, amountIn: 200_000_000n, amountOutMinimum: minUsdrif });
  });

  it("USDRIF → RIF needs no swap; asking more RIF than the refill floor falls back", async () => {
    const qFloor = ((((100n * E18 * E18) / PACTP) * (10_000n - 20n - 20n)) / 10_000n);
    const ok = fakeChain({ solverBal: { [RIF.toLowerCase()]: 30_000n * E18 }, preview: { received: 100n * E18, paid: qFloor } });
    await strategy(ok.chain).rd.consider(entry(rifOrder(USDRIF, 100n * E18, qFloor)) as never);
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: ok.w.sent[0]!.data });
    expect(d.functionName).toBe("executeFillSwapAndRedeem");
    expect((d.args as readonly unknown[])[6]).toMatchObject({ venue: zeroAddress, data: "0x" });
    const tooMuch = fakeChain({ solverBal: { [RIF.toLowerCase()]: 30_000n * E18 }, preview: { received: 100n * E18, paid: qFloor + 1n } });
    expect((await strategy(tooMuch.chain).rd.consider(entry(rifOrder(USDRIF, 100n * E18, qFloor + 1n)) as never)).reason).toMatch(/above the ≥.* RIF its redemption refills/);
  });

  it("USDRIF → RIF the float cannot cover goes swap-funded (USD₮0 → RIF bought in the fill tx)", async () => {
    const paid = 2_000n * E18;
    const { w, chain } = fakeChain({ solverBal: { [USD0.toLowerCase()]: 2_000_000_000n, [RIF.toLowerCase()]: 10n * E18 }, preview: { received: 100n * E18, paid }, quoteOut: 97_000_000n });
    await strategy(chain, {}, paid).rd.consider(entry(rifOrder(USDRIF, 100n * E18, paid)) as never);
    expect(decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data }).functionName).toBe("executeSwapFillAndRedeem");
  });

  it("quotes: → RIF at the refill floor, the subsidy room never above the gas; USDRIF → WRBTC = the value bought on the pool", async () => {
    const swapped = 199_900_000_000_000_000_000n;
    const { chain } = fakeChain({ solverBal: { [RIF.toLowerCase()]: 30_000n * E18 }, quoteIn: swapped });
    const { rd } = strategy(chain);
    const v = await rd.quote(200_000_000n, GAS_PRICE, USD0, RIF);
    if (!v.ok) throw new Error(v.reason);
    const minUsdrif = (swapped * 9_980n) / 10_000n;
    expect(v.candidate.grossOut).toBe((((minUsdrif * E18) / PACTP) * (10_000n - 20n - 20n)) / 10_000n);
    expect(v.candidate.subsidyRoomOut).toBeLessThanOrEqual(v.candidate.costOut);
    // The quoter may never ask a fill to pay beyond the refill.
    expect(redeemQuoteOut(v.candidate, v.candidate.grossOut * 2n, cfg.quote)).toBe(0n);

    const wq = fakeChain({ quoteIn: 1_000_000_000_000_000n });
    const vw = await strategy(wq.chain).rd.quote(100n * E18, GAS_PRICE, USDRIF, WRBTC);
    if (!vw.ok) throw new Error(vw.reason);
    expect(vw.candidate.grossOut).toBe(1_000_000_000_000_000n);
    expect(vw.candidate.capOut).toBeGreaterThan(0n);
  });
});

describe("mint-backed fills: RIF → any (USD₮0 float + mint) and → USDRIF (USDRIF float + same-tx mint)", () => {
  const ROUTER = getAddress(cfg.uniswap.router);
  const decodeSwap = (data: Hex) => decodeFunctionData({ abi: [...SWAP_ROUTER02_ABI], data });
  const sellRif = (rifIn: bigint, outTok: Address, out: bigint) => order(rifIn, 0n, { legsIn: [{ token: RIF, start: rifIn, end: 0n }], legsOut: [{ token: outTok, start: out, end: 0n, recipient: zeroAddress }] });
  const buyUsdrif = (inTok: Address, inAmt: bigint, out: bigint) => order(inAmt, 0n, { legsIn: [{ token: inTok, start: inAmt, end: 0n }], legsOut: [{ token: USDRIF, start: out, end: 0n, recipient: zeroAddress }] });
  const RIF_IN = 2_000n * E18;
  const VALUE = (RIF_IN * PACTP) / E18; // 96.9 USDRIF at MoC's price
  type Leg = { venue: Address; tokenIn: Address; amountIn: bigint; data: Hex };

  it("kinds: every RIF / USDRIF pair has its mint entry; REDEEM_MINT_FILL=0 drops them", () => {
    const { rd } = strategy(fakeChain().chain);
    expect(rd.kindOfPair(RIF, USD0)).toEqual({ kind: "rifIn" });
    expect(rd.kindOfPair(RIF, WRBTC)).toEqual({ kind: "rifIn", out: { token: WRBTC, fee: 3000 } });
    expect(rd.kindOfPair(RIF, USDRIF)).toEqual({ kind: "usdrifOut" });
    expect(rd.kindOfPair(USD0, USDRIF)).toEqual({ kind: "usdrifOut", via: 3000 });
    expect(rd.kindOfPair(WRBTC, USDRIF)).toBeUndefined();
    const off = strategy(fakeChain().chain, {}, 0n, loadConfig({ ...ENV, REDEEM_MINT_FILL: "0" })).rd;
    for (const [a, b] of [[RIF, USD0], [RIF, WRBTC], [RIF, USDRIF], [USD0, USDRIF]] as const) expect(off.kindOfPair(a, b)).toBeUndefined();
  });

  it("RIF → USD₮0: executeFillAndMint, maxSpent = the payout, qTP = the RIF's MoC value − fee − slippage", async () => {
    const paid = 95_000_000n;
    const { w, chain } = fakeChain({ preview: { received: RIF_IN, paid } });
    expect(await strategy(chain, {}, 96_000_000n).rd.consider(entry(sellRif(RIF_IN, USD0, paid)) as never)).toMatchObject({ status: "pending", paid });
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data });
    expect(d.functionName).toBe("executeFillAndMint");
    expect((d.args as readonly unknown[]).slice(2)).toEqual([RIF_IN, paid, (VALUE * (10_000n - 20n - 50n)) / 10_000n]);
  });

  it("RIF → USD₮0 falls back above the RIF's MoC value, or above the best other route", async () => {
    const overPar = fakeChain({ preview: { received: RIF_IN, paid: VALUE / 10n ** 12n + 1n } });
    expect((await strategy(overPar.chain, {}, 10n ** 12n).rd.consider(entry(sellRif(RIF_IN, USD0, VALUE / 10n ** 12n + 1n)) as never)).reason).toMatch(/not redemption-backed: .*above the .* RIF's MoC value/);
    const overAlt = fakeChain({ preview: { received: RIF_IN, paid: 95_000_000n } });
    expect((await strategy(overAlt.chain, {}, 94_000_000n).rd.consider(entry(sellRif(RIF_IN, USD0, 95_000_000n)) as never)).reason).toMatch(/above the best other route/);
  });

  it("RIF → WRBTC: executeSwapFillAndMint buys the payout EXACTLY with USD₮0 in the fill tx", async () => {
    const paid = 900_000_000_000_000n;
    const { w, chain } = fakeChain({ preview: { received: RIF_IN, paid }, quoteOut: 90_000_000n });
    await strategy(chain, {}, paid + 1n).rd.consider(entry(sellRif(RIF_IN, WRBTC, paid)) as never);
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data });
    expect(d.functionName).toBe("executeSwapFillAndMint");
    const [, , , maxSpent, , leg] = d.args as readonly [unknown, Hex, bigint, bigint, bigint, Leg];
    expect(maxSpent).toBe(paid);
    const maxIn = (90_000_000n * 10_020n + 9_999n) / 10_000n;
    expect(leg).toMatchObject({ venue: ROUTER, tokenIn: USD0, amountIn: maxIn });
    expect(decodeSwap(leg.data).args[0]).toMatchObject({ tokenIn: USD0, tokenOut: WRBTC, recipient: SOLVER, amountOut: paid, amountInMaximum: maxIn });
  });

  it("USD₮0 → USDRIF: paid from the USDRIF float, the USD₮0 swapped to RIF and minted for qTP = the payout", async () => {
    const swapped = 4_000n * E18; // RIF for 200 USD₮0
    const minRif = (swapped * 9_980n) / 10_000n;
    const ceiling = ((minRif * PACTP) / E18) * (10_000n - 20n - 20n) / 10_000n;
    const paid = ceiling - E18;
    const { w, chain } = fakeChain({ solverBal: { [USDRIF.toLowerCase()]: 500n * E18 }, preview: { received: 200_000_000n, paid }, quoteIn: swapped });
    expect(await strategy(chain).rd.consider(entry(buyUsdrif(USD0, 200_000_000n, paid)) as never)).toMatchObject({ status: "pending", paid });
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data });
    expect(d.functionName).toBe("executeFillSwapAndMint");
    const [, , fillIn, maxSpent, qTP, fromFunder, leg] = d.args as readonly [unknown, Hex, bigint, bigint, bigint, bigint, Leg];
    expect([fillIn, maxSpent, qTP, fromFunder]).toEqual([200_000_000n, paid, paid, 0n]);
    expect(decodeSwap(leg.data).args[0]).toMatchObject({ tokenIn: USD0, tokenOut: RIF, fee: 3000, recipient: SOLVER, amountIn: 200_000_000n, amountOutMinimum: minRif });
  });

  it("RIF → USDRIF needs no swap; asking more than the mint refills falls back", async () => {
    const ceiling = (VALUE * (10_000n - 20n - 20n)) / 10_000n;
    const ok = fakeChain({ solverBal: { [USDRIF.toLowerCase()]: 500n * E18 }, preview: { received: RIF_IN, paid: ceiling } });
    await strategy(ok.chain).rd.consider(entry(sellRif(RIF_IN, USDRIF, ceiling)) as never);
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: ok.w.sent[0]!.data });
    expect(d.functionName).toBe("executeFillSwapAndMint");
    expect((d.args as readonly unknown[])[6]).toMatchObject({ venue: zeroAddress, data: "0x" });
    const tooMuch = fakeChain({ solverBal: { [USDRIF.toLowerCase()]: 500n * E18 }, preview: { received: RIF_IN, paid: ceiling + 1n } });
    expect((await strategy(tooMuch.chain).rd.consider(entry(sellRif(RIF_IN, USDRIF, ceiling + 1n)) as never)).reason).toMatch(/USDRIF its mint refills/);
  });

  it("the USDRIF float is shared with the funder: the shortfall is drawn in the fill tx", async () => {
    const ceiling = (VALUE * (10_000n - 20n - 20n)) / 10_000n;
    const { w, chain } = fakeChain({ funder: ACCOUNT.address, funderUsdrif: 1_000n * E18, funderAllowance: 2n ** 255n, solverBal: { [USDRIF.toLowerCase()]: 50n * E18 }, preview: { received: RIF_IN, paid: ceiling } });
    expect(await strategy(chain).rd.consider(entry(sellRif(RIF_IN, USDRIF, ceiling)) as never)).toMatchObject({ status: "pending" });
    expect((decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data }).args as readonly unknown[])[5]).toBe(ceiling - 50n * E18);
    // Without the funder's USDRIF the float is the solver's alone: too small, nothing is sent.
    const alone = fakeChain({ solverBal: { [USDRIF.toLowerCase()]: 50n * E18 }, preview: { received: RIF_IN, paid: ceiling } });
    expect((await strategy(alone.chain).rd.consider(entry(sellRif(RIF_IN, USDRIF, ceiling)) as never)).reason).toMatch(/^not redemption-backed/);
    expect(alone.w.sent).toEqual([]);
  });

  it("approve-solver-rif approves RIF, then USDRIF, then nothing", async () => {
    const usdrifNext = await strategy(fakeChain({ funder: ACCOUNT.address, funderAllowance: 2n ** 256n - 1n, funderUsdrifAllowance: 0n }).chain).rd.approveRifCall();
    expect(usdrifNext?.to).toBe(USDRIF);
  });

  it("quotes: RIF → USD₮0 at the mint value (source `mint`); → USDRIF at the refill floor, subsidy room ≤ the gas", async () => {
    const { rd } = strategy(fakeChain().chain);
    const v = await rd.quote(RIF_IN, GAS_PRICE, RIF, USD0);
    if (!v.ok) throw new Error(v.reason);
    expect(v.candidate).toMatchObject({ source: "mint", grossOut: (RIF_IN * PACTP * (10_000n - 20n)) / 10_000n / 10n ** 30n });
    const u = await strategy(fakeChain({ solverBal: { [USDRIF.toLowerCase()]: 500n * E18 } }).chain).rd.quote(RIF_IN, GAS_PRICE, RIF, USDRIF);
    if (!u.ok) throw new Error(u.reason);
    expect(u.candidate.grossOut).toBe((VALUE * (10_000n - 20n - 20n)) / 10_000n);
    expect(u.candidate.subsidyRoomOut).toBeLessThanOrEqual(u.candidate.costOut);
  });

  it("a mined mint fill: the op from MintInitiated, counted as mint-backed (not redemption-backed)", async () => {
    const { chain } = fakeChain();
    const { rd } = strategy(chain);
    const p: PendingTx = {
      hash: ("0x" + "cd".repeat(32)) as Hex, nonce: 0, gasLimit: "560000", gasPrice: GAS_PRICE.toString(), kind: "fill", strategy: "redeem", expiry: "0", sentAt: 0,
      info: { paid: "95000000", received: RIF_IN.toString(), payToken: USD0, recvToken: RIF, execFee: EXEC_FEE.toString(), qTP: "1", spendUsd6: "95000000", redeemedUsdrif: VALUE.toString(), route: "mint" },
    };
    const log = {
      address: SOLVER,
      topics: encodeEventTopics({ abi: INVENTORY_SOLVER_ABI, eventName: "MintInitiated", args: { opId: 2680n } }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [VALUE, RIF_IN, EXEC_FEE]),
    };
    await rd.onResolved({ status: "success", pending: p, gasUsed: 450_000n, gasCostWei: 450_000n * GAS_PRICE, logs: [log] });
    expect(rd.state.ops).toMatchObject([{ opId: "2680", qTP: VALUE.toString(), qACmin: RIF_IN.toString(), mint: true }]);
    expect(rd.health()).toMatchObject({ mintBacked: { fills: 1 }, redemptionBacked: { fills: 0 } });
  });
});

describe("the RIF float shared with the funder (the operator EOA)", () => {
  const rifOrder = (inAmt: bigint, rifOut: bigint) => order(inAmt, 0n, { legsOut: [{ token: RIF, start: rifOut, end: 0n, recipient: zeroAddress }] });
  const qFloor = (((100n * E18 * E18) / PACTP) * (10_000n - 20n - 20n)) / 10_000n;

  it("a RIF fill draws exactly the solver's shortfall from the funder in the same tx", async () => {
    const { w, chain } = fakeChain({ funder: ACCOUNT.address, funderRif: 30_000n * E18, funderAllowance: 2n ** 255n, solverBal: { [RIF.toLowerCase()]: 500n * E18 }, preview: { received: 100n * E18, paid: qFloor } });
    expect(await strategy(chain).rd.consider(entry(rifOrder(100n * E18, qFloor)) as never)).toMatchObject({ status: "pending" });
    const d = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data });
    expect(d.functionName).toBe("executeFillSwapAndRedeem");
    expect((d.args as readonly unknown[])[5]).toBe(qFloor - 500n * E18);
  });

  it("a gasless (permit-funded) RIF buy: the EOA relays the permit first; its gas is subsidy, not a fill; the fill follows funded", async () => {
    const permit = { token: USDRIF, spender: getAddress(cfg.settlement), value: 100n * E18, nonce: 0n, deadline: 2n ** 40n, v: 27, r: `0x${"11".repeat(32)}` as Hex, s: `0x${"22".repeat(32)}` as Hex };
    const world = { funder: ACCOUNT.address, funderRif: 30_000n * E18, funderAllowance: 2n ** 255n, solverBal: { [RIF.toLowerCase()]: 500n * E18 }, preview: { received: 100n * E18, paid: qFloor } };
    const { w, chain } = fakeChain(world);
    const { rd } = strategy(chain);
    const e = { ...entry(rifOrder(100n * E18, qFloor)), fillPermit: permit };
    expect(await rd.consider(e as never)).toMatchObject({ status: "pending", reason: "permit relayed", final: true });
    expect(w.sent[0]!.to.toLowerCase()).toBe(USDRIF.toLowerCase());
    expect(w.sent[0]!.data.slice(0, 10)).toBe("0xd505accf"); // permit(owner, spender, value, deadline, v, r, s)
    // Its receipt: the gas goes to the subsidy, no fill is counted.
    const p = { hash: `0x${"ab".repeat(32)}`, nonce: 0, gasLimit: "1", gasPrice: "1", kind: "permit", strategy: "redeem", orderHash: e.orderHash, expiry: "0", sentAt: 0 } as PendingTx;
    await rd.onResolved({ status: "success", pending: p, gasUsed: 50_000n, gasCostWei: 50_000n * GAS_PRICE, logs: [] } as Resolution);
    expect(rd.state.fills ?? 0).toBe(0);
    expect(rd.subsidySpentUsd6).toBeGreaterThan(0n);
    // Mined: the next tick sees the order funded (no `fillPermit`) and fills it redemption-backed.
    const next = fakeChain(world);
    expect(await strategy(next.chain).rd.consider(entry(rifOrder(100n * E18, qFloor)) as never)).toMatchObject({ status: "pending" });
    expect(decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: next.w.sent[0]!.data }).functionName).toBe("executeFillSwapAndRedeem");
  });

  it("quotes a permit-funded ticket too, the relay's gas (SPOT_PERMIT_GAS) on top", async () => {
    const { chain } = fakeChain({ funder: ACCOUNT.address, funderRif: 30_000n * E18, funderAllowance: 2n ** 255n });
    const plain = await strategy(chain).rd.quote(100n * E18, GAS_PRICE, USDRIF, RIF);
    const gasless = await strategy(chain).rd.quote(100n * E18, GAS_PRICE, USDRIF, RIF, true);
    if (!plain.ok || !gasless.ok) throw new Error("no quote");
    expect(gasless.candidate.gasUnits - plain.candidate.gasUnits).toBe(cfg.policy.spot.permitGas);
    expect(gasless.candidate.permitGasUnits).toBe(cfg.policy.spot.permitGas);
    expect(gasless.candidate.costOut).toBeGreaterThan(plain.candidate.costOut);
  });

  it("without the funder's approval the float is the solver's alone (USDRIF → RIF then goes swap-funded), and the reason names approve-solver-rif", async () => {
    const { w, chain } = fakeChain({ funder: ACCOUNT.address, funderRif: 30_000n * E18, solverBal: { [USD0.toLowerCase()]: 2_000_000_000n, [RIF.toLowerCase()]: 500n * E18 }, preview: { received: 100n * E18, paid: qFloor }, quoteOut: 97_000_000n });
    await strategy(chain, {}, qFloor).rd.consider(entry(rifOrder(100n * E18, qFloor)) as never);
    expect(decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data }).functionName).toBe("executeSwapFillAndRedeem");
    expect((await strategy(chain).rd.funderRif()).note).toMatch(/approve-solver-rif/);
  });

  it("the draw may use the EOA's spot RIF reserve too: one pile, the redemption-backed fill first (2026-12-03)", async () => {
    const c = loadConfig({ ...ENV, SPOT_RESERVES: `${RIF}:100:3000` });
    const { chain } = fakeChain({ funder: ACCOUNT.address, funderRif: 10_000n * E18, funderAllowance: 2n ** 255n });
    expect(await strategy(chain, {}, 0n, c).rd.funderRif()).toMatchObject({ available: 10_000n * E18 });
    const capped = fakeChain({ funder: ACCOUNT.address, funderRif: 10_000n * E18, funderAllowance: 4_000n * E18 });
    expect(await strategy(capped.chain, {}, 0n, c).rd.funderRif()).toMatchObject({ available: 4_000n * E18 });
  });

  it("the loan back to the EOA: min(owed, solver balance), RIF first, nothing below REDEEM_MIN_FILL_USD or with another funder", async () => {
    const back = await strategy(fakeChain({ funder: ACCOUNT.address, owed: 500n * E18, solverBal: { [RIF.toLowerCase()]: 2_000n * E18 } }).chain).rd.funderReturnCall();
    expect(back).toMatchObject({ to: SOLVER, token: RIF, amount: 500n * E18 });
    expect(decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: back!.data })).toMatchObject({ functionName: "returnToFunder", args: [RIF, 500n * E18] });
    // Only USDRIF on the solver: that loan.
    const usdrif = await strategy(fakeChain({ funder: ACCOUNT.address, owed: 30n * E18, solverBal: { [USDRIF.toLowerCase()]: 80n * E18 } }).chain).rd.funderReturnCall();
    expect(usdrif).toMatchObject({ token: USDRIF, amount: 30n * E18 });
    // 50 RIF ≈ $2.4 at MoC's price: below the $5 minimum, not worth a tx yet.
    expect(await strategy(fakeChain({ funder: ACCOUNT.address, owed: 50n * E18, solverBal: { [RIF.toLowerCase()]: 50n * E18 } }).chain).rd.funderReturnCall()).toBeUndefined();
    expect(await strategy(fakeChain({ funder: ACCOUNT.address, owed: 0n, solverBal: { [RIF.toLowerCase()]: 2_000n * E18 } }).chain).rd.funderReturnCall()).toBeUndefined();
    expect(await strategy(fakeChain({ funder: SOLVER, owed: 500n * E18, solverBal: { [RIF.toLowerCase()]: 2_000n * E18 } }).chain).rd.funderReturnCall()).toBeUndefined();
  });

  it("approve-solver-rif: one max approval of the solver, then nothing", async () => {
    const none = await strategy(fakeChain({ funder: ACCOUNT.address }).chain).rd.approveRifCall();
    expect(none?.to).toBe(RIF);
    expect(decodeFunctionData({ abi: erc20Abi, data: none!.data })).toMatchObject({ functionName: "approve", args: [SOLVER, 2n ** 256n - 1n] });
    expect(await strategy(fakeChain({ funder: ACCOUNT.address, funderAllowance: 2n ** 256n - 1n }).chain).rd.approveRifCall()).toBeUndefined();
  });

  it("quotes count the funder's RIF in the capacity", async () => {
    const { chain } = fakeChain({ funder: ACCOUNT.address, funderRif: 30_000n * E18, funderAllowance: 2n ** 255n });
    const v = await strategy(chain).rd.quote(100n * E18, GAS_PRICE, USDRIF, RIF);
    if (!v.ok) throw new Error(v.reason);
    expect(v.candidate.capOut).toBe(20_000n * E18); // the solver's RIF per-fill cap binds
  });
});

describe("RIF-target mode: the USDRIF sells only BUILD the RIF float, a switch (REDEEM_RIF_TARGET / the operator)", () => {
  const TARGET = 20_000n * E18;
  const on = loadConfig({ ...ENV, REDEEM_RIF_TARGET: "20000" });
  const sell = () => entry(order(100n * E18, 99_600_000n)) as never;
  const rif = (n: bigint) => ({ [USD0.toLowerCase()]: 2_000_000_000n, [RIF.toLowerCase()]: n * E18 });

  it("off (the default): a full RIF float changes nothing", async () => {
    const { w, chain } = fakeChain({ solverBal: rif(50_000n) });
    const { rd } = strategy(chain);
    expect(rd.rifMode()).toEqual({ kind: "off" });
    expect(await rd.consider(sell())).toMatchObject({ status: "pending" });
    expect(w.sent).toHaveLength(1);
    expect(rd.health()).toMatchObject({ rifTargetMode: { on: false } });
  });

  it("on, below the target: the USDRIF sell is taken; at the target it is left to the other routes", async () => {
    const below = fakeChain({ solverBal: rif(10_000n) });
    expect(await strategy(below.chain, {}, 99_750_000n, on).rd.consider(sell())).toMatchObject({ status: "pending", paid: 99_600_000n });
    expect(below.w.sent).toHaveLength(1);

    const at = fakeChain({ solverBal: rif(20_000n) });
    const { rd } = strategy(at.chain, {}, 99_750_000n, on);
    const out = await rd.consider(sell());
    expect(out).toMatchObject({ status: "skipped", strategy: "redeem" });
    expect(out.reason).toMatch(/not redemption-backed: .*RIF target 20000.*position 20000/);
    expect(out.final).toBeUndefined();
    expect(at.w.sent).toHaveLength(0);
    // …and it is not quoted either, so the app never signs for a fill that will not come.
    const q = await rd.quote(100n * E18, GAS_PRICE);
    expect(q).toMatchObject({ ok: false });
    expect(!q.ok && q.reason).toMatch(/RIF float at its target/);
    const sw = await rd.quote(100n * E18, GAS_PRICE, USDRIF, WRBTC);
    expect(!sw.ok && sw.reason).toMatch(/RIF float at its target/);
  });

  it("the last fill is sized to the room under the target (USD₮0 at MoC's price); a fill-once order larger than it waits", async () => {
    // 1,000 RIF of room ≈ 48.45 USD₮0 at the pinned pACtp: the 99.6 USD₮0 order is filled in part.
    const roomUsd6 = (1_000n * E18 * PACTP) / E18 / 10n ** 12n;
    const { w, chain } = fakeChain({ solverBal: rif(19_000n), previewScale: true });
    const out = await strategy(chain, {}, 99_750_000n, on).rd.consider(sell());
    expect(out).toMatchObject({ status: "pending" });
    const [, , fillIn, maxSpent] = decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data }).args as readonly [unknown, Hex, bigint, bigint];
    expect(maxSpent).toBeLessThanOrEqual(roomUsd6);
    expect(maxSpent).toBeGreaterThan((roomUsd6 * 99n) / 100n);
    expect(fillIn).toBeLessThan(100n * E18);

    const once = fakeChain({ solverBal: rif(19_000n), previewScale: true });
    const o = order(100n * E18, 99_600_000n);
    const fo = { ...o, timing: o.timing | (1n << 100n) };
    const r = await strategy(once.chain, {}, 99_750_000n, on).rd.consider(entry(fo) as never);
    expect(r.status).toBe("skipped");
    expect(r.reason).toMatch(/fill-once order.*RIF target/);
    expect(once.w.sent).toHaveLength(0);
  });

  it("the position is the solver's OWN RIF: + what its queued redemptions deliver, − what it owes the funder", async () => {
    const ops = [
      { opId: "2700", tx: "0x01", qTP: "0", qACmin: (4_000n * E18).toString(), at: 1 },
      { opId: "2701", tx: "0x02", qTP: "0", qACmin: (9_999n * E18).toString(), at: 2, mint: true as const },
    ];
    const { chain } = fakeChain({ solverBal: rif(17_000n), funder: ACCOUNT.address, owed: 3_000n * E18 });
    const { rd } = strategy(chain, { ops }, 99_750_000n, on);
    expect(await rd.rifPosition()).toEqual({ target: TARGET, rif: 17_000n * E18, pending: 4_000n * E18, owed: 3_000n * E18, position: 18_000n * E18, room: 2_000n * E18 });
    const f = await rd.readFloats();
    expect(f).toMatchObject({ rifTarget: TARGET, rifPosition: 18_000n * E18 });
    expect(rd.health()).toMatchObject({ rifTargetMode: { on: true, source: "REDEEM_RIF_TARGET", targetRif: "20000.000000", positionRif: "18000.000000", roomRif: "2000.000000", buildingWithUsdrifSells: true } });
  });

  it("the float-neutral fills are untouched at the target: a RIF buy still pays from the float and refills it", async () => {
    const qFloor = (((100n * E18 * E18) / PACTP) * (10_000n - 20n - 20n)) / 10_000n;
    const { w, chain } = fakeChain({ solverBal: rif(30_000n), preview: { received: 100n * E18, paid: qFloor } });
    const buy = order(100n * E18, 0n, { legsOut: [{ token: RIF, start: qFloor, end: 0n, recipient: zeroAddress }] });
    expect(await strategy(chain, {}, 99_750_000n, on).rd.consider(entry(buy) as never)).toMatchObject({ status: "pending", paid: qFloor });
    expect(decodeFunctionData({ abi: INVENTORY_SOLVER_ABI, data: w.sent[0]!.data }).functionName).toBe("executeFillSwapAndRedeem");
  });

  it("the operator's switch overrides the config in both directions, persists, and can be handed back", async () => {
    let saves = 0;
    const state: RedeemState = {};
    const { chain } = fakeChain({ solverBal: rif(20_000n) });
    const rd = new RedeemFiller(on, chain, new Guard(on.gas), new GasRatios(on.gas.defaultReceiptRatioPpm), () => {}, state, () => saves++, { altGross: async () => 99_750_000n, rbtcToUsd6 });
    rd.setRifTarget({ rif: 0n }); // off although REDEEM_RIF_TARGET is set
    expect([rd.rifMode().kind, state.rifTarget, saves]).toEqual(["off", "0", 1]);
    saves = 0;
    expect(await rd.consider(sell())).toMatchObject({ status: "pending" });
    saves = 0;
    rd.setRifTarget({ rif: 5_000n * E18 });
    expect(rd.rifMode()).toEqual({ kind: "amount", rif: 5_000n * E18, source: "admin" });
    expect(rd.health()).toMatchObject({ rifTargetMode: { on: true, source: "admin", targetRif: "5000.000000" } });
    rd.setRifTarget(undefined);
    expect([rd.rifMode(), "rifTarget" in state, saves]).toEqual([{ kind: "amount", rif: TARGET, source: "REDEEM_RIF_TARGET" }, false, 2]);
  });

  it("a SHARE target holds the float's value split: it follows a USD₮0 top-up, and wins over an amount", async () => {
    const half = loadConfig({ ...ENV, REDEEM_RIF_TARGET: "1", REDEEM_RIF_SHARE_BPS: "5000" });
    const bal = (usd: bigint, n: bigint) => ({ [USD0.toLowerCase()]: usd * 1_000_000n, [RIF.toLowerCase()]: n * E18 });
    const inRif = (usd: bigint) => (usd * 1_000_000n * 10n ** 30n) / PACTP;
    // 2,000 USD₮0 beside 10,000 RIF (≈ $485): RIF is under half, so the sell is taken.
    const under = fakeChain({ solverBal: bal(2_000n, 10_000n) });
    const a = strategy(under.chain, {}, 99_750_000n, half).rd;
    const target = (10_000n * E18 + inRif(2_000n)) / 2n;
    expect(await a.rifPosition()).toMatchObject({ target, position: 10_000n * E18, room: target - 10_000n * E18 });
    expect(await a.consider(sell())).toMatchObject({ status: "pending", paid: 99_600_000n });
    await a.readFloats();
    expect(a.health()).toMatchObject({ rifTargetMode: { on: true, source: "REDEEM_RIF_SHARE_BPS", targetShare: "50%", buildingWithUsdrifSells: true } });
    // 2,000 USD₮0 beside 50,000 RIF (≈ $2,420): RIF is over half, the sell is left and not quoted.
    const over = fakeChain({ solverBal: bal(2_000n, 50_000n) });
    const b = strategy(over.chain, {}, 99_750_000n, half).rd;
    expect(await b.consider(sell())).toMatchObject({ status: "skipped" });
    expect(await b.quote(100n * E18, GAS_PRICE)).toMatchObject({ ok: false });
    // …until the operator tops the USD₮0 up: the same RIF is under half of the larger float again.
    const topped = fakeChain({ solverBal: bal(5_000n, 50_000n) });
    expect(await strategy(topped.chain, {}, 99_750_000n, half).rd.consider(sell())).toMatchObject({ status: "pending" });
    // The operator's share replaces a run-time amount, and the other way round.
    const state: RedeemState = {};
    const rd = new RedeemFiller(on, over.chain, new Guard(on.gas), new GasRatios(on.gas.defaultReceiptRatioPpm), () => {}, state, () => {}, { altGross: async () => 99_750_000n, rbtcToUsd6 });
    rd.setRifTarget({ shareBps: 5_000n });
    expect([rd.rifMode(), state]).toEqual([{ kind: "share", bps: 5_000n, source: "admin" }, { rifShareBps: "5000" }]);
    rd.setRifTarget({ rif: 7n });
    expect(state).toEqual({ rifTarget: "7" });
  });
});
