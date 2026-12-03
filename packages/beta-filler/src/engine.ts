import type { Address } from "viem";
import { quoteRifToUsdt0, quoteWrbtcToUsdt0, setPendingSolverRif, withSendGasPrice, type Chain } from "./chain";
import { AUCTION_RECHECK_MS, legacyRouteConfig, type Config } from "./config";
import { dispatch, type Strategy } from "./dispatch";
import { Filler, type FillOutcome } from "./filler";
import { GasRatios } from "./gasRatio";
import { estimateAndBroadcast, GAS, Guard, resolvePending as resolveTx, type PendingTx, type Resolution } from "./guard";
import type { BookEntry } from "./intake";
import { permitStage } from "./permit";
import { Budget, isFixedPrice, windowEndMs, type Verdict } from "./policy";
import { QuoteBook, Quoter, type QuoteRequest, type QuoteResult } from "./quote";
import { Rebalancer, type RebalanceOutcome } from "./rebalance";
import { SPOT_BUDGET_KEY, SpotFiller } from "./spot";
import { fillRoute } from "./fillRoute";
import { RedeemFiller } from "./redeem";
import { ROUTE_FILLS, RouteFiller } from "./routeFiller";
import { SourceHealth } from "./sourceHealth";
import { sanitize } from "./sanitize";
import { STATE_KEY, type FillerState, type RecentEvent, type StateStore } from "./state";
import { fillUsd6 } from "./totalCap";

export type Log = (m: string) => void;

/** What the engine reports to its host (the Worker's fills log and alerts). */
export type EngineEvent =
  | { type: "sent"; pending: PendingTx }
  | { type: "resolved"; resolution: Resolution }
  | { type: "outcome"; outcome: FillOutcome }
  | { type: "rebalance"; outcome: RebalanceOutcome };

export interface EngineOptions {
  cfg: Config;
  chain: Chain;
  store: StateStore;
  log: Log;
  /** Clock for receipt resolution (tests shift it). Default `Date.now`. */
  now?: () => number;
  onEvent?: (e: EngineEvent) => void | Promise<void>;
  /** In dry-run, an order that dry-ran is not re-evaluated for this long (default 60 s). */
  dryRunRecheckMs?: number;
}

/** Per-tick work bounds. */
export interface TickLimits {
  /**
   * Orders evaluated per tick, at most — counting only orders a strategy accepts
   * (the ones that cost RPC); the rest are skipped for free. 0 / unset = all.
   */
  maxOrders?: number;
  /** Checked before every order and before the rebalancer: `false` stops the tick (time, subrequests, pause). */
  canContinue?: () => boolean;
}

export interface TickOptions {
  /** The book's current entries. Unset: no sweep this tick (pending resolution and rebalancing only). */
  fetchEntries?: () => Promise<BookEntry[]>;
  limits?: TickLimits;
  /** Paused: resolve the outstanding tx, but send nothing new. */
  paused?: boolean;
  /** Run the rebalancer step if nothing was sent (default true; the Worker throttles it). */
  rebalance?: boolean;
}

export interface TickReport {
  resolution?: Resolution;
  /** Orders skipped this tick without any RPC: a resting verdict / own-fill hold still valid, or expiring too soon. */
  held?: number;
  /** A tx is outstanding after this tick (sent now, or still unresolved). */
  pending: boolean;
  /** The tx this tick sent. */
  sent?: PendingTx;
  paused?: boolean;
  /** Book entries fetched this tick. */
  entries?: number;
  /** Orders evaluated (accepted by a strategy) this tick. */
  evaluated: number;
  outcomes: FillOutcome[];
  rebalance?: RebalanceOutcome;
  /** The rebalancer step ran this tick. */
  rebalanced?: boolean;
  /** Errors caught this tick (intake, RPC, …), sanitized. */
  errors: string[];
  /** The sweep stopped early on the per-tick bound. */
  bounded?: boolean;
}

const RECENT_MAX = 100;

/**
 * An order not to re-quote yet: every strategy passed on it ("passed"), or we just
 * filled it ("filled" — the book indexes a fill ~60–80 s later on Rootstock and
 * serves the order until then). Valid until `until` while the book's fillable for
 * it is still `fillable`.
 */
interface Hold {
  until: number;
  fillable: string;
  why: "passed" | "filled";
}

/** Own-fill holds as persisted: `[orderHash, until, fillable]`. */
type SavedHold = [string, number, string];

/**
 * Order the book round-robin: by order hash, starting just after `cursor` (the
 * last hash evaluated) and wrapping. A changing book needs no index bookkeeping.
 */
export function roundRobin<T extends { orderHash: string }>(entries: readonly T[], cursor?: string): T[] {
  const sorted = [...entries].sort((a, b) => (a.orderHash.toLowerCase() < b.orderHash.toLowerCase() ? -1 : 1));
  if (!cursor) return sorted;
  const c = cursor.toLowerCase();
  const i = sorted.findIndex((e) => e.orderHash.toLowerCase() > c);
  return i <= 0 ? sorted : [...sorted.slice(i), ...sorted.slice(0, i)];
}

const errMsg = (e: unknown) => sanitize(e instanceof Error ? e.message.split("\n")[0] : e);

/**
 * The platform-agnostic filler. One {@link tick}:
 *
 *   1. RESOLVE the outstanding tx (one `getTransactionReceipt`, never a wait):
 *      charge its real gas, back the order off on a revert, time it out, or drop it;
 *   2. if a tx is still outstanding → stop (nothing else is sent);
 *   3. SWEEP: the book round-robin, at most `maxOrders` evaluated, through the
 *      strategies (inventory, then route); stop at the first tx sent;
 *   4. if nothing was sent: one REBALANCER step (inventory only), which may send one tx.
 *
 * So a tick sends at most ONE tx and there is never more than one outstanding.
 * State (budgets, backoff, the pending tx, the MoC op, the cursor) lives in the
 * injected {@link StateStore}; the pending tx is committed before its broadcast.
 */
