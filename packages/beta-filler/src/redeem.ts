import { encodeErc2612Permit, isFillOnce, packOrder, type Erc2612Permit, type Order } from "@1delta-x/sdk";
import { decodeEventLog, decodeFunctionResult, encodeFunctionData, erc20Abi, zeroAddress, type Address, type Hex } from "viem";

import {
  allowanceFrom,
  balanceOf,
  MOC_QUEUE_ABI,
  mocMintBlocker,
  mocPACtp,
  mocRedeemBlocker,
  OPER_MINT_TP,
  OPER_REDEEM_TP,
  previewBump,
  previewFill,
  quoteSingle,
  quoteSingleOut,
  rifForUsdrif,
  SWAP_ROUTER02_ABI,
  INVENTORY_SOLVER_ABI,
  REDEEM_V2_ABI,
  type Chain,
} from "./chain";
import { MOC_FEE_BPS, type Config, type RedeemConfig } from "./config";
import type { FillOutcome } from "./filler";
import { gasShape, type GasRatios } from "./gasRatio";
import { broadcast, type Guard, type PendingTx, type Resolution } from "./guard";
import type { BookEntry } from "./intake";
import { capFillAmount, exclusivityFor, fillOnceBlocker, fmtUnits, isDeltaVerify as isDeltaVerifyOrder, isFixedPrice, plainShape, type Verdict } from "./policy";
import type { PricedCandidate } from "./quote";
import { auctionNotStarted, recheckAtMs } from "./recheck";
import { sanitize } from "./sanitize";

/**
 * THE REDEEM STRATEGY (task 32 Part 1, B.1–B.7): a maker who SELLS USDRIF for USD₮0 is
 * filled by `RootstockInventorySolver.executeFillAndRedeem` (packages/solvers/src/inventory),
 * sent by this operator EOA: the solver pays the maker out of its own USD₮0 float and, in
 * the SAME transaction, hands the whole USDRIF it received to MoC's `redeemTP` — the fill
 * is "redemption-backed" (grant thread #43). The RIF lands on the solver ~3–6 blocks later.
 *
 * Why it goes FIRST for that pair (engine strategy order: redeem, inventory, route): every
 * other path (the EOA's spot reserve, a DEX route) leaves the USDRIF unredeemed. When it
 * cannot take an order — MoC paused or its reserve short (`mocRedeemBlocker`), the solver's
 * USD₮0 or RBTC float short, its on-chain outflow budget used up, the subsidy budget spent,
 * a fill below REDEEM_MIN_FILL_USD — it says why with a reason starting "not
 * redemption-backed:", and the dispatcher hands the order to the next strategy. The engine
 * logs that reason again on the fill that follows ({@link RedeemFiller.fallbackReason}).
 *
 * PRICE: never worse for the maker than the best other route at the same block. The fill
 * gate is `paid ≤ min(alt, par)`: `alt` = the most any other strategy would pay for the
 * same USDRIF before its own gas (the best pool route; the spot reserve's fee-shared value
 * when that is higher), `par` = $1 per USDRIF (the solver's on-chain `fillMinRate` refuses
 * more anyway). An order asking no more than that is taken as soon as it is, so a Dutch
 * order is filled at least as early — and at least as high — as any other route would.
 * The strategy then ABSORBS the gap: the fill's gas + the MoC exec fee, net of the 0.2 %
 * the redemption costs (the RIF is valued at MoC's own price, `getPACtp`, minus the fee),
 * with no pro-rata batching share (each fill pays its OWN redemption). That loss is the
 * SUBSIDY, charged to `REDEMPTION_SUBSIDY_USD` (total, life-long): reserved at send,
 * settled to the receipt's real gas, and every reverted fill's gas counts too. Spent ⇒ the
 * strategy steps aside and the order falls back, as above.
 *
 * `qACmin` = the received USDRIF in RIF at `getPACtp` (NOT the provider's `peek()`: the two
 * were 4.7 % apart, memory moc-usdrif-onchain-facts), less the MoC fee and
 * REDEEM_SLIPPAGE_BPS. `maxSpent` = the previewed payout: a maker-ward price move between
 * the preview and inclusion reverts instead of costing more.
 *
 * MoC OPS are the solver's own, kept apart from the EOA's `rebalance.pendingOp` (B.5): the
 * `RedemptionInitiated` opId is read from each fill's receipt, and an op is done once the
 * FIFO queue head has passed it. Nothing here waits on one — the next fill may go at once.
 *
 * THREE PAIRS, three solver entries (2026-11-26; {@link RedeemKind}):
 *  • USDRIF → USD₮0 — `executeFillAndRedeem`: paid from the USD₮0 float (the above).
 *  • USDRIF → X (WRBTC, RIF, … `REDEEM_SWAP_OUT`) — `executeSwapFillAndRedeem`: the solver
 *    buys EXACTLY the payout with USD₮0 on one Oku pool in the fill tx, then redeems. The
 *    same price rule, in X: never above the best other route's X for that USDRIF, and the
 *    swap's USD₮0 never above par (the contract's `fillMinRate` refuses more). A USDRIF →
 *    RIF sell takes the RIF float below first when it can (cheaper: no swap).
 *  • USDRIF / USD₮0 → RIF (`REDEEM_RIF_FILL`) — `executeFillSwapAndRedeem`: a RIF BUY paid
 *    out of the solver's RIF float, refilled in the SAME tx: the maker's USD₮0 is swapped to
 *    USDRIF on the 0.05 % pool (USDRIF needs no swap) and redeemed with `qACmin` ≥ the RIF
 *    paid — the contract refuses less. The maker's ask must fit under that refill; the
 *    subsidy only ever covers gas + exec fee net of the margin, never RIF beyond it.
 *
 * THE RIF FLOAT is shared between the solver and its owner-set FUNDER (the deploy sets this
 * operator EOA; {@link RedeemFiller.funderRif}): the redemptions deliver RIF to the solver,
 * a RIF fill draws whatever the solver lacks from the funder in the same tx (under the
 * EOA's allowance — `approve-solver-rif` grants it once), and `withdraw-solver-rif` pays
 * the EOA back what it lent with the operator's `returnToFunder` — no owner tx either way.
 * Only the LOAN comes back that way (the funder is the operator's own hot key, so the
 * contract caps it at `owedToFunder`); RIF the redemptions earned beyond it stays on the
 * solver for later RIF buys, or leaves with the owner's `withdraw`. Nothing moves on its
 * own, and the RIF is never sold on a DEX. On the EOA the draw leaves its SPOT reserve's RIF target untouched.
 * The RIF band counts the solver's RIF and USD₮0 meanwhile (chain.ts `walletMix`).
 *
 * THE MINT MIRROR (`REDEEM_MINT_FILL`, 2026-12-01): every pair above has its MoC mint twin,
 * so a fill touching RIF or USDRIF converts through MoC in its own tx whichever way it goes:
 *  • RIF → USD₮0 / X — `executeFillAndMint` / `executeSwapFillAndMint`: the maker SELLS RIF;
 *    paid from the USD₮0 float (or X bought with it), the RIF minted to USDRIF at MoC's
 *    price. The price rule of the USDRIF sells, with the RIF's MoC value as "par" (the
 *    contract refuses to pay more USD₮0 than that).
 *  • RIF / USD₮0 → USDRIF — `executeFillSwapAndMint`: a USDRIF BUY paid out of the solver's
 *    USDRIF float (the mints' proceeds, plus what the funder lends), refilled in the same tx
 *    by minting the maker's RIF — or USD₮0 swapped to RIF on the RIF/USD₮0 pool — for at
 *    least the USDRIF paid. The mirror of the RIF buys, priced the same way.
 * The USDRIF float therefore grows from RIF sells and drains into USDRIF buys; a redemption
 * escrows only the USDRIF its own fill brought in, never the float.
 */

const lc = (a: string) => a.toLowerCase();
const GAS_LIMIT_PCT = 125n;
/** Prefix of every reason this strategy gives for an order of its pair it did not take. */
export const NOT_REDEMPTION_BACKED = "not redemption-backed";

/** Which solver entry fills a pair (see the header). */
export type RedeemKind =
  | { kind: "usdt0" }
  | { kind: "swapOut"; out: Address; fee: number }
  /** `via` = the USD₮0/USDRIF pool tier when the maker pays USD₮0; unset = the maker pays USDRIF. */
  | { kind: "rifOut"; via?: number }
  /** The maker SELLS RIF for USD₮0, or (`out`) for a token bought with USD₮0 on its pool; the RIF is minted. */
  | { kind: "rifIn"; out?: { token: Address; fee: number } }
  /** USDRIF out of the float; `via` = the RIF/USD₮0 pool tier when the maker pays USD₮0, unset = the maker pays RIF. */
  | { kind: "usdrifOut"; via?: number };

type MintFn = "executeFillAndMint" | "executeSwapFillAndMint" | "executeFillSwapAndMint";

/** One fill, ready to simulate and send — whichever entry it uses. */
interface FillPlan {
  fn: "executeFillAndRedeem" | "executeSwapFillAndRedeem" | "executeFillSwapAndRedeem" | MintFn;
  data: Hex;
  fillAmount: bigint;
  paid: bigint;
  payToken: Address;
  received: bigint;
  recvToken: Address;
  /** The payout's cost to the solver, USD₮0 units, and the USDRIF redeemed: the subsidy's two sides. */
  spendUsd6: bigint;
  /** The cost follows the simulated payout (true), or is the swap's quote (false). */
  spendScales: boolean;
  redeemedUsdrif: bigint;
  qACmin: bigint;
  /** Mint-backed fills: the `qTP` the MoC mint is sent for (then `qACmin` is 0). */
  qTP?: bigint;
  shape: string;
  tag: string;
  execFee: bigint;
  /** v2: `msg.value` (the exec fee: v2 keeps no RBTC float). */
  value?: bigint;
}

/** v2's swap leg / one fill / the MoC op, as `RootstockRedeemSolver.fill` takes them. */
type V2Swap = { venue: Address; tokenIn: Address; amountIn: bigint; data: Hex };
type V2Fill = { kind: 0 | 1 | 2; draw: bigint; swap?: V2Swap };
type V2Op = { kind: 1 | 2; qTP: bigint; limit: bigint; draw: bigint };
const NO_SWAP: V2Swap = { venue: zeroAddress, tokenIn: zeroAddress, amountIn: 0n, data: "0x" };
const MAX = 2n ** 256n - 1n;

/** The strategy's durable state (in {@link FillerState.redeem}). Amounts are decimal strings. */
export interface RedeemState {
  /** Subsidy settled so far, USD₮0 units — the receipts' real gas. */
  subsidySpentUsd6?: string;
  /** The outstanding fill's reserved subsidy (one tx outstanding at a time): `[tx, usd6]`. */
  reserved?: [string, string];
  /** Redemption-backed fills mined, and the USDRIF they redeemed. */
  fills?: number;
  volumeUsdrif?: string;
  /** Mint-backed fills mined, and the USDRIF value (at MoC's price) of the RIF they minted. */
  mintFills?: number;
  mintVolumeUsdrif?: string;
  /** USDRIF → USD₮0 fills mined by ANOTHER strategy (not redemption-backed), and their USDRIF. */
  otherFills?: number;
  otherVolumeUsdrif?: string;
  /** The solver's queued MoC ops, oldest first. */
  ops?: Array<{ opId: string; tx: string; qTP: string; qACmin: string; at: number; mint?: true }>;
  /** Ops seen executed (the queue head passed them). */
  opsDone?: number;
  /** The operator's run-time RIF target (RIF wei; "0" = mode off). Unset = `REDEEM_RIF_TARGET`. */
  rifTarget?: string;
  /** The operator's run-time RIF SHARE target (bps of the float's value); set instead of `rifTarget`. */
  rifShareBps?: string;
}

/** The solver's balances as last read (cached for /health and the low-float alerts). */
export interface SolverFloats {
  at: number;
  usdt0: bigint;
  rbtc: bigint;
  rif: bigint;
  usdrif: bigint;
  /** On-chain per-fill payout ceiling (`maxOutflowPerFill(USD₮0)`). */
  maxFill: bigint;
  /** MoC's exec fee for one redemption now (`getExecFee(4)`), wei. */
  execFee: bigint;
  /** The funder's RIF a fill may draw on, and whether it has approved the solver. */
  funderRif: bigint;
  funderApproved: boolean;
  /**
   * USD₮0 below one max fill (v2, which keeps no float: what it can draw from the wallet is
   * below REDEEM_MIN_FILL_USD, so it fills nothing) / RBTC below {@link LOW_RBTC_OPS} ops (B.7).
   */
  lowUsdt0: boolean;
  lowRbtc: boolean;
  /** RIF-target mode (0 = off) and the solver's own RIF position against it ({@link RedeemFiller.rifPosition}). */
  rifTarget: bigint;
  rifPosition: bigint;
}

/** RIF-target mode: the position alerts as "above target" beyond this margin (bps of the target). */
export const RIF_TARGET_EXCESS_BPS = 1_000n;

/** The RBTC float alert line: this many redemptions' exec fees (B.7). */
export const LOW_RBTC_OPS = 20n;

