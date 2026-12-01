/**
 * The chain-only redemption report (task 32 C, src/redemptionReport.ts + e2e/redemption-report.ts):
 * rows from `OrderFilled` + the fill receipt's Transfers + the solver's RedemptionInitiated,
 * MoC outcomes from TPRedeemed / OperationError, exclusions and the caps date, totals on top.
 */
import { encodeAbiParameters, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { fillRows, opOutcomes, renderReport, reportTotals, T_MINT_INITIATED, T_OPERATION_ERROR, T_ORDER_FILLED, T_REDEMPTION_INITIATED, T_TP_MINTED, T_TP_REDEEMED, T_TRANSFER, type ChainLog, type ReportContext } from "../src/redemptionReport";

const E18 = 10n ** 18n;
const USDRIF = "0x3a15461d8ae0f0fb5fa2629e9da7d66a794a6e37";
const USDT0 = "0x779ded0c9e1022225f8e0630b35a9b54be713736";
const QUEUE = "0x47f5014115d3bb29b20b5168ee75050d6f8c3bf1";
const SETTLEMENT = "0xe6edbb5c49fb4cfb313476e3b78e274d3584ddf5";
const OPERATOR = "0xcafe35944e3195d59b4a354ea23d60a0445c083a";
const SOLVER = "0x000000000000000000000000000000000000d1ed";
const ROUTE = "0x5987a4afe1b680dac657506b69c56b06ffe86cd1";
const RIF = "0x2acc95758f8b5f583470ba265eb685a8f45fc9d5";
const WRBTC = "0x542fda317318ebf1d3deaf76e0b632741a7e677d";
const ALICE = "0x00000000000000000000000000000000000a11ce";
const BOB = "0x0000000000000000000000000000000000000b0b";
const T = (a: string) => `0x${a.slice(2).padStart(64, "0")}` as Hex;
const u = (v: bigint) => encodeAbiParameters([{ type: "uint256" }], [v]);
const AFTER = Date.parse("2026-11-01T00:00:00Z") / 1000;

const ctx: ReportContext = {
  usdrif: USDRIF, usdt0: USDT0, mocQueue: QUEUE, operator: OPERATOR, redeemSolvers: [SOLVER], routeSolvers: [ROUTE],
  exclude: new Set([OPERATOR, SOLVER, ROUTE, "0x00001d4754680958e7f8fe42d60842ebde4cb30d"]),
  countFromS: Date.parse("2026-10-22T00:00:00Z") / 1000, countFromLabel: "2026-10-22", spotMaxUsd6: 100_000_000n,
};
const ctxRif: ReportContext = { ...ctx, rif: RIF };

function fillTx(tx: Hex, maker: string, filler: string, usdrif: bigint, usdt0: bigint, opts: { redeemOp?: bigint; buy?: boolean } = {}) {
  const fill: ChainLog = { address: SETTLEMENT, topics: [T_ORDER_FILLED, ("0x" + "77".repeat(32)) as Hex, T(maker), T(filler)], data: "0x", transactionHash: tx };
  const logs: ChainLog[] = opts.buy
    ? [
        { address: USDT0, topics: [T_TRANSFER, T(maker), T(filler)], data: u(usdt0), transactionHash: tx },
        { address: USDRIF, topics: [T_TRANSFER, T(filler), T(maker)], data: u(usdrif), transactionHash: tx },
      ]
    : [
        { address: USDRIF, topics: [T_TRANSFER, T(maker), T(filler)], data: u(usdrif), transactionHash: tx },
        { address: USDT0, topics: [T_TRANSFER, T(filler), T(maker)], data: u(usdt0), transactionHash: tx },
      ];
  if (opts.redeemOp !== undefined) logs.push({ address: SOLVER, topics: [T_REDEMPTION_INITIATED, u(opts.redeemOp)], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [usdrif, 1n, 8_921_330_736_000n]), transactionHash: tx });
  return { fills: [fill], receipt: { logs: [...logs, fill], from: OPERATOR, blockNumber: 9_500_000n } };
}

const tpRedeemed = (opId: bigint, qAC: bigint, sender = SOLVER): ChainLog => ({
  address: QUEUE,
  topics: [T_TP_REDEEMED, T(USDRIF), T(sender), T(sender)],
  data: encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }],
    [100n * E18, qAC, 0n, 0n, 0n, 0n, "0x0000000000000000000000000000000000000000", opId],
  ),
  transactionHash: ("0x" + "e1".repeat(32)) as Hex,
});