export class Engine {
  readonly cfg: Config;
  readonly chain: Chain;
  readonly guard: Guard;
  /** Inventory outflow budget. */
  readonly budget: Budget;
  /** Route fill counter. */
  readonly routeBudget: Budget;
  readonly filler?: Filler;
  readonly route?: RouteFiller;
  /** The redeem strategy (REDEEM_SOLVER, ./redeem.ts): USDRIF → USD₮0 fills backed by a same-tx MoC redemption. */
  readonly redeem?: RedeemFiller;
  /** The spot reserves (when configured), for the redeem strategy's best-other-route price. */
  private spot?: SpotFiller;
  /** Route strategies for AGGREGATOR_SOLVER_LEGACY instances (orders that name them only). */
  readonly legacyRoutes: RouteFiller[] = [];
  readonly rebalancer: Rebalancer;
  /** Learned receipt/estimate gas ratios, shared by both strategies (gasRatio.ts). */
  readonly gasRatios: GasRatios;
  /** Indicative quotes issued (./quote.ts) — an order signed from one is gated without the haircut. */
  readonly quotes: QuoteBook;
  readonly quoter: Quoter;
  /** API route sources' call outcomes (./sourceHealth.ts), shared by every route strategy; the host reports and alerts on it. */
  readonly sourceHealth = new SourceHealth();
  readonly strategies: Strategy[] = [];
  private cursor: string | undefined;
  private recentEvents: RecentEvent[];
  private dirty = false;
  private readonly dryRunSeen = new Map<string, number>();
  /** Resting verdicts and own-fill holds, by lower-case order hash (see {@link Hold}). */
  private readonly holds = new Map<string, Hold>();
  /** Orders dispatched at least once (in memory): never-seen orders are evaluated first. */
  private readonly seen = new Set<string>();
  private readonly now: () => number;

  private constructor(private readonly o: EngineOptions, state: FillerState) {
    const { cfg, log } = o;
    this.cfg = cfg;
    this.now = o.now ?? Date.now;
    // ONE send gas price (latest block minimumGasPrice × GAS_PRICE_MIN_MULT_BPS,
    // eth_gasPrice without one) per ~10 s for every strategy and the rebalancer: the
    // gates, the budget and the signed tx all read it through chain.pub.getGasPrice().
    const chain = withSendGasPrice(o.chain, { multBps: cfg.gas.minGasPriceMultBps, now: this.now, log, ttlMs: cfg.gasPriceTtlMs });
    this.chain = chain;
    const mark = () => {
      this.dirty = true;
    };
    this.gasRatios = new GasRatios(cfg.gas.defaultReceiptRatioPpm, state.gasRatios ?? {}, mark);
    this.quotes = new QuoteBook(state.quotes ?? [], mark);
    this.guard = new Guard(cfg.gas, state.guard ?? {}, mark, () => this.save());
    this.budget = new Budget(
      {
        [cfg.tokens.usdt0.toLowerCase()]: cfg.policy.hourlyUsdt0,
        [cfg.tokens.usdrif.toLowerCase()]: cfg.policy.hourlyUsdrif,
        [cfg.tokens.rif.toLowerCase()]: cfg.policy.hourlyRif,
        // Spot fills are counted in USD (./spot.ts), whatever token they pay.
        [SPOT_BUDGET_KEY]: cfg.policy.spot.hourlyUsd6,
      },
      state.spends ?? [],
    );
    this.routeBudget = new Budget({ [ROUTE_FILLS]: cfg.route?.hourlyFills ?? 0n }, state.routeSpends ?? []);
    this.guard.register("inventory", this.budget);
    this.guard.register("route", this.routeBudget);
    // Strategy order: REDEEM first (its pair only — USDRIF → USD₮0 — so that a maker's
    // USDRIF is redeemed in the fill whenever it can be, task 32 B.2), then inventory, then
    // route (see dispatch.ts). All share ONE guard: the hourly RBTC gas budget,
    // MAX_GAS_PRICE_GWEI, the backoff. The redeem strategy's price ceiling is "no worse than
    // the best other route", so it reads the other two lazily ({@link altGross}).
    if (cfg.redeem) {
      const rd = new RedeemFiller(cfg, chain, this.guard, this.gasRatios, log, { ...(state.redeem ?? {}) }, mark, {
        altGross: (a, b, n) => this.altGross(a, b, n),
        rbtcToUsd6: (wei) => this.priceUsd6(cfg.wrbtc, wei),
      });
      this.redeem = rd;
      this.strategies.push({ name: "redeem", consider: (e) => rd.consider(e), accepts: (e) => rd.accepts(e) });
      // v2: RIF paid out of this EOA is back only once MoC executes; the band counts it meanwhile.
      setPendingSolverRif(cfg.redeem.v2 ? () => rd.pendingRedemptionRif() : undefined);
    }
    if (cfg.strategies.inventory) {
      const f = new Filler(cfg, chain, this.budget, log, mark, this.guard, this.gasRatios);
      this.filler = f;
      this.strategies.push({ name: "inventory", consider: (e) => f.consider(e), accepts: (e) => f.accepts(e) });
    }
    if (cfg.strategies.route) {
      // Legacy solver instances first (AGGREGATOR_SOLVER_LEGACY): each takes only the
      // orders that name it as exclusive filler — signed before a solver migration — and
      // passes on everything else at no RPC cost. Same budget, guard and gas ratios
      // (keyed by solver) as the primary.
      for (const legacy of cfg.route!.legacySolvers) {
        const l = new RouteFiller({ ...cfg, route: legacyRouteConfig(cfg.route!, legacy) }, chain, this.routeBudget, log, mark, this.guard, this.gasRatios);
        l.restoreGraph(state.poolGraph);
        l.sourceHealth = this.sourceHealth;
        this.legacyRoutes.push(l);
        this.strategies.push({ name: "route", consider: (e) => l.consider(e), accepts: (e) => l.accepts(e), beginSweep: () => l.beginSweep() });
      }
      const r = new RouteFiller(cfg, chain, this.routeBudget, log, mark, this.guard, this.gasRatios, this.quotes);
      r.restoreGraph(state.poolGraph);
      r.sourceHealth = this.sourceHealth;
      this.route = r;
      this.strategies.push({ name: "route", consider: (e) => r.consider(e), accepts: (e) => r.accepts(e), beginSweep: () => r.beginSweep() });
    }
    // SPOT reserves (./spot.ts) value tickets and rebalance with the route's pool quoting.
    const route = this.route;
    const dexQuote = route ? (a: Address, b: Address, n: bigint) => route.dexQuote(a, b, n) : undefined;
    if (this.filler && route && cfg.policy.spot.reserves.length > 0) {
      this.spot = new SpotFiller(cfg, chain, this.budget, this.guard, this.gasRatios, { dexQuote: dexQuote!, dexQuoteFee: (a, b, n) => route.dexQuoteFee(a, b, n), nativeToToken: (w, t) => route.nativeToToken(w, t), permitInFill: (e) => this.redeem?.carriesPermit(e) ?? false });
      this.filler.attachSpot(this.spot);
    }
    this.rebalancer = new Rebalancer(cfg, chain, log, this.guard, { ...(state.rebalance ?? {}) }, mark, dexQuote);
    this.quoter = new Quoter(cfg, chain, this.guard, this.quotes, { route: this.route, inventory: this.filler, redeem: this.redeem }, this.now, (m) => this.o.log(m));
    this.cursor = state.cursor;
    this.filledUsd6 = state.filledUsd6 !== undefined && /^\d+$/.test(state.filledUsd6) ? BigInt(state.filledUsd6) : undefined;
    this.recentEvents = [...(state.recent ?? [])];
    for (const [h, until, fillable] of state.ownFills ?? []) this.holds.set(h, { until, fillable, why: "filled" });
  }

