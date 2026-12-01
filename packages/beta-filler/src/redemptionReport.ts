import { decodeAbiParameters, toEventSelector, type Hex } from "viem";

import { fillRoute, type FillRoute } from "./fillRoute";

/**
 * The PURE half of the redemption-backed fills report (task 32 Part 1 C; the IO half — log
 * and receipt reads — is e2e/redemption-report.ts). Everything here is derived from chain
 * data handed in: Settlement `OrderFilled` events, each fill tx's receipt logs, and MoC's
 * `TPRedeemed` / `OperationError` queue events. No database, no filler state.
 */

export const T_ORDER_FILLED = toEventSelector("OrderFilled(bytes32,address,address)");
export const T_TRANSFER = toEventSelector("Transfer(address,address,uint256)");
export const T_REDEMPTION_INITIATED = toEventSelector("RedemptionInitiated(uint256,uint256,uint256,uint256)");
export const T_MINT_INITIATED = toEventSelector("MintInitiated(uint256,uint256,uint256,uint256)");
export const T_TP_REDEEMED = toEventSelector("TPRedeemed(address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,address,uint256)");
export const T_TP_MINTED = toEventSelector("TPMinted(address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,address,uint256)");
export const T_OPERATION_ERROR = toEventSelector("OperationError(uint256,bytes4,string)");
export const T_OPERATION_QUEUED = toEventSelector("OperationQueued(address,uint256,uint8)");
/** `OperType.mintTP` in the MoC queue. */
const OPER_MINT_TP = 3;

export interface ChainLog {
  address: string;
  topics: readonly Hex[];
  data: Hex;
  transactionHash: Hex;
}

export interface ReportContext {
  usdrif: string;
  usdt0: string;
  /** RIF: a RIF buy / sell the redeem solver refilled by a same-tx redemption / mint is a `buy-rif` / `sell-rif` row. */
  rif?: string;
  mocQueue: string;
  operator: string;
  redeemSolvers: string[];
  routeSolvers: string[];
  /** Makers whose fills are listed, never counted (ours: deployer, operator, solvers, EXCLUDE). */
  exclude: Set<string>;
  /** Fills before this (unix s) are listed, never counted: the published-caps date. */
  countFromS: number;
  countFromLabel: string;
  /** SPOT_MAX_TICKET_USD, 6 dec: the EOA's spot / inventory split (fillRoute.ts). */
  spotMaxUsd6: bigint;
}

export interface ReportRow {
  time: string;
  block: bigint;
  fillTx: Hex;
  orderHash: Hex;
  maker: string;
  filler: string;
  /**
   * `sell-usdrif`: the maker sold USDRIF, for USD₮0 or any other token (the redemption side);
   * `buy-usdrif`: the maker bought USDRIF, with USD₮0 or any other token (the MINT side);
   * `buy-rif`: a RIF buy paid from the redeem solver's RIF and refilled by redeeming USDRIF
   * in the same tx; `sell-rif`: a RIF sell to the redeem solver whose RIF it minted to USDRIF
   * in the same tx (both reported apart — the maker neither sold nor bought USDRIF).
   */
  side: "sell-usdrif" | "buy-usdrif" | "buy-rif" | "sell-rif";
  /** USDRIF sold / bought; for `buy-rif` / `sell-rif`, the USDRIF the fill redeemed / minted (the op's qTP). */
  usdrif: bigint;
  /** USD₮0 paid or received by the maker; 0 when the other side was another token. */
  usdt0: bigint;
  route: FillRoute;
  opId?: bigint;
  opStatus?: "executed" | "failed (refunded)" | "queued";
  execTx?: Hex;
  rifReceived?: bigint;
  counted: string;
}

export interface OpOutcomes {
  executed: Map<bigint, { tx: Hex; qAC: bigint }>;
  failed: Set<bigint>;
}

const lc = (a: string) => a.toLowerCase();
const addrOf = (t: Hex) => lc(`0x${t.slice(26)}`);

