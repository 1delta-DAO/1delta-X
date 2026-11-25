import { isFillOnce, packOrder, type Order } from "@1delta-x/sdk";
import { decodeEventLog, decodeFunctionResult, encodeFunctionData, type Address, type Hex } from "viem";

import { balanceOf, MOC_QUEUE_ABI, mocRedeemBlocker, OPER_REDEEM_TP, previewBump, previewFill, rifForUsdrif, USDRIF_SOLVER_ABI, type Chain } from "./chain";
import { MOC_FEE_BPS, type Config, type RedeemConfig } from "./config";
import type { FillOutcome } from "./filler";
import { gasShape, type GasRatios } from "./gasRatio";
import { broadcast, type Guard, type PendingTx, type Resolution } from "./guard";
import type { BookEntry } from "./intake";
import { capFillAmount, exclusivityFor, fillOnceBlocker, fmtUnits, isDeltaVerify as isDeltaVerifyOrder, isFixedPrice, plainShape, type Verdict } from "./policy";
import type { PricedCandidate } from "./quote";
import { recheckAtMs } from "./recheck";
import { sanitize } from "./sanitize";

/**
 * THE REDEEM STRATEGY (task 32 Part 1, B.1–B.7): a maker who SELLS USDRIF for USD₮0 is
 * filled by `UsdrifInventorySolver.executeFillAndRedeem` (packages/solvers/src/inventory),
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
 * THE RIF stays on the solver (task 32 B.4, option (a)): the operator moves it to the EOA,
 * where the RIF band and the rail use it, with the solver's owner-only `withdraw`
 * ({@link RedeemFiller.withdrawRifCall}); never sold on a DEX. The RIF band counts the
 * solver's RIF and USD₮0 meanwhile (chain.ts `walletMix`).
 */

const lc = (a: string) => a.toLowerCase();
const GAS_LIMIT_PCT = 125n;
/** Prefix of every reason this strategy gives for an order of its pair it did not take. */
export const NOT_REDEMPTION_BACKED = "not redemption-backed";