  static async create(o: EngineOptions): Promise<Engine> {
    const state = (await o.store.get<FillerState>(STATE_KEY)) ?? {};
    return new Engine(o, state);
  }

  /**
   * PRE-AUDIT TOTAL FILL CAP (./totalCap.ts): USD (6 dec) of everything filled so far.
   * `undefined` until the host seeds it from its fill log ({@link seedFilledUsd6}); counted
   * from 0 then.
   */
  private filledUsd6: bigint | undefined;
  private capLogged = false;

  /** Seed the filled total once (the Worker sums its fill log); later fills add to it. */
  seedFilledUsd6(v: bigint): void {
    if (this.filledUsd6 !== undefined) return;
    this.filledUsd6 = v;
    this.dirty = true;
  }

  get filledTotalUsd6(): bigint | undefined {
    return this.filledUsd6;
  }

  /** Whether the pre-audit total fill cap is reached: no fills, no quotes. */
  get totalCapReached(): boolean {
    const cap = this.cfg.policy.totalFillCapUsd6;
    return cap > 0n && (this.filledUsd6 ?? 0n) >= cap;
  }

  /** USD (6 dec) of `amount` of `token`: USD₮0 at face, USDRIF at $1, RBTC/WRBTC and RIF at the pools, else the route's pool quote. */
  async priceUsd6(token: Address, amount: bigint): Promise<bigint | undefined> {
    const t = token.toLowerCase();
    const k = this.cfg.tokens;
    if (amount === 0n) return 0n;
    if (t === k.usdt0.toLowerCase()) return amount;
    if (t === k.usdrif.toLowerCase()) return amount / 10n ** 12n;
    const nb = this.cfg.route?.nativeBalance?.toLowerCase();
    if (t === this.cfg.wrbtc.toLowerCase() || (nb && t === nb)) return this.filler ? this.filler.rbtcToUsdt0(amount) : quoteWrbtcToUsdt0(this.chain, this.cfg, amount);
    if (t === k.rif.toLowerCase()) return quoteRifToUsdt0(this.chain, this.cfg, amount);
    return this.route?.dexQuote(token, k.usdt0, amount);
  }

  /**
   * The most another strategy would pay for `amount` of `tokenIn` in `tokenOut` before its
   * own gas, at the latest block (the redeem strategy's price ceiling, ./redeem.ts): the
   * best pool route's output, or the spot reserve's fee-shared value when it is higher and
   * the pair is spot's.
   */
  async altGross(tokenIn: Address, tokenOut: Address, amount: bigint): Promise<bigint | undefined> {
    const [dex, spot] = await Promise.all([
      this.route?.dexQuote(tokenIn, tokenOut, amount).catch(() => undefined),
      this.spot?.isSpotPair(tokenIn, tokenOut) ? this.spot.marketValue(tokenIn, tokenOut, amount).catch(() => undefined) : undefined,
    ]);
    if (dex === undefined) return spot;
    return spot !== undefined && spot > dex ? spot : dex;
  }

  /** USD (6 dec) of one fill, from its legs (./totalCap.ts `fillUsd6`). */
  fillUsd6(leg: { payToken?: string | null; paid?: string | null; recvToken?: string | null; received?: string | null }): Promise<bigint | undefined> {
    return fillUsd6(this.cfg, leg, (t, a) => this.priceUsd6(t, a));
  }

