/**
 * REDEMPTION-BACKED FILLS REPORT (task 32 Part 1 C; grant thread #1 / #43) — built from
 * CHAIN DATA ONLY (read-only, sends nothing; never reads the filler's database):
 *
 *   npx tsx e2e/redemption-report.ts                      # CSV to stdout, totals on top
 *   FORMAT=md OUT=report.md npx tsx e2e/redemption-report.ts
 *   REDEEM_SOLVERS=0x… EXCLUDE=0x…,0x… npx tsx e2e/redemption-report.ts
 *
 * Sources (all on-chain events and receipts; the logic is src/redemptionReport.ts):
 *   • Settlement `OrderFilled(orderHash, maker, solver)` — every fill of the live beta core;
 *   • each fill tx's RECEIPT — the USDRIF / USD₮0 `Transfer`s to and from the maker (the
 *     amounts: `OrderFilled` carries none), the redeem solver's `RedemptionInitiated(opId,
 *     qTP, qACmin, execFee)` when the fill redeemed in the same tx, its `MintInitiated(opId,
 *     qTP, qACmax, execFee)` when it minted, any other MoC `mintTP` enqueue by us;
 *   • MoC queue `TPRedeemed` / `TPMinted(tp, sender, recipient, qTP, qAC, …, operId)` with
 *     sender = a redeem solver — the RIF each op delivered / spent, and its execution tx — and
 *     `OperationError` (a failed op: MoC refunds the USDRIF; the fill stays listed, the op
 *     is marked failed).
 * Logs come from Blockscout's `logs/getLogs` API (`LOGS=blockscout`, the default: the
 * public Rootstock node serves no eth_getLogs) or any RPC's `eth_getLogs` (`LOGS=rpc`,
 * `LOG_CHUNK` blocks per call: 100 on a free dRPC plan). Receipts come from `RPC_URL`.
 *
 * One row per fill that moves USDRIF, or RIF through MoC in the same tx: time, fill tx, maker,
 * side (`sell-usdrif` = the maker sold USDRIF, the redemption side; `buy-usdrif` = the MINT
 * side; `buy-rif` / `sell-rif` = a RIF buy / sell the redeem solver redeemed / minted for;
 * the last three totalled separately),
 * USDRIF, USD₮0, route (src/fillRoute.ts — the SAME rule the filler stamps on its own fills
 * log: `redemption` / `mint` / `dex` / `spot` / `inventory-eoa` / `external`), MoC opId, op
 * status, execution tx, RIF received, counted (yes / why not).
 *
 * NOT COUNTED (listed, never totalled): fills whose maker is one of OUR addresses (the
 * deployer `0x00001d4754680958E7f8fe42D60842Ebde4Cb30D`, the operator
 * `0xcafe35944e3195d59b4a354Ea23D60a0445c083a`, the solvers, plus `EXCLUDE`: team and test
 * wallets) and fills before `COUNT_FROM` (default 2026-10-22, the day the beta caps were
 * published: $1k per order and per open wallet, $25k in total; earlier fills ran under no
 * published limit, so they are reported but not counted).
 *
 * Env: RPC_URL (default https://public-node.rsk.co), LOGS (blockscout|rpc), BLOCKSCOUT_API,
 * LOG_CHUNK (2000), FROM_BLOCK (9,300,000: before the 2026-10-09 deploy), TO_BLOCK (latest),
 * SETTLEMENT, REDEEM_SOLVERS (comma; the RootstockInventorySolver(s): none deployed yet),
 * ROUTE_SOLVERS (default: AggregatorFillSolver v1, v2, v3), OPERATOR, EXCLUDE, COUNT_FROM,
 * SPOT_MAX_USD (100: the filler's SPOT_MAX_TICKET_USD), FORMAT (csv|md|json), OUT.
 */
import { writeFileSync } from "node:fs";
import { createPublicClient, getAddress, http, type Address, type Hex, type Log } from "viem";

import { fillRows, opOutcomes, renderReport, T_OPERATION_ERROR, T_ORDER_FILLED, T_TP_MINTED, T_TP_REDEEMED, type ChainLog, type ReportContext, type ReportRow } from "../src/redemptionReport";