/** The strategy's durable state (in {@link FillerState.redeem}). Amounts are decimal strings. */
export interface RedeemState {
  /** Subsidy settled so far, USD₮0 units — the receipts' real gas. */
  subsidySpentUsd6?: string;
  /** The outstanding fill's reserved subsidy (one tx outstanding at a time): `[tx, usd6]`. */
  reserved?: [string, string];
  /** Redemption-backed fills mined, and the USDRIF they redeemed. */
  fills?: number;
  volumeUsdrif?: string;
  /** USDRIF → USD₮0 fills mined by ANOTHER strategy (not redemption-backed), and their USDRIF. */
  otherFills?: number;
  otherVolumeUsdrif?: string;
  /** The solver's queued MoC ops, oldest first. */
  ops?: Array<{ opId: string; tx: string; qTP: string; qACmin: string; at: number }>;
  /** Ops seen executed (the queue head passed them). */
  opsDone?: number;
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
  /** USD₮0 below one max fill / RBTC below {@link LOW_RBTC_OPS} ops (B.7). */
  lowUsdt0: boolean;
  lowRbtc: boolean;
}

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

  /** The pair: the maker pays USDRIF and receives USD₮0. */
  isPair(order: Order): boolean {
    return order.legsIn.length === 1 && order.legsOut.length === 1 && lc(order.legsIn[0]!.token) === lc(this.cfg.tokens.usdrif) && lc(order.legsOut[0]!.token) === lc(this.cfg.tokens.usdt0);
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
    if (!pair) return { ok: false, pair, reason: "redeem: not USDRIF → USD₮0" };
    const shape = plainShape(order, { hasPermitBatch: !!entry.announce.permitBatch, sigless: !!entry.announce.sigless });
    if (!shape.ok) return { ok: false, pair, reason: shape.reason };
    // A DIRECT order is filled only by the filler it names (Core F30): ours, or not at all.
    if (isDeltaVerifyOrder(order) && lc(order.exclusiveFiller) !== lc(this.solver)) return { ok: false, pair, reason: "a direct order naming another filler" };
    if (!isDeltaVerifyOrder(order)) {
      const ex = exclusivityFor(order, this.solver, BigInt(Math.floor(Date.now() / 1000)));
      if (ex.kind === "hard") return { ok: false, pair, reason: "inside another filler's hard exclusivity window" };
    }
    // `fill` from the solver cannot run the maker's ERC-2612 permit.
    if (entry.fillPermit) return { ok: false, pair, reason: "funded only by the maker's ERC-2612 permit (the solver's fill cannot carry it)" };
    return { ok: true, pair };
  }

  accepts(entry: BookEntry): boolean {
    return (entry.state?.fillableAmount ?? 0n) > 0n && this.classify(entry).ok;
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
  private async capacity(): Promise<{ bal: bigint; rbtc: bigint; maxFill: bigint; window: bigint; execFee: bigint }> {
    const { cfg, chain } = this;
    const s = this.solver;
    const [bal, rbtc, maxFill, budget, execFee] = await Promise.all([
      balanceOf(chain, cfg.tokens.usdt0, s),
      chain.pub.getBalance({ address: s }),
      chain.pub.readContract({ address: s, abi: USDRIF_SOLVER_ABI, functionName: "maxOutflowPerFill", args: [cfg.tokens.usdt0] }),
      chain.pub.readContract({ address: s, abi: USDRIF_SOLVER_ABI, functionName: "outflowBudget", args: [cfg.tokens.usdt0] }),
      chain.pub.readContract({ address: cfg.moc.queue, abi: MOC_QUEUE_ABI, functionName: "getExecFee", args: [OPER_REDEEM_TP] }),
    ]);
    const [start, used, limit] = budget as readonly [bigint, bigint, bigint];
    return { bal, rbtc, maxFill, window: RedeemFiller.windowLeft({ start, used, limit }, BigInt(Math.floor(Date.now() / 1000))), execFee };
  }

  /** The gas a redeem fill is priced at: the learned estimate for the shape, else REDEEM_GAS_ESTIMATE, × r. */
  private pricedGas(shape: string): bigint {
    const learned = this.gasRatios.typicalEstimate(shape);
    return this.gasRatios.priced(shape, learned !== undefined && learned > this.rc.gasEstimate ? learned : this.rc.gasEstimate);
  }

  private shape(): string {
    return gasShape("redeem", "pull", this.cfg.tokens.usdrif, this.cfg.tokens.usdt0, this.solver);
  }

  private async tryFill(entry: BookEntry): Promise<FillOutcome> {
    const { cfg, chain, rc } = this;
    const { orderHash } = entry;
    const order = entry.announce.order;
    const t = cfg.tokens;

    const gasPrice = await chain.pub.getGasPrice();
    const priceErr = this.guard.checkGasPrice(gasPrice);
    if (priceErr) return this.fallback(orderHash, priceErr);

    const fillable = entry.state?.fillableAmount ?? 0n;
    const once = fillOnceBlocker(order, fillable);
    if (once) return this.fallback(orderHash, once, true);

    // 1. Size: the solver's float, its on-chain per-fill cap and window budget.
    const cap = await this.capacity();
    let pv = await previewFill(chain, cfg.lens, order, fillable, this.solver, gasPrice);
    const paidFull = pv.paid[0] ?? 0n;
    const capPaid = [cap.bal, cap.maxFill, cap.window].reduce((a, b) => (a < b ? a : b));
    let fillAmount = capFillAmount(fillable, paidFull, capPaid);
    const why = `float ${fmtUnits(cap.bal, 6)}, per-fill cap ${fmtUnits(cap.maxFill, 6)}, window left ${fmtUnits(cap.window, 6)} USD₮0`;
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
    const costAt = async (units: bigint) => this.deps.rbtcToUsd6(gasPrice * units + cap.execFee);
    const preCost = await costAt(this.pricedGas(shape));
    if (preCost === undefined) return this.fallback(orderHash, "cannot price gas in USD₮0");
    const preSubsidy = RedeemFiller.subsidyOf(paid, received, preCost);
    if (preSubsidy > this.subsidyLeftUsd6()) return this.fallback(orderHash, `subsidy budget spent (${fmtUnits(this.subsidySpentUsd6, 6)} of ${fmtUnits(rc.subsidyUsd6, 6)} USD; this fill needs ${fmtUnits(preSubsidy, 6)})`);

    // 5. qACmin at MoC's EXECUTION price, less its fee and the slippage allowance.
    const qACmin = (rifOut * (10_000n - MOC_FEE_BPS - rc.slippageBps)) / 10_000n;
    const data = encodeFunctionData({ abi: USDRIF_SOLVER_ABI, functionName: "executeFillAndRedeem", args: [packOrder(order) as never, entry.announce.sig, fillAmount, paid, qACmin] });
    const ex = exclusivityFor(order, this.solver, BigInt(Math.floor(Date.now() / 1000)));
    const premium = ex.kind === "soft" ? ` (in-window outsider: +${ex.overrideBps} bps to the maker)` : "";
    const tag = `redeem ${orderHash} pay ${fmtUnits(paid, 6)} USD₮0 for ${fmtUnits(received, 18)} USDRIF → redeemTP ≥${fmtUnits(qACmin, 18)} RIF (alt ${alt !== undefined ? fmtUnits(alt, 6) : "none"})${premium}`;

    // 6. Simulate the exact calldata from the operator.
    let simPaid = paid;
    try {
      const sim = await chain.pub.call({ account: chain.me, to: this.solver, data });
      if (!sim.data) throw new Error("simulation returned no data");
      const [paidArr] = decodeFunctionResult({ abi: USDRIF_SOLVER_ABI, functionName: "executeFillAndRedeem", data: sim.data }) as readonly [readonly bigint[], bigint];
      simPaid = paidArr[0] ?? 0n;
    } catch (e) {
      if (!cfg.dryRun) throw e;
      this.log(`[dry-run] [redeem] simulation reverted (operator not set?): ${e instanceof Error ? e.message.split("\n")[0] : e}`);
      this.log(`[dry-run] [redeem] would fill ${tag}`);
      return { orderHash, status: "dry-run", paid, received, strategy: "redeem" };
    }
    if (simPaid > paid) throw new Error("simulation worse than preview");
    if (cfg.dryRun) {
      this.log(`[dry-run] [redeem] would fill ${tag} (simulation ok)`);
      return { orderHash, status: "dry-run", paid: simPaid, received, strategy: "redeem" };
    }

    // 7. Gas limit = estimate × 1.25 within the shared budget; the subsidy re-checked at the estimate × r.
    const est = await chain.pub.estimateGas({ account: chain.me, to: this.solver, data, gasPrice });
    const gas = (est * GAS_LIMIT_PCT + 99n) / 100n;
    const room = this.guard.gasRoom(gas * gasPrice, Date.now());
    if (room) return this.fallback(orderHash, room);
    const realCost = await costAt(this.gasRatios.priced(shape, est));
    if (realCost === undefined) return this.fallback(orderHash, "cannot price gas in USD₮0");
    const subsidy = RedeemFiller.subsidyOf(simPaid, received, realCost);
    if (subsidy > this.subsidyLeftUsd6()) return this.fallback(orderHash, `subsidy budget spent at the estimate ${est} (needs ${fmtUnits(subsidy, 6)}, ${fmtUnits(this.subsidyLeftUsd6(), 6)} left)`);

    // 8. Send. The subsidy is reserved until the receipt settles it.
    const value = (received * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 12n;
    const r = await broadcast(chain, this.guard, {
      to: this.solver,
      data,
      gas,
      gasPrice,
      kind: "fill",
      strategy: "redeem",
      orderHash,
      expiry: order.expiry,
      gasMeter: { shape, estimate: est.toString() },
      info: {
        tag,
        payToken: t.usdt0,
        paid: simPaid.toString(),
        recvToken: t.usdrif,
        received: received.toString(),
        // Before gas: the redemption's value less the payout (the subsidy covers the rest).
        profitEst: (value - simPaid).toString(),
        profitToken: t.usdt0,
        route: "redemption",
        execFee: cap.execFee.toString(),
        qACmin: qACmin.toString(),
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
    const execFee = BigInt(p.info?.execFee ?? "0");
    if (res.status === "success") {
      const paid = BigInt(p.info?.paid ?? "0");
      const received = BigInt(p.info?.received ?? "0");
      const cost = (await this.deps.rbtcToUsd6(gasWei + execFee).catch(() => undefined)) ?? 0n;
      this.addSubsidy(RedeemFiller.subsidyOf(paid, received, cost));
      this.state.fills = (this.state.fills ?? 0) + 1;
      this.state.volumeUsdrif = (BigInt(this.state.volumeUsdrif ?? "0") + received).toString();
      const op = this.opFromLogs(res.logs);
      if (op) {
        (this.state.ops ??= []).push({ opId: op.opId.toString(), tx: p.hash, qTP: op.qTP.toString(), qACmin: op.qACmin.toString(), at: Date.now() });
        if (this.state.ops.length > 200) this.state.ops.splice(0, this.state.ops.length - 200);
        this.log(`  [redeem] MoC op ${op.opId} queued: ${fmtUnits(op.qTP, 18)} USDRIF → ≥${fmtUnits(op.qACmin, 18)} RIF to the solver`);
      } else {
        this.log(`  [redeem] ${p.hash}: no RedemptionInitiated log in the receipt (op not tracked)`);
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

  /** The solver's `RedemptionInitiated` in a receipt's logs. */
  opFromLogs(logs: Resolution["logs"]): { opId: bigint; qTP: bigint; qACmin: bigint } | undefined {
    for (const l of logs ?? []) {
      if (lc(l.address) !== lc(this.solver)) continue;
      try {
        const ev = decodeEventLog({ abi: USDRIF_SOLVER_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
        if (ev.eventName === "RedemptionInitiated") return { opId: ev.args.opId, qTP: ev.args.qTP, qACmin: ev.args.qACmin };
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
    this.log(`[redeem] MoC op(s) ${ops.filter((o) => BigInt(o.opId) < first).map((o) => o.opId).join(", ")} executed: their RIF is on the solver`);
    this.state.opsDone = (this.state.opsDone ?? 0) + (ops.length - keep.length);
    this.state.ops = keep;
    this.persist();
  }

  /** Read the solver's floats (cached in {@link floats}). */
  async readFloats(now: number = Date.now()): Promise<SolverFloats> {
    const { cfg, chain } = this;
    const s = this.solver;
    const [cap, rif, usdrif] = await Promise.all([this.capacity(), balanceOf(chain, cfg.tokens.rif, s), balanceOf(chain, cfg.tokens.usdrif, s)]);
    this.floats = {
      at: now,
      usdt0: cap.bal,
      rbtc: cap.rbtc,
      rif,
      usdrif,
      maxFill: cap.maxFill,
      execFee: cap.execFee,
      lowUsdt0: cap.bal < cap.maxFill,
      lowRbtc: cap.rbtc < cap.execFee * LOW_RBTC_OPS,
    };
    return this.floats;
  }

  /** The `/health` block (JSON-safe). */
  health(): Record<string, unknown> {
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
            lowUsdt0: f.lowUsdt0,
            lowRbtc: f.lowRbtc,
          }
        : null,
      pendingOpIds: (st.ops ?? []).map((o) => o.opId),
      opsExecuted: st.opsDone ?? 0,
      subsidySpentUsd: fmtUnits(this.subsidySpentUsd6, 6),
      subsidyReservedUsd: fmtUnits(this.reservedUsd6, 6),
      subsidyBudgetUsd: fmtUnits(this.rc.subsidyUsd6, 6),
      subsidyExhausted: this.subsidyLeftUsd6() === 0n,
      redemptionBacked: { fills: st.fills ?? 0, volumeUsdrif: fmtUnits(BigInt(st.volumeUsdrif ?? "0"), 18) },
      notRedemptionBacked: { fills: st.otherFills ?? 0, volumeUsdrif: fmtUnits(BigInt(st.otherVolumeUsdrif ?? "0"), 18) },
    };
  }

  /**
   * B.4 option (a): the RIF on the solver → the operator EOA, the RIF rail's inventory.
   * `withdraw` is OWNER-only on the solver: when the owner is this EOA the call is sent
   * (`sendable`); otherwise it is returned for the owner to send (`cast send …`).
   */
  async withdrawRifCall(): Promise<{ to: Address; data: Hex; amount: bigint; owner: Address; sendable: boolean }> {
    const { cfg, chain } = this;
    const [amount, owner] = await Promise.all([
      balanceOf(chain, cfg.tokens.rif, this.solver),
      chain.pub.readContract({ address: this.solver, abi: USDRIF_SOLVER_ABI, functionName: "owner" }) as Promise<Address>,
    ]);
    const data = encodeFunctionData({ abi: USDRIF_SOLVER_ABI, functionName: "withdraw", args: [cfg.tokens.rif, amount, chain.me] });
    return { to: this.solver, data, amount, owner, sendable: lc(owner) === lc(chain.me) };
  }

  /**
   * The QUOTE candidate (./quote.ts): a USDRIF → USD₮0 ticket of `amountIn` USDRIF, PULL
   * delivery (the solver fills a plain order as `msg.sender`). `grossOut` = the redemption's
   * value (USDRIF at $1 less the MoC fee), `costOut` = gas + exec fee; `subsidyRoomOut` =
   * what the budget can add on top, so the quoter can match the best other route
   * ({@link Quoter}). Capped by the solver's capacity. Refused like the fill.
   */
  async quote(amountIn: bigint, gasPrice: bigint): Promise<Verdict<{ candidate: PricedCandidate & { subsidyRoomOut: bigint } }>> {
    const cap = await this.capacity();
    const capOut = [cap.bal, cap.maxFill, cap.window].reduce((a, b) => (a < b ? a : b));
    const value = (amountIn * (10_000n - MOC_FEE_BPS)) / 10_000n / 10n ** 12n;
    if (value < this.rc.minFillUsd6) return { ok: false, reason: "redeem: below REDEEM_MIN_FILL_USD" };
    if (cap.rbtc < cap.execFee) return { ok: false, reason: "redeem: solver RBTC float short" };
    const blocker = await mocRedeemBlocker(this.chain, this.cfg, await rifForUsdrif(this.chain, this.cfg, amountIn));
    if (blocker) return { ok: false, reason: `redeem: ${blocker}` };
    const gasUnits = this.pricedGas(this.shape());
    const costOut = await this.deps.rbtcToUsd6(gasPrice * gasUnits + cap.execFee);
    if (costOut === undefined) return { ok: false, reason: "redeem: cannot price gas" };
    return { ok: true, candidate: { strategy: "redeem", delivery: "pull", grossOut: value, capOut, costOut, gasUnits, source: "redemption", subsidyRoomOut: this.subsidyLeftUsd6() } };
  }
}