  /** The outstanding tx, if any. */
  get pending(): PendingTx | undefined {
    return this.guard.pending;
  }

  /** Most recent first. */
  get recent(): readonly RecentEvent[] {
    return [...this.recentEvents].reverse();
  }

  snapshot(): FillerState {
    // Own-fill holds are persisted (few, short-lived); "passed" verdicts are not — after
    // a restart the resting book is simply re-quoted once.
    const now = this.now();
    const ownFills: SavedHold[] = [];
    for (const [h, x] of this.holds) if (x.why === "filled" && x.until > now) ownFills.push([h, x.until, x.fillable]);
    return {
      spends: this.budget.toJSON(),
      routeSpends: this.routeBudget.toJSON(),
      guard: this.guard.toJSON(),
      rebalance: this.rebalancer.state,
      ...(this.redeem ? { redeem: this.redeem.state } : {}),
      ...(this.cursor ? { cursor: this.cursor } : {}),
      recent: this.recentEvents,
      ...(ownFills.length ? { ownFills } : {}),
      gasRatios: this.gasRatios.toJSON(),
      ...(this.filledUsd6 !== undefined ? { filledUsd6: this.filledUsd6.toString() } : {}),
      ...(this.quotes.size ? { quotes: this.quotes.toJSON() } : {}),
      ...(this.route?.graphState() ? { poolGraph: this.route.graphState()! } : {}),
    };
  }

  /**
   * An indicative quote for a market ticket (./quote.ts): priced by the same strategies
   * and gas model the fills use, recorded so the order signed from it is recognised.
   * Read-only on the chain; never sends anything.
   */
  async quote(req: QuoteRequest): Promise<Verdict<{ quote: QuoteResult }>> {
    if (this.totalCapReached) return { ok: false, reason: `the pre-audit beta's total fill cap ($${Number(this.cfg.policy.totalFillCapUsd6) / 1e6}) is reached: no new fills until the audit` };
    return this.quoter.quote(req);
  }

  async save(): Promise<void> {
    this.dirty = false;
    await this.o.store.put(STATE_KEY, this.snapshot());
  }

  async saveIfDirty(): Promise<void> {
    if (this.dirty) await this.save();
  }

  /** Budgets left right now (status). */
  budgetsLeft(now: number = this.now()): { gasWei: bigint; usdt0: bigint; usdrif: bigint; routeFills: bigint } {
    return {
      gasWei: this.guard.gas.remaining(GAS, now),
      usdt0: this.budget.remaining(this.cfg.tokens.usdt0, now),
      usdrif: this.budget.remaining(this.cfg.tokens.usdrif, now),
      routeFills: this.routeBudget.remaining(ROUTE_FILLS, now),
    };
  }

  private record(e: Omit<RecentEvent, "at">): void {
    // A skip repeated every tick for the same order and reason is recorded once.
    if (e.type === "skip" && this.recentEvents.some((r) => r.type === "skip" && r.orderHash === e.orderHash && r.reason === e.reason)) return;
    this.recentEvents.push({ at: this.now(), ...e });
    if (this.recentEvents.length > RECENT_MAX) this.recentEvents.splice(0, this.recentEvents.length - RECENT_MAX);
    this.dirty = true;
  }

  private async emit(e: EngineEvent): Promise<void> {
    try {
      await this.o.onEvent?.(e);
    } catch (err) {
      this.o.log(`event hook failed: ${errMsg(err)}`);
    }
  }