export interface RedeemDeps {
  /**
   * The most another strategy would pay for `amount` of `tokenIn` in `tokenOut`, before its
   * own gas, at the latest block: the best pool route, or the spot reserve's fee-shared
   * value when higher. `undefined` = no other route prices it (the par cap still applies).
   */
  altGross(tokenIn: Address, tokenOut: Address, amount: bigint): Promise<bigint | undefined>;
  /** RBTC wei → USD₮0 units (the engine's `priceUsd6`). */
  rbtcToUsd6(wei: bigint): Promise<bigint | undefined>;
}

export class RedeemFiller {
  readonly rc: RedeemConfig;
  private busy = false;
  /** The last "not redemption-backed" reason per order (bounded), for the fill that follows. */
  private readonly fallbacks = new Map<string, string>();
  private readonly logged = new Map<string, string>();
  /** v2: the RIF its queued redemptions will deliver (chain.ts `setPendingSolverRif`). */
  pendingRedemptionRif(): bigint {
    return (this.state.ops ?? []).reduce((a, o) => (o.mint ? a : a + BigInt(o.qACmin)), 0n);
  }

  /** The last {@link readFloats}. */
  floats?: SolverFloats;
  private opsCheckedAt = 0;

  constructor(
    private readonly cfg: Config,
    private readonly chain: Chain,
    private readonly guard: Guard,
    private readonly gasRatios: GasRatios,
    private readonly log: (m: string) => void,
    readonly state: RedeemState,
    private readonly persist: () => void,
    private readonly deps: RedeemDeps,
  ) {
    if (!cfg.redeem) throw new Error("RedeemFiller needs REDEEM_SOLVER");
    this.rc = cfg.redeem;
  }

  get solver(): Address {
    return this.rc.solver;
  }

  /** Which solver entry fills `tokenIn → tokenOut` (the maker pays `tokenIn`), or `undefined`. */
  kindOfPair(tokenIn: Address, tokenOut: Address): RedeemKind | undefined {
    const t = this.cfg.tokens;
    const tin = lc(tokenIn);
    const tout = lc(tokenOut);
    if (tin === lc(t.usdrif)) {
      if (tout === lc(t.usdt0)) return { kind: "usdt0" };
      if (tout === lc(t.rif) && this.rc.rifFill) return { kind: "rifOut" };
      const s = this.rc.swapOut.find((x) => lc(x.token) === tout);
      return s ? { kind: "swapOut", out: s.token, fee: s.fee } : undefined;
    }
    if (tin === lc(t.usdt0) && tout === lc(t.rif) && this.rc.rifFill) return { kind: "rifOut", via: this.cfg.uniswap.usdrifUsdt0Fee };
    if (!this.rc.mintFill) return undefined;
    if (tin === lc(t.rif)) {
      if (tout === lc(t.usdt0)) return { kind: "rifIn" };
      if (tout === lc(t.usdrif)) return { kind: "usdrifOut" };
      const s = this.rc.swapOut.find((x) => lc(x.token) === tout);
      return s ? { kind: "rifIn", out: { token: s.token, fee: s.fee } } : undefined;
    }
    if (tin === lc(t.usdt0) && tout === lc(t.usdrif)) return { kind: "usdrifOut", via: this.cfg.uniswap.rifUsdt0Fee };
    return undefined;
  }

  kindOf(order: Order): RedeemKind | undefined {
    if (order.legsIn.length !== 1 || order.legsOut.length !== 1) return undefined;
    return this.kindOfPair(order.legsIn[0]!.token, order.legsOut[0]!.token);
  }

  /** One of the strategy's pairs ({@link kindOf}). */
  isPair(order: Order): boolean {
    return this.kindOf(order) !== undefined;
  }

  /** The swap-funded entry for a USDRIF → `out` sell, when `REDEEM_SWAP_OUT` lists it. */
  private swapKind(out: Address): RedeemKind | undefined {
    const s = this.rc.swapOut.find((x) => lc(x.token) === lc(out));
    return s ? { kind: "swapOut", out: s.token, fee: s.fee } : undefined;
  }

  // ── subsidy ledger ─────────────────────────────────────────────────────────

  get subsidySpentUsd6(): bigint {
    return BigInt(this.state.subsidySpentUsd6 ?? "0");
  }

  private get reservedUsd6(): bigint {
    return this.state.reserved ? BigInt(this.state.reserved[1]) : 0n;
  }

  /** What the budget still allows, USD₮0 units (settled and reserved both count). */
  subsidyLeftUsd6(): bigint {
    const left = this.rc.subsidyUsd6 - this.subsidySpentUsd6 - this.reservedUsd6;
    return left > 0n ? left : 0n;
  }