const env = process.env;
const RPC = env.RPC_URL ?? "https://public-node.rsk.co";
const pub = createPublicClient({ transport: http(RPC, { timeout: 30_000, retryCount: 3 }) });
const lc = (a: string) => a.toLowerCase();
const list = (v: string | undefined, d: string[] = []) => (v === undefined ? d : v.split(",").map((x) => x.trim()).filter(Boolean)).map((a) => lc(getAddress(a)));

const SETTLEMENT = lc(env.SETTLEMENT ?? "0xe6EDbb5c49Fb4CFb313476e3B78E274D3584ddf5");
const MOC_QUEUE = lc("0x47f5014115d3bb29B20b5168Ee75050D6f8c3Bf1");
const DEPLOYER = lc("0x00001d4754680958E7f8fe42D60842Ebde4Cb30D");
const OPERATOR = lc(env.OPERATOR ?? "0xcafe35944e3195d59b4a354Ea23D60a0445c083a");
const REDEEM_SOLVERS = list(env.REDEEM_SOLVERS);
const ROUTE_SOLVERS = list(env.ROUTE_SOLVERS, [
  "0x33ccAcb24DA5c7f335819Da877FC03E4bf62E287", // v1 (2026-10-09)
  "0x48dbdC43507767BD51ec0AF2cb9bfa5E35B332F1", // v2 (2026-10-12)
  "0x5987A4AFE1b680DAC657506B69C56b06FFe86cD1", // v3 (2026-10-15)
]);
const EXTRA = list(env.EXCLUDE);
const COUNT_FROM = env.COUNT_FROM ?? "2026-10-22";
const COUNT_FROM_S = Math.floor(Date.parse(`${COUNT_FROM}T00:00:00Z`) / 1000);
if (!Number.isFinite(COUNT_FROM_S)) throw new Error(`COUNT_FROM is not a date: ${COUNT_FROM}`);
const FROM_BLOCK = BigInt(env.FROM_BLOCK ?? "9300000");
const TO_BLOCK: bigint | "latest" = env.TO_BLOCK ? BigInt(env.TO_BLOCK) : "latest";
const FORMAT = (env.FORMAT ?? "csv") as "csv" | "md" | "json";

const ctx: ReportContext = {
  usdrif: lc("0x3A15461d8aE0F0Fb5Fa2629e9DA7D66A794a6e37"),
  usdt0: lc("0x779Ded0c9e1022225f8E0630b35a9b54bE713736"),
  rif: lc("0x2AcC95758f8b5F583470ba265EB685a8F45fC9D5"),
  mocQueue: MOC_QUEUE,
  operator: OPERATOR,
  redeemSolvers: REDEEM_SOLVERS,
  routeSolvers: ROUTE_SOLVERS,
  exclude: new Set([DEPLOYER, OPERATOR, ...REDEEM_SOLVERS, ...ROUTE_SOLVERS, ...EXTRA]),
  countFromS: COUNT_FROM_S,
  countFromLabel: COUNT_FROM,
  spotMaxUsd6: BigInt(Math.round(Number(env.SPOT_MAX_USD ?? "100") * 1e6)),
};

interface RawLog extends ChainLog {
  blockNumber: bigint;
  logIndex: number;
  timeStamp?: number;
}

/** Blockscout `module=logs&action=getLogs` (≤ 1000 per page; paged by block, deduplicated). */
async function blockscoutLogs(address: string, topics: (string | undefined)[], from: bigint, to: bigint | "latest"): Promise<RawLog[]> {
  const base = env.BLOCKSCOUT_API ?? "https://rootstock.blockscout.com/api";
  const out = new Map<string, RawLog>();
  let cursor = from;
  for (let page = 0; page < 1_000; page++) {
    const q = new URLSearchParams({ module: "logs", action: "getLogs", fromBlock: cursor.toString(), toBlock: to.toString(), address });
    topics.forEach((t, i) => {
      if (!t) return;
      q.set(`topic${i}`, t);
      if (i > 0) q.set(`topic0_${i}_opr`, "and");
    });
    const res = await fetch(`${base}?${q}`);
    if (!res.ok) throw new Error(`blockscout ${res.status} for ${q}`);
    const body = (await res.json()) as { message?: string; result: unknown };
    if (!Array.isArray(body.result) && body.message !== "No logs found") throw new Error(`blockscout: ${body.message ?? JSON.stringify(body).slice(0, 200)}`);
    const rows = Array.isArray(body.result) ? (body.result as Array<Record<string, string | string[] | null>>) : [];
    for (const r of rows) {
      const l: RawLog = {
        address: lc(r.address as string),
        topics: (r.topics as (string | null)[]).filter((t): t is string => !!t) as Hex[],
        data: ((r.data as string) || "0x") as Hex,
        blockNumber: BigInt(r.blockNumber as string),
        transactionHash: r.transactionHash as Hex,
        logIndex: Number(BigInt((r.logIndex as string) || "0")),
        timeStamp: Number(BigInt(r.timeStamp as string)),
      };
      out.set(`${l.transactionHash}:${l.logIndex}`, l);
    }
    if (rows.length < 1_000) break;
    const last = BigInt(rows[rows.length - 1]!.blockNumber as string);
    cursor = last === cursor ? last + 1n : last; // a full page inside ONE block cannot be paged further
  }
  return [...out.values()].sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
}