  /** Read the outstanding tx's status once and apply it (see guard.ts `resolvePending`). */
  async resolvePending(): Promise<Resolution | undefined> {
    const now = this.now();
    const res = await resolveTx(this.chain, this.guard, now);
    if (!res) return undefined;
    const p = res.pending;
    const who = `[${p.strategy}]`;
    const what = p.kind === "fill" ? `${p.orderHash} fill` : `${p.kind}${p.info?.note ? ` (${p.info.note})` : ""}`;
    if (res.rebroadcast) {
      const rb = res.rebroadcast;
      this.o.log(`↻ ${who} ${what} ${p.hash} unknown to the node — re-broadcast the signed bytes (#${rb.attempt}, nonce ${p.nonce})${rb.error ? `: ${rb.error}` : ""}`);
      this.record({ type: "rebroadcast", strategy: p.strategy, kind: p.kind, orderHash: p.orderHash, tx: p.hash, reason: rb.error ?? `attempt ${rb.attempt}` });
    }
    switch (res.status) {
      case "success":
        if (p.kind === "fill") this.o.log(`✓ ${who} filled ${p.info?.tag ?? p.orderHash} tx ${p.hash} gas ${res.gasUsed}`);
        else this.o.log(`✓ ${who} ${what} tx ${p.hash} mined, gas ${res.gasUsed}`);
        // Learn this fill shape's receipt/estimate ratio (successful receipts only: a
        // revert burns less and would under-price the next fills).
        if (p.gasMeter && res.gasUsed !== undefined) {
          const est = BigInt(p.gasMeter.estimate);
          this.gasRatios.record(p.gasMeter.shape, est, res.gasUsed, now);
          this.o.log(`  gas ${res.gasUsed} / estimate ${est} = ${(Number(res.gasUsed) / Number(est)).toFixed(3)}; ${p.gasMeter.shape} now priced at r = ${Number(this.gasRatios.ratioPpm(p.gasMeter.shape)) / 1e6}`);
        }
        // Do not re-quote the order we just filled while the book still serves it
        // (it indexes the fill a minute or so later): hold it until its fillable changes.
        if (p.kind === "fill" && p.orderHash && p.bookFillable !== undefined) {
          this.holds.set(p.orderHash.toLowerCase(), { until: now + this.cfg.sweep.restingRecheckMs, fillable: p.bookFillable, why: "filled" });
          this.dirty = true;
        }
        // A redemption or a mint waits in the MoC queue: the rebalancer holds until it executes.
        // (The EOA's own ops only: the redeem SOLVER's are tracked apart, ./redeem.ts — B.5.)
        if (p.kind === "redeem" || p.kind === "mint") {
          try {
            await this.rebalancer.onRedeemMined(now);
          } catch (e) {
            this.o.log(`MoC op id read failed: ${errMsg(e)}`);
          }
        }
        // The pre-audit total: every mined fill adds its USD value.
        if (p.kind === "fill" && p.info) {
          const usd = await this.fillUsd6(p.info).catch(() => undefined);
          if (usd !== undefined) {
            this.filledUsd6 = (this.filledUsd6 ?? 0n) + usd;
            this.dirty = true;
            if (this.totalCapReached) this.o.log(`PRE-AUDIT TOTAL FILL CAP reached: $${Number(this.filledUsd6) / 1e6} filled of $${Number(this.cfg.policy.totalFillCapUsd6) / 1e6}; no more fills or quotes`);
          }
        }
        this.record({ type: p.kind === "fill" ? "filled" : "sent", strategy: p.strategy, kind: p.kind, orderHash: p.orderHash, tx: p.hash, reason: p.kind === "fill" ? undefined : "mined" });
        if (p.kind === "fill") this.redeem?.noteOtherFill(p);
        break;
      case "reverted":
        this.o.log(`✗ ${who} ${what} ${p.hash} reverted on-chain — ${p.kind === "fill" ? "order" : "action"} backed off`);
        this.record({ type: "reverted", strategy: p.strategy, kind: p.kind, orderHash: p.orderHash, tx: p.hash });
        break;
      case "timeout":
        this.o.log(`… ${who} ${what} ${p.hash} has no receipt after ${this.cfg.gas.receiptTimeoutMs} ms — pending (charged at its gas limit)`);
        this.record({ type: "timeout", strategy: p.strategy, kind: p.kind, orderHash: p.orderHash, tx: p.hash });
        break;
      case "dropped":
        this.o.log(
          res.replaced
            ? `✗ ${who} ${what} ${p.hash} replaced (nonce ${p.nonce} mined by another tx) — retry after a short backoff`
            : `✗ ${who} ${what} ${p.hash} dropped (not mined and not in the mempool after 15 min) — retry after a short backoff`,
        );
        this.record({ type: "dropped", strategy: p.strategy, kind: p.kind, orderHash: p.orderHash, tx: p.hash, ...(res.replaced ? { reason: "replaced" } : {}) });
        break;
      case "waiting":
        break;
    }
    // The redeem strategy settles its subsidy and reads the MoC opId off its own receipts.
    if (this.redeem && p.strategy === "redeem" && res.status !== "waiting" && res.status !== "timeout") {
      try {
        await this.redeem.onResolved(res);
      } catch (e) {
        this.o.log(`redeem: receipt bookkeeping failed: ${errMsg(e)}`);
      }
    }
    if (res.status !== "waiting") await this.emit({ type: "resolved", resolution: res });
    await this.saveIfDirty();
    return res;
  }

  /** Call once per sweep (per-sweep caps such as SUSHI_MAX_PER_SWEEP). */
  beginSweep(): void {
    for (const s of this.strategies) s.beginSweep?.();
  }

  private async noteOutcome(out: FillOutcome): Promise<void> {
    if (out.status === "skipped") this.record({ type: "skip", strategy: out.strategy, orderHash: out.orderHash, reason: out.reason });
    else if (out.status === "dry-run") this.record({ type: "dry-run", strategy: out.strategy, orderHash: out.orderHash });
    else if (out.status === "failed") this.record({ type: "failed", strategy: out.strategy, orderHash: out.orderHash, reason: out.reason });
    else return;
    await this.emit({ type: "outcome", outcome: out });
  }