  /**
   * The subsidy one fill costs, USD₮0 units: what it pays plus its gas and exec fee, less
   * what the redemption returns (the USDRIF at MoC's $1 less the 0.2 % fee). 0 when the
   * maker's price leaves a margin over that.
   */
  static subsidyOf(paid: bigint, receivedUsdrif: bigint, costUsd6: bigint): bigint {
    const value = (receivedUsdrif * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 12n;
    const loss = paid + costUsd6 - value;
    return loss > 0n ? loss : 0n;
  }

  // ── classification (zero RPC) ──────────────────────────────────────────────

  /** Zero-RPC: the plain USDRIF → USD₮0 shape the solver can fill as `msg.sender`. */
  classify(entry: BookEntry): Verdict<{}> & { pair: boolean } {
    const order = entry.announce.order;
    const pair = this.isPair(order);
    if (!pair) return { ok: false, pair, reason: "redeem: not a redeemable pair (USDRIF / RIF → USD₮0 / swap-out token, or → RIF / USDRIF)" };
    const shape = plainShape(order, { hasPermitBatch: !!entry.announce.permitBatch, sigless: !!entry.announce.sigless });
    if (!shape.ok) return { ok: false, pair, reason: shape.reason };
    // A DIRECT order is filled only by the filler it names (Core F30): ours, or not at all.
    if (isDeltaVerifyOrder(order) && lc(order.exclusiveFiller) !== lc(this.solver)) return { ok: false, pair, reason: "a direct order naming another filler" };
    if (!isDeltaVerifyOrder(order)) {
      const ex = exclusivityFor(order, this.solver, BigInt(Math.floor(Date.now() / 1000)));
      if (ex.kind === "hard") return { ok: false, pair, reason: "inside another filler's hard exclusivity window" };
    }
    // The solver's `fill` cannot run the maker's ERC-2612 permit: the EOA relays it first
    // ({@link relayPermit}), when it is the input token's permit to Settlement.
    const permit = entry.fillPermit;
    if (permit && lc(permit.spender) !== lc(this.cfg.settlement)) return { ok: false, pair, reason: "the maker's permit is not for Settlement" };
    if (permit && lc(permit.token) !== lc(order.legsIn[0]!.token)) return { ok: false, pair, reason: "the maker's permit is not for the input token" };
    return { ok: true, pair };
  }

  accepts(entry: BookEntry): boolean {
    return (entry.state?.fillableAmount ?? 0n) > 0n && this.classify(entry).ok;
  }

  /** v2 runs a gasless maker's permit inside the fill: no other strategy should relay it. */
  carriesPermit(entry: BookEntry): boolean {
    return this.rc.v2 && entry.fillPermit !== undefined && this.accepts(entry);
  }

  /** The reason this strategy last gave for not taking `orderHash` (its pair only). */
  fallbackReason(orderHash: string): string | undefined {
    return this.fallbacks.get(lc(orderHash));
  }

  /** A pass on an order of OUR pair: recorded for the fill that follows, logged once per reason. */
  private fallback(orderHash: Hex, why: string, rest = false, recheckAt?: number): FillOutcome {
    const reason = `${NOT_REDEMPTION_BACKED}: ${why}`;
    const k = lc(orderHash);
    if (this.fallbacks.size > 2_000) this.fallbacks.clear();
    this.fallbacks.set(k, reason);
    if (this.logged.get(k) !== reason) {
      if (this.logged.size > 2_000) this.logged.clear();
      this.logged.set(k, reason);
      this.log(`· [redeem] ${orderHash}: ${reason}`);
    }
    return { orderHash, status: "skipped", reason, strategy: "redeem", ...(rest ? { rest: true } : {}), ...(rest && recheckAt !== undefined ? { recheckAt } : {}) };
  }

  // ── the fill ───────────────────────────────────────────────────────────────

  async consider(entry: BookEntry): Promise<FillOutcome> {
    const { orderHash } = entry;
    const cls = this.classify(entry);
    // Not our pair: a verdict about the order, and nothing to log (every other order of the book).
    if (!cls.ok && !cls.pair) return { orderHash, status: "skipped", reason: cls.reason, strategy: "redeem", rest: true };
    if (!cls.ok) return this.fallback(orderHash, cls.reason, true);
    if ((entry.state?.fillableAmount ?? 0n) === 0n) return this.fallback(orderHash, "nothing fillable", true);
    if (this.busy) return { orderHash, status: "skipped", reason: "busy", strategy: "redeem" };
    this.busy = true;
    try {
      const blocked = this.guard.admit(orderHash, "redeem", Date.now());
      if (blocked) return { ...this.fallback(orderHash, blocked.reason), final: blocked.global };
      return await this.tryFill(entry);
    } catch (e) {
      // Not started yet: no backoff, which would hand a fresh order to the other strategies.
      const early = await auctionNotStarted(this.chain.pub, entry.announce.order, e);
      if (early.reason) return { orderHash, status: "skipped", reason: early.reason, strategy: "redeem" };
      // Nothing was sent (a sent tx is handled inside tryFill): a short strategy-scoped
      // backoff, and the order falls through to the next strategy (not `final`).
      this.guard.onSimFail(orderHash, "redeem", Date.now());
      const reason = sanitize(e instanceof Error ? e.message.split("\n")[0]! : String(e));
      this.log(`✗ [redeem] ${orderHash} ${reason}`);
      this.fallbacks.set(lc(orderHash), `${NOT_REDEMPTION_BACKED}: ${reason}`);
      return { orderHash, status: "failed", reason: `${NOT_REDEMPTION_BACKED}: ${reason}`, strategy: "redeem" };
    } finally {
      this.busy = false;
    }
  }

  /** The window budget left on the solver: `limit − used` in the current aligned hour. */
  static windowLeft(b: { start: bigint; used: bigint; limit: bigint }, nowS: bigint): bigint {
    const start = nowS - (nowS % 3600n);
    const used = b.start === start ? b.used : 0n;
    return b.limit > used ? b.limit - used : 0n;
  }

  /** The solver's capacity reads, in one round. */
  /** The solver's capacity to pay `token` (default USD₮0): balance, per-fill cap, window left; + RBTC and the exec fee. */
  private async capacity(token: Address = this.cfg.tokens.usdt0, oper: number = OPER_REDEEM_TP): Promise<{ bal: bigint; rbtc: bigint; maxFill: bigint; window: bigint; execFee: bigint }> {
    const { cfg, chain } = this;
    const s = this.solver;
    const [bal, rbtc, maxFill, budget, execFee] = await Promise.all([
      balanceOf(chain, token, s),
      chain.pub.getBalance({ address: s }),
      chain.pub.readContract({ address: s, abi: INVENTORY_SOLVER_ABI, functionName: "maxOutflowPerFill", args: [token] }),
      chain.pub.readContract({ address: s, abi: INVENTORY_SOLVER_ABI, functionName: "outflowBudget", args: [token] }),
      chain.pub.readContract({ address: cfg.moc.queue, abi: MOC_QUEUE_ABI, functionName: "getExecFee", args: [oper] }),
    ]);
    const [start, used, limit] = budget as readonly [bigint, bigint, bigint];
    const window = RedeemFiller.windowLeft({ start, used, limit }, BigInt(Math.floor(Date.now() / 1000)));
    if (this.rc.v2) {
      // v2 keeps nothing: every payout is drawn from this EOA, and the exec fee is its RBTC.
      const [fund, own] = await Promise.all([this.funderAvailable(token), chain.pub.getBalance({ address: chain.me })]);
      return { bal: fund.available, rbtc: own, maxFill, window, execFee };
    }
    return { bal, rbtc, maxFill, window, execFee };
  }

  /** v2 calldata: one fill (the maker's permit inside it) and the MoC op. */
  private v2Data(entry: BookEntry, fillAmount: bigint, paid: bigint, f: V2Fill, op: V2Op): Hex {
    const p = entry.fillPermit;
    const permits = p ? [{ token: p.token, owner: entry.announce.order.maker, value: p.value, deadline: p.deadline, v: p.v, r: p.r, s: p.s }] : [];
    const fill = { order: packOrder(entry.announce.order) as never, sig: entry.announce.sig, fillAmountIn: fillAmount, maxSpent: paid, kind: f.kind, draw: f.draw, swap: f.swap ?? NO_SWAP };
    return encodeFunctionData({ abi: REDEEM_V2_ABI, functionName: "fill", args: [[fill], permits, op] });
  }

  /** The gas a redeem fill is priced at: the learned estimate for the shape, else `base` (REDEEM_GAS_ESTIMATE), × r. */
  private pricedGas(shape: string, base: bigint = this.rc.gasEstimate): bigint {
    const learned = this.gasRatios.typicalEstimate(shape);
    return this.gasRatios.priced(shape, learned !== undefined && learned > base ? learned : base);
  }

  private shape(payToken: Address = this.cfg.tokens.usdt0, recvToken: Address = this.cfg.tokens.usdrif): string {
    return gasShape("redeem", "pull", recvToken, payToken, this.solver);
  }

  // ── RIF-target mode ────────────────────────────────────────────────────────

  /**
   * The RIF target in force: the operator's run-time setting, else the env's. A SHARE
   * (`bps` of the float's value, USD₮0 + own RIF at MoC's price) follows top-ups and the RIF
   * price; an AMOUNT is a fixed RIF figure. A share wins over an amount set beside it.
   */
  rifMode(): { kind: "off" } | { kind: "amount"; rif: bigint; source: string } | { kind: "share"; bps: bigint; source: string } {
    const st = this.state;
    const admin = st.rifTarget !== undefined || st.rifShareBps !== undefined;
    const bps = admin ? BigInt(st.rifShareBps ?? "0") : this.rc.rifShareBps;
    const rif = admin ? BigInt(st.rifTarget ?? "0") : this.rc.rifTarget;
    if (bps > 0n) return { kind: "share", bps, source: admin ? "admin" : "REDEEM_RIF_SHARE_BPS" };
    if (rif > 0n) return { kind: "amount", rif, source: admin ? "admin" : "REDEEM_RIF_TARGET" };
    return { kind: "off" };
  }

  /** Admin: set the run-time target (`rif` 0 = off), or `undefined` to follow the env again. */
  setRifTarget(v: { rif: bigint } | { shareBps: bigint } | undefined): void {
    delete this.state.rifTarget;
    delete this.state.rifShareBps;
    if (v && "shareBps" in v) this.state.rifShareBps = v.shareBps.toString();
    else if (v) this.state.rifTarget = v.rif.toString();
    this.persist();
  }

  /**
   * The solver's OWN RIF: its balance, plus what its queued redemptions will deliver at
   * least (`qACmin`: a RIF buy's payout is out until its refill executes), less what it owes
   * the funder. `room` = what is left under `target` (0 = mode off). In share mode the
   * target is `bps` of the float's value in RIF: a fill moves USD₮0 into RIF at about that
   * value, so the target stands still while the room closes.
   */
  async rifPosition(): Promise<{ target: bigint; rif: bigint; pending: bigint; owed: bigint; position: bigint; room: bigint }> {
    const { cfg, chain } = this;
    const mode = this.rifMode();
    const funder = (await chain.pub.readContract({ address: this.solver, abi: INVENTORY_SOLVER_ABI, functionName: "funder" })) as Address;
    const [rif, owed] = await Promise.all([
      balanceOf(chain, cfg.tokens.rif, this.solver),
      lc(funder) === lc(zeroAddress) || this.rc.v2 ? Promise.resolve(0n) : (chain.pub.readContract({ address: this.solver, abi: INVENTORY_SOLVER_ABI, functionName: "owedToFunder", args: [funder, cfg.tokens.rif] }) as Promise<bigint>),
    ]);
    const pending = (this.state.ops ?? []).reduce((a, o) => (o.mint ? a : a + BigInt(o.qACmin)), 0n);
    const gross = rif + pending;
    const position = gross > owed ? gross - owed : 0n;
    let target = mode.kind === "amount" ? mode.rif : 0n;
    if (mode.kind === "share") {
      const [usdt0, pACtp] = await Promise.all([balanceOf(chain, cfg.tokens.usdt0, this.solver), mocPACtp(chain, cfg)]);
      target = ((position + (usdt0 * 10n ** 30n) / pACtp) * mode.bps) / 10_000n;
    }
    return { target, rif, pending, owed, position, room: target > position ? target - position : 0n };
  }

  /**
   * RIF-target mode's bound on a fill that turns USD₮0 into RIF (USDRIF → USD₮0 / X): the
   * USD₮0 value, at MoC's price, of the room under the target. `undefined` = mode off.
   */
  private async rifRoomUsd6(): Promise<{ usd6: bigint; note: string } | undefined> {
    const mode = this.rifMode();
    if (mode.kind === "off") return undefined;
    const [p, pACtp] = await Promise.all([this.rifPosition(), mocPACtp(this.chain, this.cfg)]);
    const share = mode.kind === "share" ? ` (${Number(mode.bps) / 100} % of the float)` : "";
    return { usd6: (p.room * pACtp) / 10n ** 18n / 10n ** 12n, note: `RIF target ${fmtUnits(p.target, 18)}${share}, position ${fmtUnits(p.position, 18)} RIF` };
  }

  /** `qACmin` for `rif` RIF: less the MoC fee and `slippageBps`. */
  private static floorRif(rif: bigint, slippageBps: bigint): bigint {
    return (rif * (10_000n - MOC_FEE_BPS - slippageBps)) / 10_000n;
  }

  private async tryFill(entry: BookEntry): Promise<FillOutcome> {
    const { chain } = this;
    const { orderHash } = entry;
    const order = entry.announce.order;

    const gasPrice = await chain.pub.getGasPrice();
    const priceErr = this.guard.checkGasPrice(gasPrice);
    if (priceErr) return this.fallback(orderHash, priceErr);

    const fillable = entry.state?.fillableAmount ?? 0n;
    const once = fillOnceBlocker(order, fillable);
    if (once) return this.fallback(orderHash, once, true);

    const k = this.kindOf(order)!;
    const plan =
      k.kind === "usdt0"
        ? await this.planUsdt0(entry, fillable, gasPrice)
        : k.kind === "swapOut"
          ? await this.planSwap(entry, k, fillable, gasPrice)
          : k.kind === "rifOut"
            ? await this.planRif(entry, k, fillable, gasPrice)
            : k.kind === "rifIn"
              ? await this.planRifIn(entry, k, fillable, gasPrice)
              : await this.planUsdrifOut(entry, k, fillable, gasPrice);
    if (!("fn" in plan)) return plan;
    // A gasless maker: every gate above passed, so relay the permit now; the fill itself
    // follows on the next tick, when the order reads as funded (no `fillPermit` then).
    if (entry.fillPermit && !this.rc.v2) return this.relayPermit(entry, entry.fillPermit, gasPrice);
    return this.send(entry, plan, gasPrice);
  }

  /**
   * Send the maker's ERC-2612 permit (`permit(maker, Settlement, …)`, public) from the EOA,
   * as spot does (./spot.ts). Its gas is part of what redemption-backing costs: charged to
   * the subsidy at the receipt ({@link onResolved}). Worst case (the maker moves the funds,
   * or another filler takes the order after it): the permit's gas, ~$0.20.
   */
  private async relayPermit(entry: BookEntry, permit: Erc2612Permit, gasPrice: bigint): Promise<FillOutcome> {
    const { cfg, chain } = this;
    const { orderHash } = entry;
    const order = entry.announce.order;
    const data = encodeErc2612Permit(order.maker, permit);
    const cost = await this.deps.rbtcToUsd6(gasPrice * cfg.policy.spot.permitGas);
    if (cost === undefined) return this.fallback(orderHash, "cannot price gas in USD₮0");
    if (cost > this.subsidyLeftUsd6()) return this.fallback(orderHash, `subsidy budget spent (the permit relay needs ${fmtUnits(cost, 6)})`);
    if (cfg.dryRun) {
      this.log(`[dry-run] [redeem] would relay the maker's permit for ${orderHash} (${permit.value} of ${permit.token})`);
      return { orderHash, status: "dry-run", strategy: "redeem" };
    }
    let est: bigint;
    try {
      est = await chain.pub.estimateGas({ account: chain.me, to: permit.token, data, gasPrice });
    } catch (e) {
      // Spent (another relayer: the next tick reads the order as funded), expired or revoked.
      return this.fallback(orderHash, `the maker's permit does not run: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
    }
    const gas = (est * GAS_LIMIT_PCT + 99n) / 100n;
    const r = await broadcast(chain, this.guard, {
      to: permit.token,
      data,
      gas,
      gasPrice,
      kind: "permit",
      strategy: "redeem",
      orderHash,
      expiry: order.expiry,
      info: { note: `relay ${order.maker}'s permit of ${permit.value} ${permit.token} to Settlement for the redemption-backed fill of ${orderHash}` },
    });
    switch (r.kind) {
      case "refused":
        return this.fallback(orderHash, r.reason);
      case "failed":
        throw new Error(r.reason);
      case "sent":
        this.log(`→ [redeem] relayed the maker's permit for ${orderHash} tx ${r.tx} (gas limit ${gas}): the redemption-backed fill follows once it is mined`);
        return { orderHash, status: "pending", reason: "permit relayed", tx: r.tx, strategy: "redeem", final: true };
    }
  }

  /** Size a fill to `capPaid` of the pay token, or say why not. `paidFull` = the payout at `fillable`. */
  private sizeFill(orderHash: Hex, order: Order, fillable: bigint, paidFull: bigint, capPaid: bigint, why: string, maxFill: bigint): bigint | FillOutcome {
    const fillAmount = capFillAmount(fillable, paidFull, capPaid);
    if (fillAmount !== fillable && isFillOnce(order)) return this.fallback(orderHash, `fill-once order: the whole order (pay ${paidFull}) exceeds the solver's capacity (${why})`, maxFill < paidFull);
    if (fillAmount === 0n) return this.fallback(orderHash, `solver capacity exhausted (${why})`);
    return fillAmount;
  }

  /** USDRIF → USD₮0: paid from the USD₮0 float (`executeFillAndRedeem`). */
  private async planUsdt0(entry: BookEntry, fillable: bigint, gasPrice: bigint): Promise<FillPlan | FillOutcome> {
    const { cfg, chain, rc } = this;
    const { orderHash } = entry;
    const order = entry.announce.order;
    const t = cfg.tokens;

    // 1. Size: the solver's float, its on-chain per-fill cap and window budget.
    const cap = await this.capacity();
    let pv = await previewFill(chain, cfg.lens, order, fillable, this.solver, gasPrice);
    const paidFull = pv.paid[0] ?? 0n;
    const room = await this.rifRoomUsd6();
    const capPaid = [cap.bal, cap.maxFill, cap.window, ...(room ? [room.usd6] : [])].reduce((a, b) => (a < b ? a : b));
    const why = `float ${fmtUnits(cap.bal, 6)}, per-fill cap ${fmtUnits(cap.maxFill, 6)}, window left ${fmtUnits(cap.window, 6)} USD₮0${room ? `, ${room.note}` : ""}`;
    let fillAmount = capFillAmount(fillable, paidFull, capPaid);
    if (fillAmount !== fillable && isFillOnce(order)) return this.fallback(orderHash, `fill-once order: the whole order (pay ${fmtUnits(paidFull, 6)}) exceeds the solver's capacity (${why})`, cap.maxFill < paidFull);
    if (fillAmount === 0n) return this.fallback(orderHash, `solver capacity exhausted (${why})`);
    if (fillAmount !== fillable) pv = await previewFill(chain, cfg.lens, order, fillAmount, this.solver, gasPrice);
    const paid = pv.paid[0] ?? 0n;
    const received = pv.received[0] ?? 0n;
    if (paid === 0n || received === 0n) return this.fallback(orderHash, "zero-sized preview", true);
    if (paid > capPaid) return this.fallback(orderHash, "re-preview above the solver's capacity");
    if (paid < rc.minFillUsd6) return this.fallback(orderHash, `below REDEEM_MIN_FILL_USD (${fmtUnits(paid, 6)} < ${fmtUnits(rc.minFillUsd6, 6)})`, paidFull < rc.minFillUsd6);

    // 2. The redemption must be possible now: MoC live, the exec fee in the float.
    if (cap.rbtc < cap.execFee) return this.fallback(orderHash, `solver RBTC float ${cap.rbtc} wei below one exec fee ${cap.execFee}`);
    const rifOut = await rifForUsdrif(chain, cfg, received);
    const blocker = await mocRedeemBlocker(chain, cfg, rifOut);
    if (blocker) return this.fallback(orderHash, blocker);

    // 3. Price: never above what another route would pay (gross), never above par.
    const alt = await this.deps.altGross(t.usdrif, t.usdt0, received).catch(() => undefined);
    const par = received / 10n ** 12n;
    const ceiling = alt !== undefined && alt < par ? alt : par;
    if (paid > ceiling) {
      const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => pd * received <= ceiling * rv);
      return this.fallback(orderHash, `the order asks ${fmtUnits(paid, 6)} USD₮0, above the best other route's ${alt !== undefined ? fmtUnits(alt, 6) : "(none)"} / par ${fmtUnits(par, 6)} for ${fmtUnits(received, 18)} USDRIF`, true, at);
    }

    // 4. The subsidy at the pre-simulation gas.
    const shape = this.shape();
    const pre = await this.preSubsidy(orderHash, shape, rc.gasEstimate, gasPrice, cap.execFee, paid, received);
    if (pre) return pre;

    // 5. qACmin at MoC's EXECUTION price, less its fee and the slippage allowance.
    const qACmin = RedeemFiller.floorRif(rifOut, rc.slippageBps);
    const data = this.rc.v2
      ? this.v2Data(entry, fillAmount, paid, { kind: 0, draw: paid }, { kind: 1, qTP: MAX, limit: qACmin, draw: 0n })
      : encodeFunctionData({ abi: INVENTORY_SOLVER_ABI, functionName: "executeFillAndRedeem", args: [packOrder(order) as never, entry.announce.sig, fillAmount, paid, qACmin] });
    const tag = `redeem ${orderHash} pay ${fmtUnits(paid, 6)} USD₮0 for ${fmtUnits(received, 18)} USDRIF → redeemTP ≥${fmtUnits(qACmin, 18)} RIF (alt ${alt !== undefined ? fmtUnits(alt, 6) : "none"})${this.premium(order)}`;
    return { fn: "executeFillAndRedeem", data, fillAmount, paid, payToken: t.usdt0, received, recvToken: t.usdrif, spendUsd6: paid, spendScales: true, redeemedUsdrif: received, qACmin, shape, tag, execFee: cap.execFee, ...this.v2Value(cap.execFee) };
  }