/** `eth_getLogs` in LOG_CHUNK-block windows. */
async function rpcLogs(address: string, topics: (string | undefined)[], from: bigint, to: bigint | "latest"): Promise<RawLog[]> {
  const chunk = BigInt(env.LOG_CHUNK ?? "2000");
  const end = to === "latest" ? await pub.getBlockNumber() : to;
  const out: RawLog[] = [];
  for (let a = from; a <= end; a += chunk) {
    const b = a + chunk - 1n < end ? a + chunk - 1n : end;
    const logs = (await pub.request({
      method: "eth_getLogs",
      params: [{ address: address as Address, fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}`, topics: topics.map((t) => t ?? null) as never }],
    })) as unknown as Log<string, string>[];
    for (const l of logs) out.push({ address: lc(l.address), topics: l.topics as Hex[], data: l.data, blockNumber: BigInt(l.blockNumber!), transactionHash: l.transactionHash!, logIndex: Number(l.logIndex) });
  }
  return out;
}

const getLogs = env.LOGS === "rpc" ? rpcLogs : blockscoutLogs;
const topicAddr = (a: string) => `0x${lc(a).slice(2).padStart(64, "0")}`;

async function main(): Promise<void> {
  const fills = await getLogs(SETTLEMENT, [T_ORDER_FILLED], FROM_BLOCK, TO_BLOCK);
  const tp: RawLog[] = [];
  for (const s of REDEEM_SOLVERS) {
    tp.push(...(await getLogs(MOC_QUEUE, [T_TP_REDEEMED, undefined, topicAddr(s)], FROM_BLOCK, TO_BLOCK)));
    tp.push(...(await getLogs(MOC_QUEUE, [T_TP_MINTED, undefined, topicAddr(s)], FROM_BLOCK, TO_BLOCK)));
  }
  const errs = REDEEM_SOLVERS.length ? await getLogs(MOC_QUEUE, [T_OPERATION_ERROR], FROM_BLOCK, TO_BLOCK) : [];
  const ops = opOutcomes(tp, errs, REDEEM_SOLVERS);

  const byTx = new Map<Hex, RawLog[]>();
  for (const f of fills) byTx.set(f.transactionHash, [...(byTx.get(f.transactionHash) ?? []), f]);
  const rows: ReportRow[] = [];
  for (const [hash, events] of byTx) {
    const r = await pub.getTransactionReceipt({ hash });
    const time = events[0]!.timeStamp ?? Number((await pub.getBlock({ blockNumber: r.blockNumber })).timestamp);
    const receipt = { from: r.from, blockNumber: r.blockNumber, logs: r.logs.map((l) => ({ address: l.address, topics: l.topics as Hex[], data: l.data, transactionHash: hash })) };
    rows.push(...fillRows(events, receipt, time, ctx, ops));
  }
  rows.sort((a, b) => (a.block < b.block ? -1 : a.block > b.block ? 1 : 0));
  const head0 = `Redemption-backed USDRIF fills on the 1delta Rootstock beta (Settlement ${SETTLEMENT}), from chain data only, blocks ${FROM_BLOCK}..${TO_BLOCK}, generated ${new Date().toISOString()}.`;
  const text = renderReport(rows, head0, { ...ctx, deployer: DEPLOYER, extraExcluded: EXTRA.length > 0 }, FORMAT);
  if (env.OUT) writeFileSync(env.OUT, text);
  else process.stdout.write(text);
}

await main();