  /**
   * One pass over (part of) the book, stopping at the first tx sent:
   *
   *   1. orders expiring within EXPIRY_MARGIN_SECONDS are skipped (a tx cannot land
   *      in time), as is every order under a still-valid {@link Hold} — a resting
   *      verdict or an own fill whose book fillable has not changed: zero RPC;
   *   2. NEVER-SEEN orders go first, oldest first (the book's `addedAt`), so a new
   *      order is picked up on the next tick however many rest in the book;
   *   3. then the rest, round-robin from the stored cursor;
   *   4. at most `maxOrders` evaluated (orders a strategy accepts — the ones that cost RPC).
   */
  async sweep(entries: readonly BookEntry[], limits: TickLimits = {}): Promise<{ evaluated: number; outcomes: FillOutcome[]; sent?: PendingTx; bounded?: boolean; held: number }> {
    const outcomes: FillOutcome[] = [];
    let evaluated = 0;
    let bounded = false;
    let held = 0;
    // The pre-audit total fill cap (./totalCap.ts): reached = nothing is filled any more.
    if (this.totalCapReached) {
      if (!this.capLogged) this.o.log(`pre-audit total fill cap reached ($${Number(this.filledUsd6 ?? 0n) / 1e6} of $${Number(this.cfg.policy.totalFillCapUsd6) / 1e6}): not filling`);
      this.capLogged = true;
      return { evaluated, outcomes, held: entries.length };
    }
    if (this.guard.pending) return { evaluated, outcomes, sent: undefined, held };
    this.beginSweep();
    this.quotes.prune(this.now(), this.cfg.quote.matchGraceSeconds);
    const recheck = this.o.dryRunRecheckMs ?? 60_000;
    const now = this.now();
    const nowS = BigInt(Math.floor(now / 1000));
    const key = (e: BookEntry) => e.orderHash.toLowerCase();
    // Forget orders the book no longer serves (bounds both maps by the book).
    const inBook = new Set(entries.map(key));
    for (const h of this.holds.keys()) if (!inBook.has(h)) this.holds.delete(h);
    for (const h of this.seen) if (!inBook.has(h)) this.seen.delete(h);
    // Never-seen orders: oldest first (the book's `addedAt`), ties by hash.
    const fresh = entries
      .filter((e) => !this.seen.has(key(e)))
      .sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
    const known = roundRobin(
      entries.filter((e) => this.seen.has(key(e))),
      this.cursor,
    );
    for (let e of [...fresh, ...known]) {
      if (limits.canContinue && !limits.canContinue()) {
        bounded = true;
        break;
      }
      const h = key(e);
      const expiry = e.announce.order.expiry;
      if (expiry !== 0n && expiry - nowS < BigInt(this.cfg.sweep.expiryMarginS)) {
        held++;
        continue;
      }
      const fillable = (e.state?.fillableAmount ?? 0n).toString();
      const hold = this.holds.get(h);
      if (hold) {
        if (now < hold.until && hold.fillable === fillable) {
          held++;
          continue;
        }
        this.holds.delete(h);
        if (hold.why === "filled") this.dirty = true;
      }
      const wasSeen = this.seen.has(h);
      // A gasless maker's order (an `erc2612Permit` on the announce): the book's
      // fillable is the lens's allowance-capped figure, 0 until the permit runs.
      // Re-read it here, and when only the permit can fund the order, hand the
      // strategies the size it WILL have plus the permit the fill must carry
      // (./permit.ts). Only for orders some strategy takes by shape: four reads each.
      if (e.announce.erc2612Permit && this.shapeAccepted(e)) {
        const staged = await this.stagePermit(e, nowS);
        if (staged.outcome) {
          outcomes.push(staged.outcome);
          await this.noteOutcome(staged.outcome);
          this.seen.add(h);
          if (staged.outcome.rest && this.cfg.sweep.restingRecheckMs > 0) {
            this.holds.set(h, { until: this.now() + this.cfg.sweep.restingRecheckMs, fillable, why: "passed" });
          }
          continue;
        }
        e = staged.entry;
      }
      const accepted = this.strategies.some((s) => (s.accepts ? s.accepts(e) : true));
      if (accepted) {
        const seen = this.dryRunSeen.get(e.orderHash);
        if (this.cfg.dryRun && seen !== undefined && this.now() - seen < recheck) continue;
        if (limits.maxOrders && evaluated >= limits.maxOrders) {
          bounded = true;
          break;
        }
        evaluated++;
        if (wasSeen) {
          this.cursor = e.orderHash;
          this.dirty = true;
        }
      }
      this.seen.add(h);
      const out = await dispatch(e, this.strategies);
      if (out) {
        outcomes.push(out);
        await this.noteOutcome(out);
        if (out.status === "dry-run") this.dryRunSeen.set(e.orderHash, this.now());
        if (out.status === "skipped" && out.rest && this.cfg.sweep.restingRecheckMs > 0) {
          const at = this.now();
          const fixed = isFixedPrice(e.announce.order);
          const ttl = fixed ? this.cfg.sweep.restingRecheckMs : Math.min(this.cfg.sweep.restingRecheckMs, AUCTION_RECHECK_MS);
          let until = at + ttl;
          // A decaying order whose gate a strategy expects to pass sooner (./recheck.ts:
          // the order's own pricing against this quote) is re-quoted then — the first
          // tick at or after that moment, never later than the cap. A prediction at or
          // before `at` (the block lags the clock) means the very next tick.
          if (!fixed && out.recheckAt !== undefined) until = Math.min(until, Math.max(out.recheckAt, at));
          // Never hold past the end of a running exclusivity window: that is when an
          // outsider's price steps (the soft premium drops, a hard window opens), and
          // the app's pull markets end theirs ~2 blocks in (B13).
          const winEnd = windowEndMs(e.announce.order, at);
          this.holds.set(h, { until: winEnd !== undefined ? Math.min(until, winEnd) : until, fillable, why: "passed" });
        }
      }
      // (Read through a widened reference: TS narrowed `this.guard.pending` to
      // undefined at the top, but dispatch may have sent a tx since.)
      const sent: PendingTx | undefined = (this.guard as Guard).pending;
      if (sent) {
        let p = sent;
        // Remember the book's fillable for the own-fill hold once this fill mines.
        if (p.kind === "fill" && p.orderHash?.toLowerCase() === h && e.state) {
          p = { ...p, bookFillable: fillable };
          this.guard.setPending(p);
        }
        // Stamp the fill's route (./fillRoute.ts, the redemption report's vocabulary), and on
        // a USDRIF → USD₮0 fill another strategy took, why it is NOT redemption-backed.
        if (p.kind === "fill" && p.orderHash?.toLowerCase() === h) {
          const info = { ...(p.info ?? {}) };
          info.route ??= fillRoute({
            by: p.strategy === "redeem" ? "redeem" : p.strategy === "route" ? "route" : "eoa",
            ...(p.strategy === "inventory" ? { spot: /^spot /.test(info.tag ?? "") } : {}),
            spotMaxUsd6: this.cfg.policy.spot.maxTicketUsd6,
          });
          if (this.redeem && p.strategy !== "redeem" && this.redeem.isPair(e.announce.order)) {
            info.fallback = this.redeem.fallbackReason(h) ?? "not redemption-backed: the redeem strategy did not take it";
            this.o.log(`· [redeem] ${p.orderHash} goes ${info.route} via ${p.strategy}: ${info.fallback}`);
          }
          p = { ...p, info };
          this.guard.setPending(p);
        }
        await this.emit({ type: "sent", pending: p });
        return { evaluated, outcomes, sent: p, held };
      }
    }
    if (this.dryRunSeen.size > 10_000) this.dryRunSeen.clear();
    return { evaluated, outcomes, bounded, held };
  }