  /**
   * USDRIF → X: the payout bought with USD₮0 in the fill tx (`executeSwapFillAndRedeem`,
   * exact output on one Oku pool, `amountInMaximum` = the quote + REDEEM_RIF_SLIPPAGE_BPS).
   */
  private async planSwap(entry: BookEntry, k: Extract<RedeemKind, { kind: "swapOut" }>, fillable: bigint, gasPrice: bigint): Promise<FillPlan | FillOutcome> {
    const { cfg, chain, rc } = this;
    const { orderHash } = entry;
    const order = entry.announce.order;
    const t = cfg.tokens;
    const maxInOf = (usdt0: bigint) => (usdt0 * (10_000n + rc.rifSlippageBps) + 9_999n) / 10_000n;

    // 1. Size by the swap's USD₮0: the float, the per-fill cap and the window budget.
    const cap = await this.capacity();
    let pv = await previewFill(chain, cfg.lens, order, fillable, this.solver, gasPrice);
    let paid = pv.paid[0] ?? 0n;
    let received = pv.received[0] ?? 0n;
    if (paid === 0n || received === 0n) return this.fallback(orderHash, "zero-sized preview", true);
    let usdt0In = await quoteSingleOut(chain, cfg, t.usdt0, k.out, k.fee, paid);
    const fullIn = usdt0In;
    const room = await this.rifRoomUsd6();
    const capPaid = [cap.bal, cap.maxFill, cap.window, ...(room ? [room.usd6] : [])].reduce((a, b) => (a < b ? a : b));
    let fillAmount = fillable;
    if (maxInOf(usdt0In) > capPaid) {
      const sized = this.sizeFill(orderHash, order, fillable, maxInOf(usdt0In), capPaid, `float ${fmtUnits(cap.bal, 6)}, per-fill cap ${fmtUnits(cap.maxFill, 6)}, window left ${fmtUnits(cap.window, 6)} USD₮0 for the swap${room ? `, ${room.note}` : ""}`, cap.maxFill);
      if (typeof sized !== "bigint") return sized;
      fillAmount = sized;
      pv = await previewFill(chain, cfg.lens, order, fillAmount, this.solver, gasPrice);
      paid = pv.paid[0] ?? 0n;
      received = pv.received[0] ?? 0n;
      if (paid === 0n || received === 0n) return this.fallback(orderHash, "zero-sized preview", true);
      usdt0In = await quoteSingleOut(chain, cfg, t.usdt0, k.out, k.fee, paid);
      if (maxInOf(usdt0In) > capPaid) return this.fallback(orderHash, "re-preview above the solver's capacity");
    }
    const maxIn = maxInOf(usdt0In);
    if (usdt0In < rc.minFillUsd6) return this.fallback(orderHash, `below REDEEM_MIN_FILL_USD (the swap ${fmtUnits(usdt0In, 6)} < ${fmtUnits(rc.minFillUsd6, 6)} USD₮0)`, fullIn < rc.minFillUsd6);

    // 2. The redemption must be possible now.
    if (cap.rbtc < cap.execFee) return this.fallback(orderHash, `solver RBTC float ${cap.rbtc} wei below one exec fee ${cap.execFee}`);
    const rifOut = await rifForUsdrif(chain, cfg, received);
    const blocker = await mocRedeemBlocker(chain, cfg, rifOut);
    if (blocker) return this.fallback(orderHash, blocker);

    // 3. Price: the payout never above the best other route's X for this USDRIF, the
    //    swap's USD₮0 never above par (the contract refuses more).
    const par = received / 10n ** 12n;
    if (maxIn > par) {
      const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => maxIn * pd * 10n ** 12n <= paid * rv);
      return this.fallback(orderHash, `the payout costs up to ${fmtUnits(maxIn, 6)} USD₮0 to buy, above par ${fmtUnits(par, 6)} for ${fmtUnits(received, 18)} USDRIF`, true, at);
    }
    const alt = await this.deps.altGross(t.usdrif, k.out, received).catch(() => undefined);
    if (alt !== undefined && paid > alt) {
      const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => pd * received <= alt * rv);
      return this.fallback(orderHash, `the order asks ${paid} of ${k.out}, above the best other route's ${alt} for ${fmtUnits(received, 18)} USDRIF`, true, at);
    }

    // 4. The subsidy: the swap's USD₮0 + gas + exec fee against the redemption's value.
    const shape = this.shape(k.out);
    const pre = await this.preSubsidy(orderHash, shape, rc.swapGasEstimate, gasPrice, cap.execFee, usdt0In, received);
    if (pre) return pre;

    const qACmin = RedeemFiller.floorRif(rifOut, rc.slippageBps);
    const swap = {
      venue: cfg.uniswap.router,
      tokenIn: t.usdt0,
      amountIn: maxIn,
      data: encodeFunctionData({
        abi: SWAP_ROUTER02_ABI,
        functionName: "exactOutputSingle",
        args: [{ tokenIn: t.usdt0, tokenOut: k.out, fee: k.fee, recipient: this.solver, amountOut: paid, amountInMaximum: maxIn, sqrtPriceLimitX96: 0n }],
      }),
    };
    const data = this.rc.v2
      ? this.v2Data(entry, fillAmount, paid, { kind: 1, draw: maxIn, swap }, { kind: 1, qTP: MAX, limit: qACmin, draw: 0n })
      : encodeFunctionData({ abi: INVENTORY_SOLVER_ABI, functionName: "executeSwapFillAndRedeem", args: [packOrder(order) as never, entry.announce.sig, fillAmount, paid, qACmin, swap] });
    const tag = `redeem ${orderHash} pay ${paid} of ${k.out} (bought for ≤${fmtUnits(maxIn, 6)} USD₮0, pool ${k.fee}) for ${fmtUnits(received, 18)} USDRIF → redeemTP ≥${fmtUnits(qACmin, 18)} RIF (alt ${alt ?? "none"})${this.premium(order)}`;
    return { fn: "executeSwapFillAndRedeem", data, fillAmount, paid, payToken: k.out, received, recvToken: t.usdrif, spendUsd6: usdt0In, spendScales: false, redeemedUsdrif: received, qACmin, shape, tag, execFee: cap.execFee, ...this.v2Value(cap.execFee) };
  }

  /**
   * → RIF: paid out of the solver's RIF float and refilled in the same tx
   * (`executeFillSwapAndRedeem`): the maker's USD₮0 swapped to USDRIF (`k.via`) or its
   * USDRIF as is, redeemed with `qACmin` ≥ the RIF paid. A USDRIF → RIF sell the float
   * cannot cover goes swap-funded instead, when `REDEEM_SWAP_OUT` lists RIF.
   */
  private async planRif(entry: BookEntry, k: Extract<RedeemKind, { kind: "rifOut" }>, fillable: bigint, gasPrice: bigint): Promise<FillPlan | FillOutcome> {
    const { cfg, chain, rc } = this;
    const { orderHash } = entry;
    const order = entry.announce.order;
    const t = cfg.tokens;
    const payIn = order.legsIn[0]!.token;

    // 1. Size by the RIF float — the solver's and what the funder (the EOA) can lend —,
    //    the RIF per-fill cap and window budget.
    const [cap, fund] = await Promise.all([this.capacity(t.rif), this.funderRif()]);
    let pv = await previewFill(chain, cfg.lens, order, fillable, this.solver, gasPrice);
    const paidFull = pv.paid[0] ?? 0n;
    const capPaid = [cap.bal + (this.rc.v2 ? 0n : fund.available), cap.maxFill, cap.window].reduce((a, b) => (a < b ? a : b));
    if (paidFull > capPaid && k.via === undefined) {
      const sk = this.swapKind(t.rif);
      if (sk && sk.kind === "swapOut") return this.planSwap(entry, sk, fillable, gasPrice);
    }
    const sized = this.sizeFill(orderHash, order, fillable, paidFull, capPaid, `RIF float ${fmtUnits(cap.bal, 18)} + ${fmtUnits(fund.available, 18)} from the funder${fund.note ? ` (${fund.note})` : ""}, per-fill cap ${fmtUnits(cap.maxFill, 18)}, window left ${fmtUnits(cap.window, 18)} RIF`, cap.maxFill);
    if (typeof sized !== "bigint") return sized;
    const fillAmount = sized;
    if (fillAmount !== fillable) pv = await previewFill(chain, cfg.lens, order, fillAmount, this.solver, gasPrice);
    const paid = pv.paid[0] ?? 0n;
    const received = pv.received[0] ?? 0n;
    if (paid === 0n || received === 0n) return this.fallback(orderHash, "zero-sized preview", true);
    if (paid > capPaid) return this.fallback(orderHash, "re-preview above the solver's capacity");

    // 2. The refill: what the maker's token redeems to, at MoC's execution price.
    const rs = rc.rifSlippageBps;
    const [pACtp, swapped] = await Promise.all([mocPACtp(chain, cfg), k.via === undefined ? Promise.resolve(received) : quoteSingle(chain, cfg, t.usdt0, t.usdrif, k.via, received)]);
    const minUsdrif = k.via === undefined ? received : (swapped * (10_000n - rs)) / 10_000n;
    const refill = (minUsdrif * 10n ** 18n) / pACtp;
    const qACmin = RedeemFiller.floorRif(refill, rs);
    const value = (swapped * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 12n;
    if (value < rc.minFillUsd6) return this.fallback(orderHash, `below REDEEM_MIN_FILL_USD (${fmtUnits(value, 6)} < ${fmtUnits(rc.minFillUsd6, 6)})`, true);
    if (cap.rbtc < cap.execFee) return this.fallback(orderHash, `solver RBTC float ${cap.rbtc} wei below one exec fee ${cap.execFee}`);
    const blocker = await mocRedeemBlocker(chain, cfg, refill);
    if (blocker) return this.fallback(orderHash, blocker);

    // 3. Price: the payout must fit under the refill floor (the contract refuses more).
    if (paid > qACmin) {
      const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => pd * received <= qACmin * rv);
      return this.fallback(orderHash, `the order asks ${fmtUnits(paid, 18)} RIF, above the ≥${fmtUnits(qACmin, 18)} RIF its redemption refills`, true, at);
    }

    // 4. The subsidy: the RIF paid (at MoC's price) + gas + exec fee against the USDRIF redeemed.
    const spendUsd6 = (paid * pACtp) / 10n ** 18n / 10n ** 12n;
    const shape = this.shape(t.rif, payIn);
    const pre = await this.preSubsidy(orderHash, shape, rc.rifGasEstimate, gasPrice, cap.execFee, spendUsd6, swapped);
    if (pre) return pre;

    const swap =
      k.via === undefined
        ? { venue: zeroAddress, tokenIn: zeroAddress, amountIn: 0n, data: "0x" as Hex }
        : {
            venue: cfg.uniswap.router,
            tokenIn: t.usdt0,
            amountIn: 0n,
            data: encodeFunctionData({
              abi: SWAP_ROUTER02_ABI,
              functionName: "exactInputSingle",
              args: [{ tokenIn: t.usdt0, tokenOut: t.usdrif, fee: k.via, recipient: this.solver, amountIn: received, amountOutMinimum: minUsdrif, sqrtPriceLimitX96: 0n }],
            }),
          };
    // The shortfall the solver's own RIF leaves, drawn from the funder in the fill tx.
    const fromFunder = this.rc.v2 ? paid : paid > cap.bal ? paid - cap.bal : 0n;
    let data: Hex;
    let how = k.via === undefined ? `${fmtUnits(received, 18)} USDRIF` : `${fmtUnits(received, 6)} USD₮0 → ≥${fmtUnits(minUsdrif, 18)} USDRIF`;
    if (!this.rc.v2) {
      data = encodeFunctionData({ abi: INVENTORY_SOLVER_ABI, functionName: "executeFillSwapAndRedeem", args: [packOrder(order) as never, entry.announce.sig, fillAmount, paid, qACmin, fromFunder, swap] });
    } else if (k.via === undefined) {
      // The maker's USDRIF is what the fill redeems.
      data = this.v2Data(entry, fillAmount, paid, { kind: 0, draw: paid }, { kind: 1, qTP: MAX, limit: qACmin, draw: 0n });
    } else {
      // v2 values the maker's USD₮0 at par against the RIF at MoC's price: never pay more.
      if ((paid * pACtp) / 10n ** 18n > received * 10n ** 12n) return this.fallback(orderHash, `the order asks ${fmtUnits(paid, 18)} RIF, worth more than its ${fmtUnits(received, 6)} USD₮0 at MoC's price`, true);
      const usdrif = await this.funderAvailable(t.usdrif);
      if (usdrif.available >= minUsdrif) {
        // No swap: the maker's USD₮0 goes to inventory and this EOA's USDRIF is redeemed.
        data = this.v2Data(entry, fillAmount, paid, { kind: 0, draw: paid }, { kind: 1, qTP: minUsdrif, limit: qACmin, draw: minUsdrif });
        how = `${fmtUnits(received, 6)} USD₮0 (kept; ${fmtUnits(minUsdrif, 18)} USDRIF of the EOA redeemed)`;
      } else {
        // Not enough USDRIF in the EOA: swap the maker's USD₮0 in the fill, as v1 does.
        data = this.v2Data(entry, fillAmount, paid, { kind: 2, draw: paid, swap }, { kind: 1, qTP: MAX, limit: qACmin, draw: 0n });
      }
    }
    const tag = `redeem ${orderHash} pay ${fmtUnits(paid, 18)} RIF from the float${fromFunder ? ` (${fmtUnits(fromFunder, 18)} drawn from the funder)` : ""} for ${how} → redeemTP ≥${fmtUnits(qACmin, 18)} RIF${this.premium(order)}`;
    return { fn: "executeFillSwapAndRedeem", data, fillAmount, paid, payToken: t.rif, received, recvToken: payIn, spendUsd6, spendScales: true, redeemedUsdrif: swapped, qACmin, shape, tag, execFee: cap.execFee, ...this.v2Value(cap.execFee) };
  }

  /**
   * RIF → USD₮0 / X: the maker's RIF minted to USDRIF in the fill tx (`executeFillAndMint`;
   * `executeSwapFillAndMint` pays X bought with USD₮0 as {@link planSwap} does). "Par" is the
   * RIF's value at MoC's price — the contract refuses to spend more USD₮0 — and the payout
   * is never above the best other route's for the same RIF.
   */
  private async planRifIn(entry: BookEntry, k: Extract<RedeemKind, { kind: "rifIn" }>, fillable: bigint, gasPrice: bigint): Promise<FillPlan | FillOutcome> {
    const { cfg, chain, rc } = this;
    const { orderHash } = entry;
    const order = entry.announce.order;
    const t = cfg.tokens;
    const out = k.out;
    const payToken = out?.token ?? t.usdt0;
    const maxInOf = (usdt0: bigint) => (usdt0 * (10_000n + rc.rifSlippageBps) + 9_999n) / 10_000n;
    // The USD₮0 a payout costs: itself, or the swap buying it (quote, and its allowance).
    const costOf = async (paid: bigint) => {
      const quoted = out ? await quoteSingleOut(chain, cfg, t.usdt0, out.token, out.fee, paid) : paid;
      return { quoted, max: out ? maxInOf(quoted) : paid };
    };

    // 1. Size by the USD₮0 the fill spends: the float, the per-fill cap and the window.
    const cap = await this.capacity(t.usdt0, OPER_MINT_TP);
    const capPaid = [cap.bal, cap.maxFill, cap.window].reduce((a, b) => (a < b ? a : b));
    let pv = await previewFill(chain, cfg.lens, order, fillable, this.solver, gasPrice);
    let paid = pv.paid[0] ?? 0n;
    let received = pv.received[0] ?? 0n;
    if (paid === 0n || received === 0n) return this.fallback(orderHash, "zero-sized preview", true);
    let cost = await costOf(paid);
    const fullCost = cost.max;
    let fillAmount = fillable;
    if (cost.max > capPaid) {
      const sized = this.sizeFill(orderHash, order, fillable, cost.max, capPaid, `float ${fmtUnits(cap.bal, 6)}, per-fill cap ${fmtUnits(cap.maxFill, 6)}, window left ${fmtUnits(cap.window, 6)} USD₮0`, cap.maxFill);
      if (typeof sized !== "bigint") return sized;
      fillAmount = sized;
      pv = await previewFill(chain, cfg.lens, order, fillAmount, this.solver, gasPrice);
      paid = pv.paid[0] ?? 0n;
      received = pv.received[0] ?? 0n;
      if (paid === 0n || received === 0n) return this.fallback(orderHash, "zero-sized preview", true);
      cost = await costOf(paid);
      if (cost.max > capPaid) return this.fallback(orderHash, "re-preview above the solver's capacity");
    }
    if (cost.quoted < rc.minFillUsd6) return this.fallback(orderHash, `below REDEEM_MIN_FILL_USD (${fmtUnits(cost.quoted, 6)} < ${fmtUnits(rc.minFillUsd6, 6)} USD₮0)`, fullCost < rc.minFillUsd6);

    // 2. The mint must be possible now.
    if (cap.rbtc < cap.execFee) return this.fallback(orderHash, `solver RBTC float ${cap.rbtc} wei below one exec fee ${cap.execFee}`);
    const blocker = await mocMintBlocker(chain, cfg);
    if (blocker) return this.fallback(orderHash, blocker);

    // 3. Price: the USD₮0 spent never above the RIF's MoC value, the payout never above
    //    the best other route's for this RIF.
    const pACtp = await mocPACtp(chain, cfg);
    const valueUsdrif = (received * pACtp) / 10n ** 18n;
    const par = valueUsdrif / 10n ** 12n;
    if (cost.max > par) {
      const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => cost.max * pd * 10n ** 30n <= paid * rv * pACtp);
      return this.fallback(orderHash, `the payout costs up to ${fmtUnits(cost.max, 6)} USD₮0, above the ${fmtUnits(received, 18)} RIF's MoC value ${fmtUnits(par, 6)}`, true, at);
    }
    const alt = await this.deps.altGross(t.rif, payToken, received).catch(() => undefined);
    if (alt !== undefined && paid > alt) {
      const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => pd * received <= alt * rv);
      return this.fallback(orderHash, `the order asks ${paid} of ${payToken}, above the best other route's ${alt} for ${fmtUnits(received, 18)} RIF`, true, at);
    }

    // 4. The subsidy: the USD₮0 spent + gas + exec fee against the RIF's mint value.
    const shape = this.shape(payToken, t.rif);
    const pre = await this.preSubsidy(orderHash, shape, out ? rc.swapGasEstimate : rc.mintGasEstimate, gasPrice, cap.execFee, cost.quoted, valueUsdrif);
    if (pre) return pre;

    // qTP: the RIF's value less the MoC fee and the slippage allowance (MoC refunds the RIF it does not use).
    const qTP = RedeemFiller.floorRif(valueUsdrif, rc.slippageBps);
    const sig = entry.announce.sig;
    let fn: MintFn;
    let data: Hex;
    if (out) {
      const swap = {
        venue: cfg.uniswap.router,
        tokenIn: t.usdt0,
        amountIn: cost.max,
        data: encodeFunctionData({
          abi: SWAP_ROUTER02_ABI,
          functionName: "exactOutputSingle",
          args: [{ tokenIn: t.usdt0, tokenOut: out.token, fee: out.fee, recipient: this.solver, amountOut: paid, amountInMaximum: cost.max, sqrtPriceLimitX96: 0n }],
        }),
      };
      fn = "executeSwapFillAndMint";
      data = this.rc.v2
        ? this.v2Data(entry, fillAmount, paid, { kind: 1, draw: cost.max, swap }, { kind: 2, qTP, limit: MAX, draw: 0n })
        : encodeFunctionData({ abi: INVENTORY_SOLVER_ABI, functionName: fn, args: [packOrder(order) as never, sig, fillAmount, paid, qTP, swap] });
    } else {
      fn = "executeFillAndMint";
      data = this.rc.v2
        ? this.v2Data(entry, fillAmount, paid, { kind: 0, draw: paid }, { kind: 2, qTP, limit: MAX, draw: 0n })
        : encodeFunctionData({ abi: INVENTORY_SOLVER_ABI, functionName: fn, args: [packOrder(order) as never, sig, fillAmount, paid, qTP] });
    }
    const how = out ? `${paid} of ${out.token} (bought for ≤${fmtUnits(cost.max, 6)} USD₮0, pool ${out.fee})` : `${fmtUnits(paid, 6)} USD₮0`;
    const tag = `mint ${orderHash} pay ${how} for ${fmtUnits(received, 18)} RIF → mintTP ${fmtUnits(qTP, 18)} USDRIF (alt ${alt ?? "none"})${this.premium(order)}`;
    return { fn, data, fillAmount, paid, payToken, received, recvToken: t.rif, spendUsd6: cost.quoted, spendScales: !out, redeemedUsdrif: valueUsdrif, qACmin: 0n, qTP, shape, tag, execFee: cap.execFee, ...this.v2Value(cap.execFee) };
  }

  /**
   * → USDRIF: paid out of the solver's USDRIF float and refilled in the same tx
   * (`executeFillSwapAndMint`) — the mirror of {@link planRif}: the maker's USD₮0 swapped to
   * RIF (`k.via`) or its RIF as is, minted for at least the USDRIF paid.
   */
  private async planUsdrifOut(entry: BookEntry, k: Extract<RedeemKind, { kind: "usdrifOut" }>, fillable: bigint, gasPrice: bigint): Promise<FillPlan | FillOutcome> {
    const { cfg, chain, rc } = this;
    const { orderHash } = entry;
    const order = entry.announce.order;
    const t = cfg.tokens;
    const payIn = order.legsIn[0]!.token;

    // 1. Size by the USDRIF float — the solver's and what the funder can lend —, the
    //    USDRIF per-fill cap and window budget.
    const [cap, fund] = await Promise.all([this.capacity(t.usdrif, OPER_MINT_TP), this.funderAvailable(t.usdrif)]);
    let pv = await previewFill(chain, cfg.lens, order, fillable, this.solver, gasPrice);
    const paidFull = pv.paid[0] ?? 0n;
    const capPaid = [cap.bal + (this.rc.v2 ? 0n : fund.available), cap.maxFill, cap.window].reduce((a, b) => (a < b ? a : b));
    const sized = this.sizeFill(orderHash, order, fillable, paidFull, capPaid, `USDRIF float ${fmtUnits(cap.bal, 18)} + ${fmtUnits(fund.available, 18)} from the funder${fund.note ? ` (${fund.note})` : ""}, per-fill cap ${fmtUnits(cap.maxFill, 18)}, window left ${fmtUnits(cap.window, 18)} USDRIF`, cap.maxFill);
    if (typeof sized !== "bigint") return sized;
    const fillAmount = sized;
    if (fillAmount !== fillable) pv = await previewFill(chain, cfg.lens, order, fillAmount, this.solver, gasPrice);
    const paid = pv.paid[0] ?? 0n;
    const received = pv.received[0] ?? 0n;
    if (paid === 0n || received === 0n) return this.fallback(orderHash, "zero-sized preview", true);
    if (paid > capPaid) return this.fallback(orderHash, "re-preview above the solver's capacity");

    // 2. The refill: what the maker's RIF (or USD₮0 swapped to RIF) mints, at MoC's price.
    const rs = rc.rifSlippageBps;
    const [pACtp, swapped] = await Promise.all([mocPACtp(chain, cfg), k.via === undefined ? Promise.resolve(received) : quoteSingle(chain, cfg, t.usdt0, t.rif, k.via, received)]);
    const minRif = k.via === undefined ? received : (swapped * (10_000n - rs)) / 10_000n;
    const ceiling = RedeemFiller.floorRif((minRif * pACtp) / 10n ** 18n, rs);
    const valueUsdrif = (swapped * pACtp) / 10n ** 18n;
    const value = (valueUsdrif * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 12n;
    if (value < rc.minFillUsd6) return this.fallback(orderHash, `below REDEEM_MIN_FILL_USD (${fmtUnits(value, 6)} < ${fmtUnits(rc.minFillUsd6, 6)})`, true);
    if (cap.rbtc < cap.execFee) return this.fallback(orderHash, `solver RBTC float ${cap.rbtc} wei below one exec fee ${cap.execFee}`);
    const blocker = await mocMintBlocker(chain, cfg);
    if (blocker) return this.fallback(orderHash, blocker);

    // 3. Price: the payout must fit under what the mint surely refills.
    if (paid > ceiling) {
      const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => pd * received <= ceiling * rv);
      return this.fallback(orderHash, `the order asks ${fmtUnits(paid, 18)} USDRIF, above the ${fmtUnits(ceiling, 18)} USDRIF its mint refills`, true, at);
    }

    // 4. The subsidy: the USDRIF paid (at $1) + gas + exec fee against the RIF's mint value.
    const spendUsd6 = paid / 10n ** 12n;
    const shape = this.shape(t.usdrif, payIn);
    const pre = await this.preSubsidy(orderHash, shape, k.via === undefined ? rc.mintGasEstimate : rc.swapGasEstimate, gasPrice, cap.execFee, spendUsd6, valueUsdrif);
    if (pre) return pre;

    const swap =
      k.via === undefined
        ? { venue: zeroAddress, tokenIn: zeroAddress, amountIn: 0n, data: "0x" as Hex }
        : {
            venue: cfg.uniswap.router,
            tokenIn: t.usdt0,
            amountIn: 0n,
            data: encodeFunctionData({
              abi: SWAP_ROUTER02_ABI,
              functionName: "exactInputSingle",
              args: [{ tokenIn: t.usdt0, tokenOut: t.rif, fee: k.via, recipient: this.solver, amountIn: received, amountOutMinimum: minRif, sqrtPriceLimitX96: 0n }],
            }),
          };
    const fromFunder = this.rc.v2 ? paid : paid > cap.bal ? paid - cap.bal : 0n;
    // qTP = the payout: the float comes back whole, and MoC refunds the margin as RIF.
    const qTP = paid;
    const data = this.rc.v2
      ? this.v2Data(entry, fillAmount, paid, k.via === undefined ? { kind: 0, draw: paid } : { kind: 2, draw: paid, swap }, { kind: 2, qTP, limit: MAX, draw: 0n })
      : encodeFunctionData({ abi: INVENTORY_SOLVER_ABI, functionName: "executeFillSwapAndMint", args: [packOrder(order) as never, entry.announce.sig, fillAmount, paid, qTP, fromFunder, swap] });
    const how = k.via === undefined ? `${fmtUnits(received, 18)} RIF` : `${fmtUnits(received, 6)} USD₮0 → ≥${fmtUnits(minRif, 18)} RIF`;
    const tag = `mint ${orderHash} pay ${fmtUnits(paid, 18)} USDRIF from the float${fromFunder ? ` (${fmtUnits(fromFunder, 18)} drawn from the funder)` : ""} for ${how} → mintTP ${fmtUnits(qTP, 18)} USDRIF${this.premium(order)}`;
    return { fn: "executeFillSwapAndMint", data, fillAmount, paid, payToken: t.usdrif, received, recvToken: payIn, spendUsd6, spendScales: true, redeemedUsdrif: valueUsdrif, qACmin: 0n, qTP, shape, tag, execFee: cap.execFee, ...this.v2Value(cap.execFee) };
  }

  /** The pre-simulation subsidy check, or `undefined` when it fits. */
  private async preSubsidy(orderHash: Hex, shape: string, base: bigint, gasPrice: bigint, execFee: bigint, spendUsd6: bigint, redeemedUsdrif: bigint): Promise<FillOutcome | undefined> {
    const preCost = await this.deps.rbtcToUsd6(gasPrice * this.pricedGas(shape, base) + execFee);
    if (preCost === undefined) return this.fallback(orderHash, "cannot price gas in USD₮0");
    const preSubsidy = RedeemFiller.subsidyOf(spendUsd6, redeemedUsdrif, preCost);
    if (preSubsidy > this.subsidyLeftUsd6()) return this.fallback(orderHash, `subsidy budget spent (${fmtUnits(this.subsidySpentUsd6, 6)} of ${fmtUnits(this.rc.subsidyUsd6, 6)} USD; this fill needs ${fmtUnits(preSubsidy, 6)})`);
    return undefined;
  }

  /** v2 sends the exec fee with the fill (`msg.value`); v1 pays it from its own float. */
  private v2Value(execFee: bigint): { value?: bigint } {
    return this.rc.v2 ? { value: execFee } : {};
  }

  private premium(order: Order): string {
    const ex = exclusivityFor(order, this.solver, BigInt(Math.floor(Date.now() / 1000)));
    return ex.kind === "soft" ? ` (in-window outsider: +${ex.overrideBps} bps to the maker)` : "";
  }

  /** Simulate, size the gas, re-check the subsidy at the estimate, send. Any of the six entries. */
  private async send(entry: BookEntry, plan: FillPlan, gasPrice: bigint): Promise<FillOutcome> {
    const { cfg, chain } = this;
    const { orderHash } = entry;
    const order = entry.announce.order;
    const { data, tag, shape, received } = plan;

    // 6. Simulate the exact calldata from the operator.
    let simPaid = plan.paid;
    try {
      const sim = await chain.pub.call({ account: chain.me, to: this.solver, data, ...(plan.value ? { value: plan.value } : {}) });
      if (!sim.data) throw new Error("simulation returned no data");
      if (this.rc.v2) {
        const [paidAll] = decodeFunctionResult({ abi: REDEEM_V2_ABI, functionName: "fill", data: sim.data }) as readonly [readonly (readonly bigint[])[], bigint];
        simPaid = paidAll[0]?.[0] ?? 0n;
      } else {
        const [paidArr] = decodeFunctionResult({ abi: INVENTORY_SOLVER_ABI, functionName: plan.fn, data: sim.data }) as readonly [readonly bigint[], bigint];
        simPaid = paidArr[0] ?? 0n;
      }
    } catch (e) {
      if (!cfg.dryRun) throw e;
      this.log(`[dry-run] [redeem] simulation reverted (operator not set?): ${e instanceof Error ? e.message.split("\n")[0] : e}`);
      this.log(`[dry-run] [redeem] would fill ${tag}`);
      return { orderHash, status: "dry-run", paid: plan.paid, received, strategy: "redeem" };
    }
    if (simPaid > plan.paid) throw new Error("simulation worse than preview");
    if (cfg.dryRun) {
      this.log(`[dry-run] [redeem] would fill ${tag} (simulation ok)`);
      return { orderHash, status: "dry-run", paid: simPaid, received, strategy: "redeem" };
    }
    const spend = plan.spendScales && plan.paid > 0n ? (plan.spendUsd6 * simPaid) / plan.paid : plan.spendUsd6;

    // 7. Gas limit = estimate × 1.25 within the shared budget; the subsidy re-checked at the estimate × r.
    const est = await chain.pub.estimateGas({ account: chain.me, to: this.solver, data, gasPrice, ...(plan.value ? { value: plan.value } : {}) });
    const gas = (est * GAS_LIMIT_PCT + 99n) / 100n;
    const room = this.guard.gasRoom(gas * gasPrice, Date.now());
    if (room) return this.fallback(orderHash, room);
    const realCost = await this.deps.rbtcToUsd6(gasPrice * this.gasRatios.priced(shape, est) + plan.execFee);
    if (realCost === undefined) return this.fallback(orderHash, "cannot price gas in USD₮0");
    const subsidy = RedeemFiller.subsidyOf(spend, plan.redeemedUsdrif, realCost);
    if (subsidy > this.subsidyLeftUsd6()) return this.fallback(orderHash, `subsidy budget spent at the estimate ${est} (needs ${fmtUnits(subsidy, 6)}, ${fmtUnits(this.subsidyLeftUsd6(), 6)} left)`);

    // 8. Send. The subsidy is reserved until the receipt settles it.
    const value = (plan.redeemedUsdrif * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 12n;
    const r = await broadcast(chain, this.guard, {
      to: this.solver,
      data,
      ...(plan.value ? { value: plan.value } : {}),
      gas,
      gasPrice,
      kind: "fill",
      strategy: "redeem",
      orderHash,
      expiry: order.expiry,
      gasMeter: { shape, estimate: est.toString() },
      info: {
        tag,
        payToken: plan.payToken,
        paid: simPaid.toString(),
        recvToken: plan.recvToken,
        received: received.toString(),
        // Before gas: the redemption's value less the payout's cost (the subsidy covers the rest).
        profitEst: (value - spend).toString(),
        profitToken: cfg.tokens.usdt0,
        route: plan.qTP !== undefined ? "mint" : "redemption",
        execFee: plan.execFee.toString(),
        ...(plan.qTP !== undefined ? { qTP: plan.qTP.toString() } : { qACmin: plan.qACmin.toString() }),
        ...(plan.fn !== "executeFillAndRedeem" ? { spendUsd6: spend.toString(), redeemedUsdrif: plan.redeemedUsdrif.toString() } : {}),
      },
    });
    switch (r.kind) {
      case "refused":
        return this.fallback(orderHash, r.reason);
      case "failed":
        throw new Error(r.reason);
      case "sent":
        this.state.reserved = [r.tx, subsidy.toString()];
        this.fallbacks.delete(lc(orderHash));
        this.persist();
        this.log(`→ [redeem] sent ${tag} tx ${r.tx} (gas limit ${gas} @ ${gasPrice} wei, estimate ${est}, subsidy ≤ ${fmtUnits(subsidy, 6)} USD)`);
        return { orderHash, status: "pending", tx: r.tx, paid: simPaid, received, strategy: "redeem", final: true };
    }
  }

  private async recheckAt(order: Order, gasPrice: bigint, paid: bigint, received: bigint, passes: (paid: bigint, received: bigint) => boolean): Promise<number | undefined> {
    if (isFixedPrice(order)) return undefined;
    try {
      const bumpNow = await previewBump(this.chain, this.cfg.lens, order, this.solver, gasPrice);
      return recheckAtMs(order, bumpNow, paid, received, BigInt(Math.floor(Date.now() / 1000)), passes);
    } catch {
      return undefined;
    }
  }

  // ── receipts, ops, floats ──────────────────────────────────────────────────

  /**
   * A redeem fill resolved: settle the subsidy to the receipt (a revert or a drop: the
   * gas burnt is the subsidy), record the fill and the MoC opId from its
   * `RedemptionInitiated` log.
   */
  async onResolved(res: Resolution): Promise<void> {
    const p = res.pending;
    if (p.strategy !== "redeem" || res.status === "waiting" || res.status === "timeout") return;
    if (this.state.reserved?.[0] === p.hash) delete this.state.reserved;
    const gasWei = res.gasCostWei ?? 0n;
    if (p.kind === "permit") {
      // A relayed maker permit ({@link relayPermit}): its gas is redemption-backing cost, no fill.
      this.addSubsidy((await this.deps.rbtcToUsd6(gasWei).catch(() => undefined)) ?? 0n);
      this.persist();
      return;
    }
    const execFee = BigInt(p.info?.execFee ?? "0");
    if (res.status === "success") {
      // Swap-funded / RIF-float fills carry their USD cost and the USDRIF they redeemed.
      const paid = BigInt(p.info?.spendUsd6 ?? p.info?.paid ?? "0");
      const received = BigInt(p.info?.redeemedUsdrif ?? p.info?.received ?? "0");
      const cost = (await this.deps.rbtcToUsd6(gasWei + execFee).catch(() => undefined)) ?? 0n;
      this.addSubsidy(RedeemFiller.subsidyOf(paid, received, cost));
      const mint = p.info?.qTP !== undefined;
      if (mint) {
        this.state.mintFills = (this.state.mintFills ?? 0) + 1;
        this.state.mintVolumeUsdrif = (BigInt(this.state.mintVolumeUsdrif ?? "0") + received).toString();
      } else {
        this.state.fills = (this.state.fills ?? 0) + 1;
        this.state.volumeUsdrif = (BigInt(this.state.volumeUsdrif ?? "0") + received).toString();
      }
      const op = this.opFromLogs(res.logs);
      if (op) {
        (this.state.ops ??= []).push({ opId: op.opId.toString(), tx: p.hash, qTP: op.qTP.toString(), qACmin: op.qACmin.toString(), at: Date.now(), ...(op.mint ? { mint: true as const } : {}) });
        if (this.state.ops.length > 200) this.state.ops.splice(0, this.state.ops.length - 200);
        this.log(
          op.mint
            ? `  [redeem] MoC op ${op.opId} queued: ≤${fmtUnits(op.qACmin, 18)} RIF → ${fmtUnits(op.qTP, 18)} USDRIF to the solver (mint)`
            : `  [redeem] MoC op ${op.opId} queued: ${fmtUnits(op.qTP, 18)} USDRIF → ≥${fmtUnits(op.qACmin, 18)} RIF to the solver`,
        );
      } else {
        this.log(`  [redeem] ${p.hash}: no ${mint ? "MintInitiated" : "RedemptionInitiated"} log in the receipt (op not tracked)`);
      }
    } else {
      // Reverted / dropped: the gas is lost; it is part of what redemption-backing cost.
      const cost = (await this.deps.rbtcToUsd6(gasWei).catch(() => undefined)) ?? 0n;
      this.addSubsidy(cost);
    }
    this.persist();
  }

  private addSubsidy(usd6: bigint): void {
    this.state.subsidySpentUsd6 = (this.subsidySpentUsd6 + usd6).toString();
    if (this.subsidySpentUsd6 >= this.rc.subsidyUsd6) this.log(`[redeem] REDEMPTION_SUBSIDY_USD spent (${fmtUnits(this.subsidySpentUsd6, 6)} of ${fmtUnits(this.rc.subsidyUsd6, 6)}): redemption-backed fills stop; USDRIF sells fall back to the other routes`);
  }

  /** The solver's `RedemptionInitiated` / `MintInitiated` in a receipt's logs (for a mint, `qACmin` carries its `qACmax`). */
  opFromLogs(logs: Resolution["logs"]): { opId: bigint; qTP: bigint; qACmin: bigint; mint?: true } | undefined {
    for (const l of logs ?? []) {
      if (lc(l.address) !== lc(this.solver)) continue;
      try {
        const ev = decodeEventLog({ abi: INVENTORY_SOLVER_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
        if (ev.eventName === "RedemptionInitiated") return { opId: ev.args.opId, qTP: ev.args.qTP, qACmin: ev.args.qACmin };
        if (ev.eventName === "MintInitiated") return { opId: ev.args.opId, qTP: ev.args.qTP, qACmin: ev.args.qACmax, mint: true };
      } catch {
        // another event of the solver
      }
    }
    return undefined;
  }

  /** A USDRIF → USD₮0 fill mined by another strategy: counted as NOT redemption-backed (B.8 watches it). */
  noteOtherFill(p: PendingTx): void {
    if (p.kind !== "fill" || p.strategy === "redeem" || !p.info) return;
    if (lc(p.info.recvToken ?? "") !== lc(this.cfg.tokens.usdrif) || lc(p.info.payToken ?? "") !== lc(this.cfg.tokens.usdt0)) return;
    this.state.otherFills = (this.state.otherFills ?? 0) + 1;
    this.state.otherVolumeUsdrif = (BigInt(this.state.otherVolumeUsdrif ?? "0") + BigInt(p.info.received ?? "0")).toString();
    this.persist();
  }

  /** Drop the ops the queue head has passed (FIFO: `opId < firstOperId()` ⟺ executed or refunded). At most every `everyMs`. */
  async refreshOps(now: number = Date.now(), everyMs = 30_000): Promise<void> {
    const ops = this.state.ops;
    if (!ops?.length || now - this.opsCheckedAt < everyMs) return;
    this.opsCheckedAt = now;
    const first = await this.chain.pub.readContract({ address: this.cfg.moc.queue, abi: MOC_QUEUE_ABI, functionName: "firstOperId" });
    const keep = ops.filter((o) => BigInt(o.opId) >= first);
    if (keep.length === ops.length) return;
    this.log(`[redeem] MoC op(s) ${ops.filter((o) => BigInt(o.opId) < first).map((o) => o.opId).join(", ")} executed: their RIF / USDRIF is on the solver`);
    this.state.opsDone = (this.state.opsDone ?? 0) + (ops.length - keep.length);
    this.state.ops = keep;
    this.persist();
  }

  /** Read the solver's floats (cached in {@link floats}). */
  async readFloats(now: number = Date.now()): Promise<SolverFloats> {
    const { cfg, chain } = this;
    const s = this.solver;
    const [cap, rif, usdrif, fund, pos] = await Promise.all([this.capacity(), balanceOf(chain, cfg.tokens.rif, s), balanceOf(chain, cfg.tokens.usdrif, s), this.funderRif(), this.rifPosition()]);
    this.floats = {
      at: now,
      usdt0: cap.bal,
      rbtc: cap.rbtc,
      rif,
      usdrif,
      maxFill: cap.maxFill,
      execFee: cap.execFee,
      funderRif: fund.available,
      funderApproved: fund.allowance > 0n,
      lowUsdt0: cap.bal < (this.rc.v2 ? this.rc.minFillUsd6 : cap.maxFill),
      lowRbtc: cap.rbtc < cap.execFee * LOW_RBTC_OPS,
      rifTarget: pos.target,
      rifPosition: pos.position,
    };
    return this.floats;
  }

  /** The `/health` block (JSON-safe). */
  health(): Record<string, unknown> {
    const mode = this.rifMode();
    const f = this.floats;
    const st = this.state;
    return {
      solver: this.solver,
      floats: f
        ? {
            readAt: new Date(f.at).toISOString(),
            usdt0: fmtUnits(f.usdt0, 6),
            rbtc: fmtUnits(f.rbtc, 18),
            rif: fmtUnits(f.rif, 18),
            usdrif: fmtUnits(f.usdrif, 18),
            maxFillUsdt0: fmtUnits(f.maxFill, 6),
            execFeeWei: f.execFee.toString(),
            funderRif: fmtUnits(f.funderRif, 18),
            funderApproved: f.funderApproved,
            lowUsdt0: f.lowUsdt0,
            lowRbtc: f.lowRbtc,
          }
        : null,
      // RIF-target mode: off, or the target, the solver's own RIF against it (as last read)
      // and whether the USDRIF sells that build it are still taken.
      rifTargetMode:
        mode.kind === "off"
          ? { on: false }
          : {
              on: true,
              source: mode.source,
              ...(mode.kind === "share" ? { targetShare: `${Number(mode.bps) / 100}%` } : {}),
              // A share's RIF figure is as of the last float read; an amount is the setting itself.
              ...(mode.kind === "amount" ? { targetRif: fmtUnits(mode.rif, 18) } : f ? { targetRif: fmtUnits(f.rifTarget, 18) } : {}),
              ...(f && (mode.kind === "share" || f.rifTarget === mode.rif) ? { positionRif: fmtUnits(f.rifPosition, 18), roomRif: fmtUnits(f.rifTarget > f.rifPosition ? f.rifTarget - f.rifPosition : 0n, 18), buildingWithUsdrifSells: f.rifPosition < f.rifTarget } : {}),
            },
      pendingOpIds: (st.ops ?? []).map((o) => o.opId),
      opsExecuted: st.opsDone ?? 0,
      subsidySpentUsd: fmtUnits(this.subsidySpentUsd6, 6),
      subsidyReservedUsd: fmtUnits(this.reservedUsd6, 6),
      subsidyBudgetUsd: fmtUnits(this.rc.subsidyUsd6, 6),
      subsidyExhausted: this.subsidyLeftUsd6() === 0n,
      redemptionBacked: { fills: st.fills ?? 0, volumeUsdrif: fmtUnits(BigInt(st.volumeUsdrif ?? "0"), 18) },
      mintBacked: { fills: st.mintFills ?? 0, volumeUsdrif: fmtUnits(BigInt(st.mintVolumeUsdrif ?? "0"), 18) },
      notRedemptionBacked: { fills: st.otherFills ?? 0, volumeUsdrif: fmtUnits(BigInt(st.otherVolumeUsdrif ?? "0"), 18) },
    };
  }

  /** What the funder can lend a RIF fill now ({@link funderAvailable} of RIF). */
  funderRif(): ReturnType<RedeemFiller["funderAvailable"]> {
    return this.funderAvailable(this.cfg.tokens.rif);
  }

  /**
   * What the funder can lend a float fill of `token` (RIF or USDRIF) now:
   * `min(balance, allowance to the solver)`. The EOA's spot reserve of the token is NOT held
   * back (2026-12-03): one pile serves both, a redemption-backed fill takes precedence, and
   * the loan comes back by {@link funderReturnCall} once MoC has refilled the solver. 0 with
   * no funder set.
   */
  async funderAvailable(token: Address): Promise<{ funder: Address; available: bigint; balance: bigint; allowance: bigint; note?: string }> {
    const { chain } = this;
    const funder = (await chain.pub.readContract({ address: this.solver, abi: INVENTORY_SOLVER_ABI, functionName: "funder" })) as Address;
    if (lc(funder) === lc(zeroAddress)) return { funder, available: 0n, balance: 0n, allowance: 0n, note: "no funder set" };
    const [balance, allowance] = await Promise.all([balanceOf(chain, token, funder), allowanceFrom(chain, token, funder, this.solver)]);
    const available = balance < allowance ? balance : allowance;
    const note = allowance === 0n && balance > 0n ? "the funder has not approved the solver (approve-solver-rif)" : undefined;
    return { funder, available, balance, allowance, ...(note ? { note } : {}) };
  }

  /**
   * The operator's `returnToFunder` of the first loan the solver can pay back now (RIF, then
   * USDRIF): `min(owed, balance)`, when this EOA is the funder and the amount is worth at
   * least REDEEM_MIN_FILL_USD (RIF at MoC's price) — so the redemptions' refills land back
   * in the one wallet the other strategies and the RIF band see. `undefined` = nothing to return.
   */
  async funderReturnCall(): Promise<{ to: Address; data: Hex; token: Address; amount: bigint } | undefined> {
    const { cfg, chain } = this;
    if (this.rc.v2) {
      // v2: whatever its executed MoC ops left on the solver goes back in one sweep.
      const tokens = [cfg.tokens.rif, cfg.tokens.usdrif, cfg.tokens.usdt0];
      const [bals, pACtp] = await Promise.all([Promise.all(tokens.map((tk) => balanceOf(chain, tk, this.solver))), mocPACtp(chain, cfg)]);
      const usd18 = (bals[0]! * pACtp) / 10n ** 18n + bals[1]! + bals[2]! * 10n ** 12n;
      if (usd18 < this.rc.minFillUsd6 * 10n ** 12n) return undefined;
      const data = encodeFunctionData({ abi: REDEEM_V2_ABI, functionName: "sweepToFunder", args: [tokens] });
      return { to: this.solver, data, token: cfg.tokens.rif, amount: bals[0]! };
    }
    const funder = (await chain.pub.readContract({ address: this.solver, abi: INVENTORY_SOLVER_ABI, functionName: "funder" })) as Address;
    if (lc(funder) !== lc(chain.me)) return undefined;
    for (const token of [cfg.tokens.rif, cfg.tokens.usdrif]) {
      const [owed, bal] = await Promise.all([
        chain.pub.readContract({ address: this.solver, abi: INVENTORY_SOLVER_ABI, functionName: "owedToFunder", args: [funder, token] }) as Promise<bigint>,
        balanceOf(chain, token, this.solver),
      ]);
      const amount = owed < bal ? owed : bal;
      if (amount === 0n) continue;
      const usd18 = token === cfg.tokens.rif ? (amount * (await mocPACtp(chain, cfg))) / 10n ** 18n : amount;
      if (usd18 < this.rc.minFillUsd6 * 10n ** 12n) continue;
      const data = encodeFunctionData({ abi: INVENTORY_SOLVER_ABI, functionName: "returnToFunder", args: [token, amount] });
      return { to: this.solver, data, token, amount };
    }
    return undefined;
  }

  /**
   * RIF back from the solver to this EOA. As the solver's funder: the operator's
   * `returnToFunder` of what the EOA lent and is owed (`min(owed, balance)`) — the RIF loan,
   * else the USDRIF loan (a second call returns the other). Otherwise, or with nothing owed,
   * the owner's `withdraw` of the RIF (returned for the owner to send when this EOA is not
   * the owner: `sendable` false).
   */
  async withdrawRifCall(): Promise<{ to: Address; data: Hex; amount: bigint; owner: Address; sendable: boolean }> {
    const { cfg, chain } = this;
    if (this.rc.v2) {
      const amount = await balanceOf(chain, cfg.tokens.rif, this.solver);
      const data = encodeFunctionData({ abi: REDEEM_V2_ABI, functionName: "sweepToFunder", args: [[cfg.tokens.rif, cfg.tokens.usdrif, cfg.tokens.usdt0]] });
      return { to: this.solver, data, amount, owner: chain.me, sendable: true };
    }
    const [amount, owner, funder] = await Promise.all([
      balanceOf(chain, cfg.tokens.rif, this.solver),
      chain.pub.readContract({ address: this.solver, abi: INVENTORY_SOLVER_ABI, functionName: "owner" }) as Promise<Address>,
      chain.pub.readContract({ address: this.solver, abi: INVENTORY_SOLVER_ABI, functionName: "funder" }) as Promise<Address>,
    ]);
    if (lc(funder) === lc(chain.me)) {
      for (const token of [cfg.tokens.rif, cfg.tokens.usdrif]) {
        const [owed, bal] = await Promise.all([
          chain.pub.readContract({ address: this.solver, abi: INVENTORY_SOLVER_ABI, functionName: "owedToFunder", args: [funder, token] }) as Promise<bigint>,
          token === cfg.tokens.rif ? Promise.resolve(amount) : balanceOf(chain, token, this.solver),
        ]);
        const back = owed < bal ? owed : bal;
        if (back === 0n) continue;
        const data = encodeFunctionData({ abi: INVENTORY_SOLVER_ABI, functionName: "returnToFunder", args: [token, back] });
        return { to: this.solver, data, amount: back, owner, sendable: true };
      }
    }
    const data = encodeFunctionData({ abi: INVENTORY_SOLVER_ABI, functionName: "withdraw", args: [cfg.tokens.rif, amount, chain.me] });
    return { to: this.solver, data, amount, owner, sendable: lc(owner) === lc(chain.me) };
  }

  /**
   * The EOA's one-time approval of the solver so float fills can draw on its RIF — and, with
   * `REDEEM_MINT_FILL`, its USDRIF: the first one missing (one tx at a time; call again for
   * the next), `undefined` when all are granted.
   */
  async approveRifCall(): Promise<{ to: Address; data: Hex } | undefined> {
    const { cfg, chain } = this;
    const tokens = this.rc.v2 ? [cfg.tokens.rif, cfg.tokens.usdrif, cfg.tokens.usdt0] : this.rc.mintFill ? [cfg.tokens.rif, cfg.tokens.usdrif] : [cfg.tokens.rif];
    for (const token of tokens) {
      if ((await allowanceFrom(chain, token, chain.me, this.solver)) >= 2n ** 128n) continue;
      return { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [this.solver, 2n ** 256n - 1n] }) };
    }
    return undefined;
  }

  /** Whether this strategy quotes `tokenIn → tokenOut` ({@link kindOfPair}). */
  quotes(tokenIn: Address, tokenOut: Address): boolean {
    return this.kindOfPair(tokenIn, tokenOut) !== undefined;
  }

  /**
   * The QUOTE candidate (./quote.ts) for `amountIn` of `tokenIn` → `tokenOut`, PULL delivery
   * (the solver fills a plain order as `msg.sender`), every amount in `tokenOut` units:
   *  • USDRIF → USD₮0: `grossOut` = the redemption's value (USDRIF at $1 less the MoC fee);
   *  • USDRIF → X: what that value buys of X on the swap's pool;
   *  • → RIF: the refill floor — the RIF the redeemed USDRIF delivers less fee and
   *    REDEEM_RIF_SLIPPAGE_BPS (a fill may not pay more), so the subsidy room covers at
   *    most the gas, never RIF beyond the refill;
   *  • RIF → USD₮0 / X: the RIF's mint value (MoC's price less the fee), as USD₮0 or bought as X;
   *  • → USDRIF: the mint's refill floor, the mirror of → RIF.
   * `costOut` = gas + exec fee; `subsidyRoomOut` = what the budget can add, so the quoter can
   * match the best other route ({@link Quoter}). Capped by the solver's capacity.
   */
  async quote(amountIn: bigint, gasPrice: bigint, tokenIn: Address = this.cfg.tokens.usdrif, tokenOut: Address = this.cfg.tokens.usdt0, permit = false): Promise<Verdict<{ candidate: PricedCandidate & { subsidyRoomOut: bigint } }>> {
    // A gasless maker: the EOA relays the permit in its own tx first ({@link relayPermit}), its gas on the fill's.
    const extraGas = permit ? this.cfg.policy.spot.permitGas : 0n;
    const k = this.kindOfPair(tokenIn, tokenOut);
    if (!k) return { ok: false, reason: "redeem: not a redeemable pair" };
    if (k.kind === "rifOut") {
      const v = await this.quoteRif(amountIn, gasPrice, extraGas, k);
      if (v.ok || k.via !== undefined) return v;
      // A USDRIF → RIF sell the float cannot cover: swap-funded, when RIF is listed.
      const sk = this.swapKind(tokenOut);
      return sk && sk.kind === "swapOut" ? this.quoteSwap(amountIn, gasPrice, extraGas, sk) : v;
    }
    if (k.kind === "swapOut") return this.quoteSwap(amountIn, gasPrice, extraGas, k);
    if (k.kind === "rifIn") return this.quoteRifIn(amountIn, gasPrice, extraGas, k);
    if (k.kind === "usdrifOut") return this.quoteUsdrifOut(amountIn, gasPrice, extraGas, k);
    const [cap, room] = await Promise.all([this.capacity(), this.rifRoomUsd6()]);
    if (room && room.usd6 < this.rc.minFillUsd6) return { ok: false, reason: `redeem: RIF float at its target (${room.note})` };
    const capOut = [cap.bal, cap.maxFill, cap.window, ...(room ? [room.usd6] : [])].reduce((a, b) => (a < b ? a : b));
    const value = (amountIn * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 12n;
    if (value < this.rc.minFillUsd6) return { ok: false, reason: "redeem: below REDEEM_MIN_FILL_USD" };
    if (cap.rbtc < cap.execFee) return { ok: false, reason: "redeem: solver RBTC float short" };
    const blocker = await mocRedeemBlocker(this.chain, this.cfg, await rifForUsdrif(this.chain, this.cfg, amountIn));
    if (blocker) return { ok: false, reason: `redeem: ${blocker}` };
    const gasUnits = this.pricedGas(this.shape());
    const costOut = await this.deps.rbtcToUsd6(gasPrice * (gasUnits + extraGas) + cap.execFee);
    if (costOut === undefined) return { ok: false, reason: "redeem: cannot price gas" };
    return { ok: true, candidate: { strategy: "redeem", delivery: "pull", grossOut: value, capOut, costOut, gasUnits: gasUnits + extraGas, ...(extraGas ? { permitGasUnits: extraGas } : {}), source: "redemption", subsidyRoomOut: this.subsidyLeftUsd6() } };
  }

  /** USDRIF → X: the redemption's value, bought as X on the swap's pool. */
  private async quoteSwap(amountIn: bigint, gasPrice: bigint, extraGas: bigint, k: Extract<RedeemKind, { kind: "swapOut" }>): Promise<Verdict<{ candidate: PricedCandidate & { subsidyRoomOut: bigint } }>> {
    const { cfg, chain, rc } = this;
    const value = (amountIn * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 12n;
    if (value < rc.minFillUsd6) return { ok: false, reason: "redeem: below REDEEM_MIN_FILL_USD" };
    const [cap, room] = await Promise.all([this.capacity(), this.rifRoomUsd6()]);
    if (room && room.usd6 < rc.minFillUsd6) return { ok: false, reason: `redeem: RIF float at its target (${room.note})` };
    if (cap.rbtc < cap.execFee) return { ok: false, reason: "redeem: solver RBTC float short" };
    const blocker = await mocRedeemBlocker(chain, cfg, await rifForUsdrif(chain, cfg, amountIn));
    if (blocker) return { ok: false, reason: `redeem: ${blocker}` };
    const grossOut = await quoteSingle(chain, cfg, cfg.tokens.usdt0, k.out, k.fee, value);
    if (grossOut === 0n) return { ok: false, reason: "redeem: the swap pool quotes nothing" };
    const gasUnits = this.pricedGas(this.shape(k.out), rc.swapGasEstimate);
    const costUsd6 = await this.deps.rbtcToUsd6(gasPrice * (gasUnits + extraGas) + cap.execFee);
    if (costUsd6 === undefined) return { ok: false, reason: "redeem: cannot price gas" };
    // The swap's USD₮0 is what the caps bound (with its slippage allowance on top).
    const capUsd6 = ([cap.bal, cap.maxFill, cap.window, ...(room ? [room.usd6] : [])].reduce((a, b) => (a < b ? a : b)) * 10_000n) / (10_000n + rc.rifSlippageBps);
    const toOut = (usd6: bigint) => (usd6 * grossOut) / value;
    return { ok: true, candidate: { strategy: "redeem", delivery: "pull", grossOut, capOut: toOut(capUsd6), costOut: toOut(costUsd6), gasUnits: gasUnits + extraGas, ...(extraGas ? { permitGasUnits: extraGas } : {}), source: "redemption", subsidyRoomOut: toOut(this.subsidyLeftUsd6()) } };
  }

  /** → RIF from the float: the refill floor of the USDRIF the maker's token becomes. */
  private async quoteRif(amountIn: bigint, gasPrice: bigint, extraGas: bigint, k: Extract<RedeemKind, { kind: "rifOut" }>): Promise<Verdict<{ candidate: PricedCandidate & { subsidyRoomOut: bigint } }>> {
    const { cfg, chain, rc } = this;
    const t = cfg.tokens;
    const rs = rc.rifSlippageBps;
    const [cap, fund, pACtp, swapped] = await Promise.all([this.capacity(t.rif), this.funderRif(), mocPACtp(chain, cfg), k.via === undefined ? Promise.resolve(amountIn) : quoteSingle(chain, cfg, t.usdt0, t.usdrif, k.via, amountIn)]);
    const value = (swapped * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 12n;
    if (value < rc.minFillUsd6) return { ok: false, reason: "redeem: below REDEEM_MIN_FILL_USD" };
    if (cap.rbtc < cap.execFee) return { ok: false, reason: "redeem: solver RBTC float short" };
    const minUsdrif = k.via === undefined ? swapped : (swapped * (10_000n - rs)) / 10_000n;
    let grossOut = RedeemFiller.floorRif((minUsdrif * 10n ** 18n) / pACtp, rs);
    // v2 values a maker's USD₮0 at par against the RIF at MoC's price: never quote more.
    if (this.rc.v2 && k.via !== undefined) {
      const par = (amountIn * 10n ** 30n) / pACtp;
      if (grossOut > par) grossOut = par;
    }
    const capOut = [cap.bal + (this.rc.v2 ? 0n : fund.available), cap.maxFill, cap.window].reduce((a, b) => (a < b ? a : b));
    if (capOut < grossOut) return { ok: false, reason: `redeem: RIF float (solver + funder) / caps ${fmtUnits(capOut, 18)} below the ticket's ${fmtUnits(grossOut, 18)} RIF` };
    const blocker = await mocRedeemBlocker(chain, cfg, grossOut);
    if (blocker) return { ok: false, reason: `redeem: ${blocker}` };
    const gasUnits = this.pricedGas(this.shape(t.rif, k.via === undefined ? t.usdrif : t.usdt0), rc.rifGasEstimate);
    const costUsd6 = await this.deps.rbtcToUsd6(gasPrice * (gasUnits + extraGas) + cap.execFee);
    if (costUsd6 === undefined) return { ok: false, reason: "redeem: cannot price gas" };
    const toRif = (usd6: bigint) => (usd6 * 10n ** 12n * 10n ** 18n) / pACtp;
    const costOut = toRif(costUsd6);
    const left = toRif(this.subsidyLeftUsd6());
    // The fill may never pay more RIF than the refill: the subsidy covers the gas at most.
    return { ok: true, candidate: { strategy: "redeem", delivery: "pull", grossOut, capOut, costOut, gasUnits: gasUnits + extraGas, ...(extraGas ? { permitGasUnits: extraGas } : {}), source: "redemption", subsidyRoomOut: left < costOut ? left : costOut } };
  }

  /** RIF → USD₮0 / X: the RIF's mint value, paid as USD₮0 or bought as X on its pool. */
  private async quoteRifIn(amountIn: bigint, gasPrice: bigint, extraGas: bigint, k: Extract<RedeemKind, { kind: "rifIn" }>): Promise<Verdict<{ candidate: PricedCandidate & { subsidyRoomOut: bigint } }>> {
    const { cfg, chain, rc } = this;
    const t = cfg.tokens;
    const [cap, pACtp, blocker] = await Promise.all([this.capacity(t.usdt0, OPER_MINT_TP), mocPACtp(chain, cfg), mocMintBlocker(chain, cfg)]);
    const value = (amountIn * pACtp * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 30n;
    if (value < rc.minFillUsd6) return { ok: false, reason: "redeem: below REDEEM_MIN_FILL_USD" };
    if (cap.rbtc < cap.execFee) return { ok: false, reason: "redeem: solver RBTC float short" };
    if (blocker) return { ok: false, reason: `redeem: ${blocker}` };
    const grossOut = k.out ? await quoteSingle(chain, cfg, t.usdt0, k.out.token, k.out.fee, value) : value;
    if (grossOut === 0n) return { ok: false, reason: "redeem: the swap pool quotes nothing" };
    const gasUnits = this.pricedGas(this.shape(k.out?.token ?? t.usdt0, t.rif), k.out ? rc.swapGasEstimate : rc.mintGasEstimate);
    const costUsd6 = await this.deps.rbtcToUsd6(gasPrice * (gasUnits + extraGas) + cap.execFee);
    if (costUsd6 === undefined) return { ok: false, reason: "redeem: cannot price gas" };
    const slip = k.out ? rc.rifSlippageBps : 0n;
    const capUsd6 = ([cap.bal, cap.maxFill, cap.window].reduce((a, b) => (a < b ? a : b)) * 10_000n) / (10_000n + slip);
    const toOut = (usd6: bigint) => (usd6 * grossOut) / value;
    return { ok: true, candidate: { strategy: "redeem", delivery: "pull", grossOut, capOut: toOut(capUsd6), costOut: toOut(costUsd6), gasUnits: gasUnits + extraGas, ...(extraGas ? { permitGasUnits: extraGas } : {}), source: "mint", subsidyRoomOut: toOut(this.subsidyLeftUsd6()) } };
  }

  /** → USDRIF from the float: the refill floor of the RIF the maker's token becomes, minted. */
  private async quoteUsdrifOut(amountIn: bigint, gasPrice: bigint, extraGas: bigint, k: Extract<RedeemKind, { kind: "usdrifOut" }>): Promise<Verdict<{ candidate: PricedCandidate & { subsidyRoomOut: bigint } }>> {
    const { cfg, chain, rc } = this;
    const t = cfg.tokens;
    const rs = rc.rifSlippageBps;
    const [cap, fund, pACtp, swapped, blocker] = await Promise.all([
      this.capacity(t.usdrif, OPER_MINT_TP),
      this.funderAvailable(t.usdrif),
      mocPACtp(chain, cfg),
      k.via === undefined ? Promise.resolve(amountIn) : quoteSingle(chain, cfg, t.usdt0, t.rif, k.via, amountIn),
      mocMintBlocker(chain, cfg),
    ]);
    const value = (swapped * pACtp * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 30n;
    if (value < rc.minFillUsd6) return { ok: false, reason: "redeem: below REDEEM_MIN_FILL_USD" };
    if (cap.rbtc < cap.execFee) return { ok: false, reason: "redeem: solver RBTC float short" };
    if (blocker) return { ok: false, reason: `redeem: ${blocker}` };
    const minRif = k.via === undefined ? swapped : (swapped * (10_000n - rs)) / 10_000n;
    const grossOut = RedeemFiller.floorRif((minRif * pACtp) / 10n ** 18n, rs);
    const capOut = [cap.bal + (this.rc.v2 ? 0n : fund.available), cap.maxFill, cap.window].reduce((a, b) => (a < b ? a : b));
    if (capOut < grossOut) return { ok: false, reason: `redeem: USDRIF float (solver + funder) / caps ${fmtUnits(capOut, 18)} below the ticket's ${fmtUnits(grossOut, 18)} USDRIF` };
    const gasUnits = this.pricedGas(this.shape(t.usdrif, k.via === undefined ? t.rif : t.usdt0), k.via === undefined ? rc.mintGasEstimate : rc.swapGasEstimate);
    const costUsd6 = await this.deps.rbtcToUsd6(gasPrice * (gasUnits + extraGas) + cap.execFee);
    if (costUsd6 === undefined) return { ok: false, reason: "redeem: cannot price gas" };
    const costOut = costUsd6 * 10n ** 12n;
    const left = this.subsidyLeftUsd6() * 10n ** 12n;
    // As on the RIF buys: never more USDRIF than the refill; the subsidy covers the gas at most.
    return { ok: true, candidate: { strategy: "redeem", delivery: "pull", grossOut, capOut, costOut, gasUnits: gasUnits + extraGas, ...(extraGas ? { permitGasUnits: extraGas } : {}), source: "mint", subsidyRoomOut: left < costOut ? left : costOut } };
  }
}
