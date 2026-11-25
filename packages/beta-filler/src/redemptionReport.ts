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
export const T_TP_REDEEMED = toEventSelector("TPRedeemed(address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,address,uint256)");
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
  /** `sell-usdrif`: the maker sold USDRIF (the redemption side); `buy-usdrif`: the MINT side. */
  side: "sell-usdrif" | "buy-usdrif";
  usdrif: bigint;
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

/** The redeem solvers' MoC outcomes: `TPRedeemed` (sender = a redeem solver) → RIF + exec tx; `OperationError` → failed (refunded). */
export function opOutcomes(tpRedeemed: readonly ChainLog[], opErrors: readonly ChainLog[], redeemSolvers: readonly string[]): OpOutcomes {
  const executed = new Map<bigint, { tx: Hex; qAC: bigint }>();
  const failed = new Set<bigint>();
  for (const l of tpRedeemed) {
    if (l.topics[0] !== T_TP_REDEEMED || !redeemSolvers.includes(addrOf(l.topics[2]!))) continue;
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
 * The rows of ONE fill tx: each `OrderFilled` in it whose maker traded USDRIF against USD₮0
 * (amounts from the maker's own `Transfer`s in the receipt — `OrderFilled` carries none).
 * Two orders of the SAME maker in one tx (a batch) would share those sums; the beta never
 * batches a maker's orders.
 */
export function fillRows(fills: readonly ChainLog[], receipt: { logs: readonly ChainLog[]; from: string; blockNumber: bigint }, time: number, ctx: ReportContext, ops: OpOutcomes): ReportRow[] {
  const logs = receipt.logs;
  const initiated = logs.find((l) => ctx.redeemSolvers.includes(lc(l.address)) && l.topics[0] === T_REDEMPTION_INITIATED);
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
    let side: ReportRow["side"];
    if (rifIn > 0n && usdOut > 0n) side = "sell-usdrif";
    else if (usdIn > 0n && rifOut > 0n) side = "buy-usdrif";
    else continue; // not a USDRIF ⇄ USD₮0 fill
    const usdrif = side === "sell-usdrif" ? rifIn : rifOut;
    const usdt0 = side === "sell-usdrif" ? usdOut : usdIn;
    const by = ctx.redeemSolvers.includes(filler) ? "redeem" : ctx.routeSolvers.includes(filler) ? "route" : filler === lc(ctx.operator) ? "eoa" : "external";
    const redeemed = side === "sell-usdrif" && !!initiated;
    const route = fillRoute({ by, redeemed, minted: side === "buy-usdrif" && minted, usd6: usdt0, spotMaxUsd6: ctx.spotMaxUsd6 });
    const row: ReportRow = { time: new Date(time * 1000).toISOString(), block: receipt.blockNumber, fillTx: ev.transactionHash, orderHash: ev.topics[1]!, maker, filler, side, usdrif, usdt0, route, counted: "yes" };
    if (redeemed && initiated) {
      const opId = BigInt(initiated.topics[1]!);
      const ex = ops.executed.get(opId);
      row.opId = opId;
      row.opStatus = ex ? "executed" : ops.failed.has(opId) ? "failed (refunded)" : "queued";
      if (ex) {
        row.execTx = ex.tx;
        row.rifReceived = ex.qAC;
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
    mintSide: { usdrif: sum(mint, "usdrif"), fills: mint.length, makers: new Set(mint.map((r) => r.maker)).size },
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
    `MINT SIDE (makers buying USDRIF, reported separately, counted): ${f18(t.mintSide.usdrif)} USDRIF in ${t.mintSide.fills} fill(s) from ${t.mintSide.makers} maker(s).`,
    `Not counted (listed below): ${t.listedNotCounted} fill(s). Our own addresses (deployer ${ctx.deployer}, operator ${lc(ctx.operator)}, the solvers${ctx.extraExcluded ? ", EXCLUDE" : ""}), and fills before ${ctx.countFromLabel}, the day the beta caps were published ($1k per order and per open wallet, $25k in total): earlier fills ran under no published limit, so they are listed and never totalled.`,
    `Redeem solvers: ${ctx.redeemSolvers.join(", ") || "(none configured: no fill can be redemption-backed)"}. Route rule: beta-filler src/fillRoute.ts, the same one the filler stamps on its own fills log.`,
  ];
  if (format === "json") return JSON.stringify({ summary: head, totals: t, rows }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
  if (format === "md") return [...head.map((h) => `> ${h}`), "", `| ${REPORT_COLUMNS.join(" | ")} |`, `| ${REPORT_COLUMNS.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${cells(r).join(" | ")} |`)].join("\n") + "\n";
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return [...head.map((h) => `# ${h}`), REPORT_COLUMNS.join(","), ...rows.map((r) => cells(r).map(q).join(","))].join("\n") + "\n";
}