  /** Whether any strategy takes the entry by SHAPE (its book fillable aside). Zero RPC. */
  private shapeAccepted(e: BookEntry): boolean {
    const probe: BookEntry = { ...e, state: { ok: true, status: e.state?.status ?? "Fillable", validatorsPass: true, fillableAmount: 1n } };
    return this.strategies.some((s) => (s.accepts ? s.accepts(probe) : true));
  }

  /** {@link permitStage} for one entry: the entry to dispatch, or the outcome that ends it this tick. */
  private async stagePermit(e: BookEntry, nowS: bigint): Promise<{ entry: BookEntry; outcome?: undefined } | { outcome: FillOutcome; entry?: undefined }> {
    const base = { ok: true, status: e.state?.status ?? "Fillable", validatorsPass: e.state?.validatorsPass ?? true };
    try {
      const st = await permitStage(this.o.chain, this.cfg, e, nowS);
      switch (st.kind) {
        case "none":
          return { entry: e };
        case "funded":
          return { entry: { ...e, state: { ...base, fillableAmount: st.fillable } } };
        case "permit":
          return { entry: { ...e, state: { ...base, fillableAmount: st.fillable }, fillPermit: st.permit } };
        case "dead":
          this.o.log(`· skip ${e.orderHash}: ${st.reason}`);
          return { outcome: { orderHash: e.orderHash, status: "skipped", reason: st.reason, rest: true } };
      }
    } catch (err) {
      return { outcome: { orderHash: e.orderHash, status: "failed", reason: `permit stage: ${errMsg(err)}` } };
    }
  }

  /**
   * Admin: move the RIF the redemptions delivered to the redeem SOLVER to this EOA — never
   * sold on a DEX. With this EOA as the solver's funder: the operator's `returnToFunder` of what it lent;
   * otherwise the owner-only `withdraw` (sent when this EOA is the owner, else the exact call
   * is returned for the owner to send). Refused while another tx is outstanding.
   */
  async withdrawSolverRifNow(): Promise<{ status: "sent" | "dry-run" | "skipped" | "owner-only" | "failed"; reason?: string; tx?: string; amount?: string; call?: { to: string; data: string; owner: string } }> {
    const rd = this.redeem;
    if (!rd) return { status: "skipped", reason: "the redeem strategy is off (REDEEM_SOLVER unset)" };
    if (this.guard.pending) return { status: "skipped", reason: `tx ${this.guard.pending.hash} outstanding` };
    const w = await rd.withdrawRifCall();
    if (w.amount === 0n) return { status: "skipped", reason: "no RIF on the solver", amount: "0" };
    const call = { to: w.to, data: w.data, owner: w.owner };
    if (!w.sendable) {
      const how = `cast send ${w.to} 'withdraw(address,uint256,address)' ${this.cfg.tokens.rif} ${w.amount} ${this.chain.me}`;
      return { status: "owner-only", reason: `withdraw is owner-only: send it from the solver's owner ${w.owner} (${how})`, amount: w.amount.toString(), call };
    }
    if (this.cfg.dryRun) return { status: "dry-run", amount: w.amount.toString(), call };
    const r = await estimateAndBroadcast(this.chain, this.guard, { to: w.to, data: w.data, kind: "withdraw", strategy: "rebalance", backoffKey: "rebalance:withdraw-solver-rif", info: { note: `move ${w.amount} RIF from the redeem solver to the operator` } });
    if (r.kind !== "sent") return { status: r.kind === "failed" ? "failed" : "skipped", reason: r.reason, amount: w.amount.toString() };
    if (this.guard.pending) await this.emit({ type: "sent", pending: this.guard.pending });
    await this.saveIfDirty();
    return { status: "sent", tx: r.tx, amount: w.amount.toString() };
  }

  /**
   * Admin: RIF-target mode on the redeem solver (./redeem.ts `rifMode`): `rif` = the target
   * in RIF wei (0 = off), `shareBps` = the target as a share of the float's value,
   * `undefined` = follow the env again. No tx: it only changes which USDRIF sells the
   * strategy takes, from the next order on.
   */
  async setSolverRifTarget(rif: { rif: bigint } | { shareBps: bigint } | undefined): Promise<{ status: "set" | "skipped"; reason?: string; mode?: unknown }> {
    const rd = this.redeem;
    if (!rd) return { status: "skipped", reason: "the redeem strategy is off (REDEEM_SOLVER unset)" };
    rd.setRifTarget(rif);
    await this.saveIfDirty();
    await rd.readFloats(this.now()).catch(() => undefined);
    return { status: "set", mode: (rd.health() as { rifTargetMode?: unknown }).rifTargetMode };
  }

  /**
   * Admin: this EOA's one-time RIF approval of the redeem solver, so RIF fills may draw the
   * shortfall from the EOA's RIF (the solver's `funder`, ./redeem.ts). Refused while another
   * tx is outstanding; "skipped" when already granted.
   */
  async approveSolverRifNow(): Promise<{ status: "sent" | "dry-run" | "skipped" | "failed"; reason?: string; tx?: string }> {
    const rd = this.redeem;
    if (!rd) return { status: "skipped", reason: "the redeem strategy is off (REDEEM_SOLVER unset)" };
    if (this.guard.pending) return { status: "skipped", reason: `tx ${this.guard.pending.hash} outstanding` };
    const call = await rd.approveRifCall();
    if (!call) return { status: "skipped", reason: "already approved" };
    if (this.cfg.dryRun) return { status: "dry-run" };
    const r = await estimateAndBroadcast(this.chain, this.guard, { to: call.to, data: call.data, kind: "approve", strategy: "rebalance", backoffKey: "rebalance:approve-solver-rif", info: { note: `approve the redeem solver ${rd.solver} for this EOA's RIF` } });
    if (r.kind !== "sent") return { status: r.kind === "failed" ? "failed" : "skipped", reason: r.reason };
    if (this.guard.pending) await this.emit({ type: "sent", pending: this.guard.pending });
    await this.saveIfDirty();
    return { status: "sent", tx: r.tx };
  }