/**
 * The redeem solvers' MoC outcomes: `TPRedeemed` / `TPMinted` (sender = a redeem solver) →
 * the op's RIF (delivered / spent) + exec tx; `OperationError` → failed (refunded).
 */
export function opOutcomes(tpRedeemed: readonly ChainLog[], opErrors: readonly ChainLog[], redeemSolvers: readonly string[]): OpOutcomes {
  const executed = new Map<bigint, { tx: Hex; qAC: bigint }>();
  const failed = new Set<bigint>();
  for (const l of tpRedeemed) {
    if ((l.topics[0] !== T_TP_REDEEMED && l.topics[0] !== T_TP_MINTED) || !redeemSolvers.includes(addrOf(l.topics[2]!))) continue;
    const [, qAC, , , , , , operId] = decodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }],
      l.data,
    );
    executed.set(operId as bigint, { tx: l.transactionHash, qAC: qAC as bigint });
  }
  for (const l of opErrors) {
    if (l.topics[0] !== T_OPERATION_ERROR) continue;
    const [operId] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes4" }, { type: "string" }], l.data);
    failed.add(operId as bigint);
  }
  return { executed, failed };
}

/**
 * The rows of ONE fill tx: each `OrderFilled` in it whose maker sold USDRIF (for anything),
 * bought USDRIF with USD₮0, or bought RIF through the redeem solver's same-tx redemption
 * (amounts from the maker's own `Transfer`s in the receipt — `OrderFilled` carries none).
 * Two orders of the SAME maker in one tx (a batch) would share those sums; the beta never
 * batches a maker's orders.
 */
export function fillRows(fills: readonly ChainLog[], receipt: { logs: readonly ChainLog[]; from: string; blockNumber: bigint }, time: number, ctx: ReportContext, ops: OpOutcomes): ReportRow[] {
  const logs = receipt.logs;
  const initiated = logs.find((l) => ctx.redeemSolvers.includes(lc(l.address)) && l.topics[0] === T_REDEMPTION_INITIATED);
  const mintInit = logs.find((l) => ctx.redeemSolvers.includes(lc(l.address)) && l.topics[0] === T_MINT_INITIATED);
  const ours = [ctx.operator, ...ctx.redeemSolvers].includes(lc(receipt.from));
  const minted = ours && logs.some((l) => lc(l.address) === ctx.mocQueue && l.topics[0] === T_OPERATION_QUEUED && Number(decodeAbiParameters([{ type: "uint256" }, { type: "uint8" }], l.data)[1]) === OPER_MINT_TP);
  const rows: ReportRow[] = [];
  for (const ev of fills) {
    if (ev.topics[0] !== T_ORDER_FILLED) continue;
    const maker = addrOf(ev.topics[2]!);
    const filler = addrOf(ev.topics[3]!);
    const sum = (token: string, dir: "from" | "to") =>
      logs.filter((l) => lc(l.address) === token && l.topics[0] === T_TRANSFER && addrOf(l.topics[dir === "from" ? 1 : 2]!) === maker).reduce((a, l) => a + BigInt(l.data), 0n);
    const [rifIn, rifOut, usdIn, usdOut] = [sum(ctx.usdrif, "from"), sum(ctx.usdrif, "to"), sum(ctx.usdt0, "from"), sum(ctx.usdt0, "to")];
    const by = ctx.redeemSolvers.includes(filler) ? "redeem" : ctx.routeSolvers.includes(filler) ? "route" : filler === lc(ctx.operator) ? "eoa" : "external";
    let side: ReportRow["side"];
    if (rifIn > 0n) side = "sell-usdrif";
    else if (rifOut > 0n) side = "buy-usdrif";
    else if (ctx.rif && by === "redeem" && initiated && sum(lc(ctx.rif), "to") > 0n) side = "buy-rif";
    else if (ctx.rif && by === "redeem" && mintInit && sum(lc(ctx.rif), "from") > 0n) side = "sell-rif";
    else continue; // none of the four
    // A RIF buy / sell redeemed / minted what the solver turned the maker's token into: the event's qTP.
    const qTPof = (l: ChainLog) => decodeAbiParameters([{ type: "uint256" }], l.data)[0] as bigint;
    const usdrif = side === "sell-usdrif" ? rifIn : side === "buy-usdrif" ? rifOut : qTPof(side === "buy-rif" ? initiated! : mintInit!);
    const usdt0 = side === "sell-usdrif" || side === "sell-rif" ? usdOut : usdIn;
    const redeemed = (side === "sell-usdrif" || side === "buy-rif") && !!initiated;
    const mintedHere = (side === "buy-usdrif" || side === "sell-rif") && (minted || !!mintInit);
    const route = fillRoute({ by, redeemed, minted: mintedHere, usd6: usdt0, spotMaxUsd6: ctx.spotMaxUsd6 });
    const row: ReportRow = { time: new Date(time * 1000).toISOString(), block: receipt.blockNumber, fillTx: ev.transactionHash, orderHash: ev.topics[1]!, maker, filler, side, usdrif, usdt0, route, counted: "yes" };
    const op = redeemed ? initiated : mintedHere ? mintInit : undefined;
    if (op) {
      const opId = BigInt(op.topics[1]!);
      const ex = ops.executed.get(opId);
      row.opId = opId;
      row.opStatus = ex ? "executed" : ops.failed.has(opId) ? "failed (refunded)" : "queued";
      if (ex) {
        row.execTx = ex.tx;
        if (redeemed) row.rifReceived = ex.qAC;
      }
    }
    if (ctx.exclude.has(maker)) row.counted = "no: our own address";
    else if (time < ctx.countFromS) row.counted = `no: before ${ctx.countFromLabel} (caps published)`;
    rows.push(row);
  }
  return rows;
}