describe("redemption report rows (chain data only)", () => {
  const ops = opOutcomes([tpRedeemed(2678n, 2059n * E18), tpRedeemed(2700n, 5n * E18, BOB)], [{ address: QUEUE, topics: [T_OPERATION_ERROR], data: encodeAbiParameters([{ type: "uint256" }, { type: "bytes4" }, { type: "string" }], [2679n, "0x12345678", "qACmin"]), transactionHash: "0x00" }], [SOLVER]);

  it("TPRedeemed by OUR solver → executed with its RIF + exec tx; another sender's ignored; OperationError → failed", () => {
    expect(ops.executed.get(2678n)).toEqual({ tx: "0x" + "e1".repeat(32), qAC: 2059n * E18 });
    expect(ops.executed.has(2700n)).toBe(false);
    expect(ops.failed.has(2679n)).toBe(true);
  });

  it("a redeem-solver fill with RedemptionInitiated in its own tx is `redemption`, with opId, exec tx and RIF", () => {
    const f = fillTx(("0x" + "01".repeat(32)) as Hex, ALICE, SOLVER, 100n * E18, 99_600_000n, { redeemOp: 2678n });
    const [r] = fillRows(f.fills, f.receipt, AFTER, ctx, ops);
    expect(r).toMatchObject({ side: "sell-usdrif", usdrif: 100n * E18, usdt0: 99_600_000n, route: "redemption", opId: 2678n, opStatus: "executed", rifReceived: 2059n * E18, counted: "yes", maker: ALICE, filler: SOLVER });
    const g = fillTx(("0x" + "02".repeat(32)) as Hex, BOB, SOLVER, 50n * E18, 49_800_000n, { redeemOp: 2679n });
    expect(fillRows(g.fills, g.receipt, AFTER, ctx, ops)[0]).toMatchObject({ route: "redemption", opStatus: "failed (refunded)" });
    const h = fillTx(("0x" + "03".repeat(32)) as Hex, BOB, SOLVER, 50n * E18, 49_800_000n, { redeemOp: 2690n });
    expect(fillRows(h.fills, h.receipt, AFTER, ctx, ops)[0]).toMatchObject({ opStatus: "queued" });
  });

  it("routes by filler: AggregatorFillSolver → dex; the operator EOA → spot up to SPOT_MAX_USD, inventory-eoa above; else external", () => {
    const row = (filler: string, usdt0: bigint) => {
      const f = fillTx(("0x" + "04".repeat(32)) as Hex, ALICE, filler, usdt0 * 10n ** 12n, usdt0);
      return fillRows(f.fills, f.receipt, AFTER, ctx, ops)[0]!.route;
    };
    expect(row(ROUTE, 20_000_000n)).toBe("dex");
    expect(row(OPERATOR, 100_000_000n)).toBe("spot");
    expect(row(OPERATOR, 100_000_001n)).toBe("inventory-eoa");
    expect(row("0x00000000000000000000000000000000000f00d1", 20_000_000n)).toBe("external");
  });

  it("our own makers and fills before the caps date are listed, not counted; the mint side is totalled apart", () => {
    const a = fillTx(("0x" + "05".repeat(32)) as Hex, ALICE, SOLVER, 100n * E18, 99_600_000n, { redeemOp: 2678n });
    const b = fillTx(("0x" + "06".repeat(32)) as Hex, OPERATOR, ROUTE, 10n * E18, 9_900_000n);
    const c = fillTx(("0x" + "07".repeat(32)) as Hex, BOB, SOLVER, 30n * E18, 29_900_000n, { redeemOp: 2678n });
    const d = fillTx(("0x" + "08".repeat(32)) as Hex, BOB, ROUTE, 40n * E18, 40_100_000n, { buy: true });
    const e = fillTx(("0x" + "09".repeat(32)) as Hex, ALICE, SOLVER, 20n * E18, 19_950_000n, { redeemOp: 2678n });
    const rows = [
      ...fillRows(a.fills, a.receipt, AFTER, ctx, ops),
      ...fillRows(b.fills, b.receipt, AFTER, ctx, ops),
      ...fillRows(c.fills, c.receipt, Date.parse("2026-10-15T00:00:00Z") / 1000, ctx, ops),
      ...fillRows(d.fills, d.receipt, AFTER, ctx, ops),
      ...fillRows(e.fills, e.receipt, AFTER, ctx, ops),
    ];
    expect(rows.map((r) => r.counted)).toEqual(["yes", "no: our own address", "no: before 2026-10-22 (caps published)", "yes", "yes"]);
    const t = reportTotals(rows);
    expect(t.redemptionBacked).toMatchObject({ usdrif: 120n * E18, fills: 2, makers: 1 });
    expect(t.mintSide).toMatchObject({ usdrif: 40n * E18, fills: 1, makers: 1 });
    expect(t.listedNotCounted).toBe(2);
    const csv = renderReport(rows, "head", { ...ctx, deployer: "0x00001d47", extraExcluded: false }, "csv");
    const lines = csv.trim().split("\n");
    // Totals at the top, then the header, then one row per fill.
    expect(lines[1]).toMatch(/^# REDEMPTION-BACKED \(counted\): 120\.000000 USDRIF in 2 fill\(s\) from 1 independent maker/);
    expect(lines[3]).toMatch(/^# MINT SIDE/);
    expect(lines[4]).toMatch(/^# RIF BUYS refilled by a same-tx redemption/);
    expect(lines[5]).toMatch(/^# RIF SELLS minted in the same tx/);
    expect(lines[6]).toMatch(/2026-10-22, the day the beta caps were published/);
    expect(lines[8]).toBe("time,fill_tx,maker,side,usdrif,usdt0,route,moc_op_id,op_status,execution_tx,rif_received,counted,filler,order_hash");
    expect(lines).toHaveLength(9 + rows.length);
  });

  it("a USDRIF sell paid in another token (swap-funded) is still `sell-usdrif`, redemption-backed; usdt0 0", () => {
    const tx = ("0x" + "0b".repeat(32)) as Hex;
    const fill: ChainLog = { address: SETTLEMENT, topics: [T_ORDER_FILLED, ("0x" + "77".repeat(32)) as Hex, T(ALICE), T(SOLVER)], data: "0x", transactionHash: tx };
    const logs: ChainLog[] = [
      { address: USDRIF, topics: [T_TRANSFER, T(ALICE), T(SOLVER)], data: u(100n * E18), transactionHash: tx },
      { address: WRBTC, topics: [T_TRANSFER, T(SOLVER), T(ALICE)], data: u(10n ** 15n), transactionHash: tx },
      { address: SOLVER, topics: [T_REDEMPTION_INITIATED, u(2678n)], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [100n * E18, 1n, 1n]), transactionHash: tx },
      fill,
    ];
    expect(fillRows([fill], { logs, from: OPERATOR, blockNumber: 1n }, AFTER, ctxRif, ops)[0]).toMatchObject({ side: "sell-usdrif", usdrif: 100n * E18, usdt0: 0n, route: "redemption", opId: 2678n });
  });

  it("a RIF buy the redeem solver refilled in the same tx is `buy-rif`: the redeemed USDRIF, totalled apart from USDRIF sold", () => {
    const tx = ("0x" + "0c".repeat(32)) as Hex;
    const fill: ChainLog = { address: SETTLEMENT, topics: [T_ORDER_FILLED, ("0x" + "77".repeat(32)) as Hex, T(ALICE), T(SOLVER)], data: "0x", transactionHash: tx };
    const logs: ChainLog[] = [
      { address: USDT0, topics: [T_TRANSFER, T(ALICE), T(SOLVER)], data: u(200_000_000n), transactionHash: tx },
      { address: RIF, topics: [T_TRANSFER, T(SOLVER), T(ALICE)], data: u(4_000n * E18), transactionHash: tx },
      { address: SOLVER, topics: [T_REDEMPTION_INITIATED, u(2690n)], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [199n * E18, 1n, 1n]), transactionHash: tx },
      fill,
    ];
    const rows = fillRows([fill], { logs, from: OPERATOR, blockNumber: 1n }, AFTER, ctxRif, ops);
    expect(rows[0]).toMatchObject({ side: "buy-rif", usdrif: 199n * E18, usdt0: 200_000_000n, route: "redemption", opId: 2690n, opStatus: "queued" });
    const t = reportTotals(rows);
    expect(t.rifBuys).toEqual({ usdrifRedeemed: 199n * E18, fills: 1, makers: 1 });
    expect(t.redemptionBacked.fills).toBe(0);
    // Without `rif` in the context (an older caller) it has no row, as before.
    expect(fillRows([fill], { logs, from: OPERATOR, blockNumber: 1n }, AFTER, ctx, ops)).toEqual([]);
  });

  it("a fill that is not USDRIF ⇄ USD₮0 has no row", () => {
    const tx = ("0x" + "0a".repeat(32)) as Hex;
    const fill: ChainLog = { address: SETTLEMENT, topics: [T_ORDER_FILLED, ("0x" + "77".repeat(32)) as Hex, T(ALICE), T(ROUTE)], data: "0x", transactionHash: tx };
    expect(fillRows([fill], { logs: [fill], from: OPERATOR, blockNumber: 1n }, AFTER, ctx, ops)).toEqual([]);
  });

  describe("mint-backed fills (the redeem solver's MintInitiated in the fill tx)", () => {
    const mintLog = (tx: Hex, opId: bigint, qTP: bigint): ChainLog => ({ address: SOLVER, topics: [T_MINT_INITIATED, u(opId)], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [qTP, 2_000n * E18, 1n]), transactionHash: tx });
    const tpMinted = (opId: bigint): ChainLog => ({
      address: QUEUE,
      topics: [T_TP_MINTED, T(USDRIF), T(SOLVER), T(SOLVER)],
      data: encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }],
        [96n * E18, 1_981n * E18, 0n, 0n, 0n, 0n, "0x0000000000000000000000000000000000000000", opId],
      ),
      transactionHash: ("0x" + "e2".repeat(32)) as Hex,
    });
    const mops = opOutcomes([tpMinted(2800n)], [], [SOLVER]);
    const tx = (b: string) => ("0x" + b.repeat(32)) as Hex;
    const fillOf = (h: Hex): ChainLog => ({ address: SETTLEMENT, topics: [T_ORDER_FILLED, ("0x" + "77".repeat(32)) as Hex, T(ALICE), T(SOLVER)], data: "0x", transactionHash: h });

    it("a RIF sell minted in the same tx is `sell-rif`, route `mint`, the minted qTP, totalled apart", () => {
      const h = tx("0c");
      const logs: ChainLog[] = [
        { address: RIF, topics: [T_TRANSFER, T(ALICE), T(SOLVER)], data: u(2_000n * E18), transactionHash: h },
        { address: USDT0, topics: [T_TRANSFER, T(SOLVER), T(ALICE)], data: u(95_000_000n), transactionHash: h },
        mintLog(h, 2800n, 96n * E18),
        fillOf(h),
      ];
      const rows = fillRows([fillOf(h)], { logs, from: OPERATOR, blockNumber: 1n }, AFTER, ctxRif, mops);
      expect(rows[0]).toMatchObject({ side: "sell-rif", usdrif: 96n * E18, usdt0: 95_000_000n, route: "mint", opId: 2800n, opStatus: "executed", execTx: "0x" + "e2".repeat(32) });
      expect(rows[0]!.rifReceived).toBeUndefined();
      expect(reportTotals(rows)).toMatchObject({ rifSells: { usdrifMinted: 96n * E18, fills: 1, makers: 1 }, mintSide: { fills: 0 } });
    });

    it("a USDRIF buy paid in RIF and refilled by a same-tx mint is `buy-usdrif`, route `mint`", () => {
      const h = tx("0d");
      const logs: ChainLog[] = [
        { address: RIF, topics: [T_TRANSFER, T(ALICE), T(SOLVER)], data: u(2_000n * E18), transactionHash: h },
        { address: USDRIF, topics: [T_TRANSFER, T(SOLVER), T(ALICE)], data: u(95n * E18), transactionHash: h },
        mintLog(h, 2801n, 95n * E18),
        fillOf(h),
      ];
      const rows = fillRows([fillOf(h)], { logs, from: OPERATOR, blockNumber: 1n }, AFTER, ctxRif, mops);
      expect(rows[0]).toMatchObject({ side: "buy-usdrif", usdrif: 95n * E18, usdt0: 0n, route: "mint", opId: 2801n, opStatus: "queued" });
      expect(reportTotals(rows).mintSide).toMatchObject({ usdrif: 95n * E18, fills: 1, mintedUsdrif: 95n * E18, mintedFills: 1 });
    });
  });
});