  /**
   * One rebalancer step (redeem USDRIF / sell RIF), at most one tx. Inventory strategy only.
   * First, the redeem solver's loan back to this EOA once MoC has refilled it, so the
   * wallet the band and the other strategies see holds the RIF again.
   */
  async rebalanceStep(): Promise<RebalanceOutcome | undefined> {
    if (!this.cfg.strategies.inventory || this.guard.pending) return undefined;
    const r = (await this.returnFunderLoan()) ?? (await this.rebalancer.step());
    if (r) await this.emit({ type: "rebalance", outcome: r });
    if (this.guard.pending) await this.emit({ type: "sent", pending: this.guard.pending });
    return r;
  }

  /** The redeem solver's `returnToFunder` (./redeem.ts `funderReturnCall`), or `undefined` when nothing is owed. */
  private async returnFunderLoan(): Promise<RebalanceOutcome | undefined> {
    const call = await this.redeem?.funderReturnCall();
    if (!call) return undefined;
    if (this.cfg.dryRun) return { action: "return", status: "dry-run" };
    const r = await estimateAndBroadcast(this.chain, this.guard, { to: call.to, data: call.data, kind: "withdraw", strategy: "rebalance", backoffKey: "rebalance:return-to-funder", info: { note: `return ${call.amount} of ${call.token} the redeem solver borrowed` } });
    if (r.kind === "sent") return { action: "return", status: "sent", tx: r.tx };
    // Refused (its backoff, the gas cap): the band's step may still run this tick.
    return r.kind === "failed" ? { action: "return", status: "failed", reason: r.reason } : undefined;
  }

  /**
   * Admin: move the RIF band to its target now (rebalance.ts `rebalanceRif`), even from
   * inside the band — the only way the band is re-centred. At most one tx now; the next
   * legs (an approval, the swap, the MoC op) follow on the regular rebalancer steps until
   * the band is at target. Refused while another tx is outstanding.
   */
  async rebalanceRifNow(): Promise<RebalanceOutcome | undefined> {
    if (this.guard.pending) return { action: "refill", status: "skipped", reason: `tx ${this.guard.pending.hash} outstanding` };
    const r = await this.rebalancer.rebalanceRif();
    if (r) await this.emit({ type: "rebalance", outcome: r });
    if (this.guard.pending) await this.emit({ type: "sent", pending: this.guard.pending });
    await this.saveIfDirty();
    return r;
  }
  /**
   * Admin: move the first SPOT reserve outside its band back to target (rebalance.ts
   * `spotStep`) — the ONLY way spot reserves are swapped (never on their own). At most one
   * tx (an approval, or the swap). Refused while another tx is outstanding.
   */
  async rebalanceSpotNow(): Promise<RebalanceOutcome | undefined> {
    if (this.guard.pending) return { action: "spot", status: "skipped", reason: `tx ${this.guard.pending.hash} outstanding` };
    const r = await this.rebalancer.spotStep();
    if (r) await this.emit({ type: "rebalance", outcome: r });
    if (this.guard.pending) await this.emit({ type: "sent", pending: this.guard.pending });
    await this.saveIfDirty();
    return r;
  }


  async tick(o: TickOptions = {}): Promise<TickReport> {
    const rep: TickReport = { pending: false, evaluated: 0, outcomes: [], errors: [] };
    const limits = o.limits ?? {};
    try {
      try {
        rep.resolution = await this.resolvePending();
      } catch (e) {
        rep.errors.push(`resolve: ${errMsg(e)}`);
      }
      // The redeem solver's MoC ops: dropped once the queue head passes them (≤ 1 read / 30 s, only while one is open).
      try {
        await this.redeem?.refreshOps(this.now());
      } catch (e) {
        rep.errors.push(`redeem ops: ${errMsg(e)}`);
      }
      if (this.guard.pending) {
        rep.pending = true;
        return rep;
      }
      if (o.paused) {
        rep.paused = true;
        return rep;
      }
      if (o.fetchEntries) {
        let entries: BookEntry[] | undefined;
        try {
          entries = await o.fetchEntries();
          rep.entries = entries.length;
        } catch (e) {
          rep.errors.push(`intake: ${errMsg(e)}`);
        }
        if (entries) {
          try {
            const sw = await this.sweep(entries, limits);
            rep.evaluated = sw.evaluated;
            rep.outcomes = sw.outcomes;
            rep.bounded = sw.bounded;
            rep.held = sw.held;
            if (sw.sent) {
              rep.sent = sw.sent;
              rep.pending = true;
              return rep;
            }
          } catch (e) {
            rep.errors.push(`sweep: ${errMsg(e)}`);
          }
        }
      }
      if (limits.canContinue && !limits.canContinue()) return rep;
      if (o.rebalance === false || !this.cfg.strategies.inventory) return rep;
      try {
        rep.rebalanced = true;
        rep.rebalance = await this.rebalanceStep();
      } catch (e) {
        rep.errors.push(`rebalance: ${errMsg(e)}`);
      }
      if (this.guard.pending) {
        rep.sent = this.guard.pending;
        rep.pending = true;
      }
      return rep;
    } finally {
      await this.saveIfDirty();
    }
  }
}