export function reportTotals(rows: readonly ReportRow[]) {
  const counted = rows.filter((r) => r.counted === "yes");
  const sum = (rs: readonly ReportRow[], k: "usdrif" | "usdt0") => rs.reduce((a, r) => a + r[k], 0n);
  const red = counted.filter((r) => r.side === "sell-usdrif" && r.route === "redemption");
  const sells = counted.filter((r) => r.side === "sell-usdrif");
  const mint = counted.filter((r) => r.side === "buy-usdrif");
  const mintedInTx = mint.filter((r) => r.route === "mint");
  const rifBuys = counted.filter((r) => r.side === "buy-rif");
  const rifSells = counted.filter((r) => r.side === "sell-rif");
  const byRoute = new Map<string, ReportRow[]>();
  for (const r of sells) byRoute.set(r.route, [...(byRoute.get(r.route) ?? []), r]);
  return {
    redemptionBacked: {
      usdrif: sum(red, "usdrif"),
      fills: red.length,
      makers: new Set(red.map((r) => r.maker)).size,
      rifReceived: red.reduce((a, r) => a + (r.rifReceived ?? 0n), 0n),
      opsQueued: red.filter((r) => r.opStatus === "queued").length,
      opsFailed: red.filter((r) => r.opStatus === "failed (refunded)").length,
    },
    usdrifSells: { usdrif: sum(sells, "usdrif"), fills: sells.length, byRoute: [...byRoute].map(([route, rs]) => ({ route, usdrif: sum(rs, "usdrif"), fills: rs.length })) },
    mintSide: { usdrif: sum(mint, "usdrif"), fills: mint.length, makers: new Set(mint.map((r) => r.maker)).size, mintedUsdrif: sum(mintedInTx, "usdrif"), mintedFills: mintedInTx.length },
    rifBuys: { usdrifRedeemed: sum(rifBuys, "usdrif"), fills: rifBuys.length, makers: new Set(rifBuys.map((r) => r.maker)).size },
    rifSells: { usdrifMinted: sum(rifSells, "usdrif"), fills: rifSells.length, makers: new Set(rifSells.map((r) => r.maker)).size },
    listedNotCounted: rows.length - counted.length,
  };
}

export const fmtFixed = (v: bigint, d: number) => {
  const s = v.toString().padStart(d + 1, "0");
  return `${s.slice(0, s.length - d)}.${s.slice(s.length - d, s.length - d + 6)}`;
};

export const REPORT_COLUMNS = ["time", "fill_tx", "maker", "side", "usdrif", "usdt0", "route", "moc_op_id", "op_status", "execution_tx", "rif_received", "counted", "filler", "order_hash"] as const;

const cells = (r: ReportRow) => [r.time, r.fillTx, r.maker, r.side, fmtFixed(r.usdrif, 18), fmtFixed(r.usdt0, 6), r.route, r.opId?.toString() ?? "", r.opStatus ?? "", r.execTx ?? "", r.rifReceived !== undefined ? fmtFixed(r.rifReceived, 18) : "", r.counted, r.filler, r.orderHash];

/** The report: the totals on top, then one row per fill. */
export function renderReport(rows: readonly ReportRow[], head0: string, ctx: ReportContext & { deployer: string; extraExcluded: boolean }, format: "csv" | "md" | "json"): string {
  const t = reportTotals(rows);
  const f18 = (v: bigint) => fmtFixed(v, 18);
  const head = [
    head0,
    `REDEMPTION-BACKED (counted): ${f18(t.redemptionBacked.usdrif)} USDRIF in ${t.redemptionBacked.fills} fill(s) from ${t.redemptionBacked.makers} independent maker(s); RIF received ${f18(t.redemptionBacked.rifReceived)}; ops still queued ${t.redemptionBacked.opsQueued}, failed (refunded) ${t.redemptionBacked.opsFailed}.`,
    `All counted USDRIF sells: ${f18(t.usdrifSells.usdrif)} USDRIF in ${t.usdrifSells.fills} fill(s); by route: ${t.usdrifSells.byRoute.map((x) => `${x.route} ${f18(x.usdrif)} (${x.fills})`).join(", ") || "none"}.`,
    `MINT SIDE (makers buying USDRIF, reported separately, counted): ${f18(t.mintSide.usdrif)} USDRIF in ${t.mintSide.fills} fill(s) from ${t.mintSide.makers} maker(s); of which refilled by a same-tx mint: ${f18(t.mintSide.mintedUsdrif)} USDRIF in ${t.mintSide.mintedFills} fill(s).`,
    `RIF BUYS refilled by a same-tx redemption (reported separately, not in the USDRIF-sold total): ${f18(t.rifBuys.usdrifRedeemed)} USDRIF redeemed in ${t.rifBuys.fills} fill(s) from ${t.rifBuys.makers} maker(s).`,
    `RIF SELLS minted in the same tx (reported separately, not in the mint-side total): ${f18(t.rifSells.usdrifMinted)} USDRIF minted in ${t.rifSells.fills} fill(s) from ${t.rifSells.makers} maker(s).`,
    `Not counted (listed below): ${t.listedNotCounted} fill(s). Our own addresses (deployer ${ctx.deployer}, operator ${lc(ctx.operator)}, the solvers${ctx.extraExcluded ? ", EXCLUDE" : ""}), and fills before ${ctx.countFromLabel}, the day the beta caps were published ($1k per order and per open wallet, $25k in total): earlier fills ran under no published limit, so they are listed and never totalled.`,
    `Redeem solvers: ${ctx.redeemSolvers.join(", ") || "(none configured: no fill can be redemption-backed)"}. Route rule: beta-filler src/fillRoute.ts, the same one the filler stamps on its own fills log.`,
  ];
  if (format === "json") return JSON.stringify({ summary: head, totals: t, rows }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
  if (format === "md") return [...head.map((h) => `> ${h}`), "", `| ${REPORT_COLUMNS.join(" | ")} |`, `| ${REPORT_COLUMNS.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${cells(r).join(" | ")} |`)].join("\n") + "\n";
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [...head.map((h) => `# ${h}`), REPORT_COLUMNS.join(","), ...rows.map((r) => cells(r).map(q).join(","))].join("\n") + "\n";
}
