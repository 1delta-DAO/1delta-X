import { decodeFillUpToResult, encodeFillUpTo, isFillOnce, unpackTiming, type Erc2612Permit, type Order } from "@1delta-x/sdk";
import type { BookEntry } from "./intake";
import type { Address, Hex } from "viem";

import type { PricedCandidate } from "./quote";

import { sanitize } from "./sanitize";
import type { SpotFiller } from "./spot";

import {
  allowanceCall,
  balanceOf,
  MOC_QUEUE_ABI,
  mocPACtp,
  mocRedeemBlocker,
  OPER_REDEEM_TP,
  previewBump,
  previewFill,
  quoteRifToUsdt0,
  quoteUsdrifToUsdt0,
  quoteUsdt0ForUsdrif,
  quoteUsdt0ToUsdrif,
  quoteWrbtcToUsdt0,
  readHead,
  rifForUsdrif,
  walletMix,
  type Chain,
} from "./chain";
import { MOC_FEE_BPS, type Config } from "./config";
import { gasShape, GasRatios } from "./gasRatio";
import { broadcast, estimateAndBroadcast, Guard } from "./guard";
import { isAuctionNotStarted, recheckAtMs, scaleUp } from "./recheck";
import {
  Budget,
  capFillAmount,
  classify,
  exclusivityFor,
  exitOk,
  fillOnceBlocker,
  fixedPriceOk,
  isFixedPrice,
  fmt18,
  legsFor,
  mintReplaceUsdt0,
  notionalUsdt0,
  priceOk,
  type Direction,
  type Verdict,
  inventoryProfitOk,
  paysUsdt0,
  sellsRif,
  railRifOut,
  railUsdrifFor,
  rebalanceShare,
  rifBand,
  railPair,
  rifValue18,
  shareAfterBuy,
  type WalletMix,
} from "./policy";

/** Headroom on the simulation's gas estimate for the tx gas limit. */
const GAS_LIMIT_PCT = 125n;

export interface FillOutcome {
  orderHash: Hex;
  /**
   * `pending`: a tx was SENT for the order (a fill, or the approval it needs);
   * a later tick reads its receipt (./guard.ts `resolvePending`). `filled` /
   * `failed` with a `tx` come from that resolution.
   */
  status: "skipped" | "dry-run" | "filled" | "failed" | "pending";
  reason?: string;
  tx?: Hex;
  paid?: bigint;
  received?: bigint;
  /** Which strategy produced this outcome. */
  strategy?: "inventory" | "route" | "redeem";
  /**
   * Stop dispatch here — do not let another strategy try this order now: a tx was
   * sent for it (reverted or pending), or it is under the shared on-chain backoff.
   */
  final?: boolean;
  /**
   * A `skipped` verdict about the ORDER at its current terms — its shape, size or
   * price against the market (unprofitable, above the max price, below the minimum
   * fill, no route) — not about our own transient state (budgets, balance, gas
   * price, a pending tx, a backoff). Such an order need not be re-quoted until the
   * book's fillable for it changes or RESTING_RECHECK_SECONDS pass.
   */
  rest?: boolean;
  /**
   * With `rest` on an order whose price moves with time: when (ms, wall clock) its
   * gate is expected to pass, the market held fixed (./recheck.ts) — the engine
   * re-quotes it then instead of a full {@link AUCTION_RECHECK_MS} later. Unset: no
   * prediction (the cap applies).
   */
  recheckAt?: number;
}

/**
 * Takes one book entry at a time. Every fill is: classify the shape → size it
 * against the per-order cap, the hourly budget and the wallet balance → preview it
 * on the lens → check price (and, on the buy side, the live redemption exit) →
 * simulate the exact calldata from our address → broadcast with the previewed bump
 * as `minBumpBps`, so a maker-ward price move between preview and inclusion makes
 * the fill revert instead of costing us.
 *
 * Gas: the shared {@link Guard} (one hourly RBTC budget with the route strategy,
 * MAX_GAS_PRICE_GWEI, per-order backoff). The tx gas limit is the simulation's
 * estimate × 1.25, and the budget is checked against limit × price before sending;
 * the profit gate prices the fill's gas at estimate × r (the receipt/estimate ratio
 * learned for this shape, gasRatio.ts) at the send price (chain.ts `withSendGasPrice`).
 *
 * Non-blocking: a live fill SENDS and returns `pending`; the receipt is read by a
 * later tick. A missing Settlement approval is sent as its own tx first (the
 * fill is retried on a later tick, once the approval is mined).
 */
export class Filler {
  private busy = false;
  /** Orders we already decided not to take, with the reason (logged once). */
  private readonly skipped = new Map<Hex, string>();

  constructor(
    private readonly cfg: Config,
    private readonly chain: Chain,
    readonly budget: Budget,
    private readonly log: (m: string) => void,
    private readonly onSpend: () => void = () => {},
    readonly guard: Guard = new Guard(cfg.gas),
    readonly gasRatios: GasRatios = new GasRatios(cfg.gas.defaultReceiptRatioPpm),
  ) {
    guard.register("inventory", budget);
  }

  /**
   * Zero-RPC classification: the shape, then — for a FIXED-price order (no curve,
   * every leg `end == 0`) — its implied price against MAX_BUY_PRICE / MIN_SELL_PRICE.
   * Partial fills scale every leg and round maker-ward, so an order whose full-size
   * price is out of bounds is out of bounds at every size: no preview needed.
   */
  private precheck(entry: BookEntry): Verdict<{ direction: Direction }> {
    const order = entry.announce.order;
    const cls = classify(order, this.cfg, this.chain.me, {
      hasPermitBatch: !!entry.announce.permitBatch,
      sigless: !!entry.announce.sigless,
    });
    if (!cls.ok) return cls;
    const price = fixedPriceOk(order, cls.direction, this.cfg.policy);
    return price.ok ? cls : price;
  }

  /**
   * Whether this strategy would even look at the order (cheap, no RPC). Never an order
   * funded only by its maker's ERC-2612 permit (`fillPermit`, ./permit.ts): `fillUpTo`
   * from an EOA cannot run the permit, so such an order is the route strategy's —
   * ours only once something else has funded it.
   */
  accepts(entry: BookEntry): boolean {
    if ((entry.state?.fillableAmount ?? 0n) === 0n) return false;
    if (!entry.fillPermit && this.precheck(entry).ok) return true;
    return !!this.spot?.classify(entry, this.chain.me).ok;
  }

  /** SPOT reserves (./spot.ts): wired by the engine once the route strategy (its pool quoting) exists. */
  private spot?: SpotFiller;

  attachSpot(spot: SpotFiller): void {
    if (spot.enabled) this.spot = spot;
  }

  async consider(entry: BookEntry): Promise<FillOutcome> {
    const { orderHash } = entry;
    const order = entry.announce.order;
    const cls = this.precheck(entry);
    // A SPOT ticket (./spot.ts) first: a pair no direction claims, or a RIF rail pair while
    // RIF is a spot reserve — then spot takes the small tickets and passes the rest
    // (above SPOT_MAX_TICKET_USD, a reserve at its threshold) on to the rail below.
    const sc = this.spot?.classify(entry, this.chain.me);
    if (sc?.ok) {
      const out = await this.considerSpot(entry, sc.tokenIn, sc.tokenOut, sc.permit, sc.nativeOut);
      if (!cls.ok || out.status !== "skipped" || out.reason === "busy" || out.final) return out;
    }
    if (!cls.ok) return this.skip(orderHash, cls.reason, true);
    if (entry.fillPermit) return this.skip(orderHash, "funded only by the maker's ERC-2612 permit: an EOA fillUpTo cannot carry it (route strategy only)", true);
    const fillable = entry.state?.fillableAmount ?? 0n;
    if (fillable === 0n) return this.skip(orderHash, "nothing fillable", true);
    const once = fillOnceBlocker(order, fillable);
    if (once) return this.skip(orderHash, once, true);
    if (this.busy) return { orderHash, status: "skipped", reason: "busy", strategy: "inventory" };
    this.busy = true;
    try {
      const blocked = this.guard.admit(orderHash, "inventory", Date.now());
      if (blocked) return { ...this.skip(orderHash, blocked.reason), final: blocked.global };
      return await this.tryFill(orderHash, order, entry.announce.sig, fillable, cls.direction);
    } catch (e) {
      // The latest block predates the auction's start (blocks lag the wall clock): try the next tick.
      if (isAuctionNotStarted(e)) return this.skip(orderHash, "auction not started at the latest block");
      // Nothing was sent (a sent tx is handled inside tryFill): short strategy-scoped backoff.
      this.guard.onSimFail(orderHash, "inventory", Date.now());
      const reason = sanitize(e instanceof Error ? e.message.split("\n")[0]! : String(e));
      this.log(`✗ [inventory] ${orderHash} ${reason}`);
      return { orderHash, status: "failed", reason, strategy: "inventory" };
    } finally {
      this.busy = false;
    }
  }

  /** A spot ticket: the same lock, admission and failure handling as {@link consider}. */
  private async considerSpot(entry: BookEntry, tokenIn: Address, tokenOut: Address, permit?: Erc2612Permit, nativeOut = false): Promise<FillOutcome> {
    const { orderHash } = entry;
    if ((entry.state?.fillableAmount ?? 0n) === 0n) return this.skip(orderHash, "nothing fillable", true);
    if (this.busy) return { orderHash, status: "skipped", reason: "busy", strategy: "inventory" };
    this.busy = true;
    try {
      const blocked = this.guard.admit(orderHash, "inventory", Date.now());
      if (blocked) return { ...this.skip(orderHash, blocked.reason), final: blocked.global };
      const host = {
        skip: (h: Hex, r: string, rest?: boolean) => this.skip(h, r, rest),
        sendApproval: (h: Hex, t: Hex, a: { data: Hex; amount: bigint; reset: boolean }, gp: bigint) => this.sendApproval(h, t, a, gp),
        onSpend: () => this.onSpend(),
        log: (m: string) => this.log(m),
      };
      return await this.spot!.fill(host, entry, tokenIn, tokenOut, permit, nativeOut);
    } catch (e) {
      if (isAuctionNotStarted(e)) return this.skip(orderHash, "auction not started at the latest block");
      // A node that drops the revert data hides AuctionNotStarted behind a bare revert, and
      // the backoff then outlives a ~5-minute ticket: read the head and decide from the
      // order's own timing instead.
      const head = await readHead(this.chain.pub);
      const start = BigInt(unpackTiming(entry.announce.order.timing).decayStartTime);
      if (head && head.timestamp < start) return this.skip(orderHash, `auction not started at the latest block (#${head.number}, ${start - head.timestamp}s before its start)`);
      this.guard.onSimFail(orderHash, "inventory", Date.now());
      const reason = sanitize(`${errLine(e)}${head ? ` at head #${head.number} (+${head.timestamp - start}s into the auction)` : ""}`);
      this.log(`✗ [inventory] spot ${orderHash} ${reason}`);
      return { orderHash, status: "failed", reason, strategy: "inventory" };
    } finally {
      this.busy = false;
    }
  }

  private rbtcPrice?: { at: number; perRef: bigint };

  /** RBTC wei → USDT0 units, rounded up, at max(WRBTC/USDT0 pool quote, RBTC_PRICE_USD). */
  async rbtcToUsdt0(wei: bigint): Promise<bigint | undefined> {
    if (wei === 0n) return 0n;
    const REF = 10n ** 15n; // 0.001 RBTC
    let perRef = this.rbtcPrice && Date.now() - this.rbtcPrice.at < 60_000 ? this.rbtcPrice.perRef : undefined;
    if (perRef === undefined) {
      perRef = await quoteWrbtcToUsdt0(this.chain, this.cfg, REF).catch(() => 0n);
      this.rbtcPrice = { at: Date.now(), perRef };
    }
    const fromPool = perRef > 0n ? (wei * perRef + REF - 1n) / REF : undefined;
    const usd = this.cfg.policy.rbtcUsd;
    const fromUsd = usd ? (wei * usd + 10n ** 30n - 1n) / 10n ** 30n : undefined; // 1e18 wei × 1e18 usd → 1e6 units
    if (fromPool === undefined) return fromUsd;
    if (fromUsd === undefined) return fromPool;
    return fromPool > fromUsd ? fromPool : fromUsd;
  }

  /**
   * The inventory candidate for an indicative quote (./quote.ts) — the BUY side (the
   * maker sells USDRIF for USDT0; we pay USDT0 out of inventory). What we would pay for
   * `amountIn` USDRIF is bounded three ways, exactly the gates a fill must pass:
   *   • the price cap: amountIn × MAX_BUY_PRICE (`capOut`);
   *   • the exit edge: paid ≤ exit / (1 + MIN_EXIT_EDGE_BPS), exit = the live redeem-and-
   *     sell value of the USDRIF (`capOut` too);
   *   • the all-in profit: paid ≤ exit − INVENTORY_MIN_PROFIT_USDT0 − cost, cost = the
   *     fill's gas (estimate × r, estimate = max(INVENTORY_GAS_ESTIMATE, the largest
   *     learned for the shape)) + its share of the rebalance — `grossOut` is
   *     exit − min profit and `costOut` the cost, so the quote's gas margin applies.
   * Refused when the ticket is outside MIN_FILL / MAX_FILL, or the wallet or the hourly
   * budget could not pay it. USDT0 → RIF is the RIF rail ({@link quoteRail}).
   */
  async quoteInventory(tokenIn: Address, tokenOut: Address, amountIn: bigint, gasPrice: bigint, permit = false, nativeOut = false): Promise<Verdict<{ candidate: PricedCandidate }>> {
    const { cfg, chain } = this;
    const p = cfg.policy;
    const t = cfg.tokens;
    // RBTC out (the NativeUnwrapModule PULL shape): spot's WRBTC reserve only; no direction pays WRBTC.
    if (nativeOut) {
      if (!this.spot?.isSpotPair(tokenIn, tokenOut) || !this.spot.nativeOutOn(tokenOut)) return { ok: false, reason: "inventory: RBTC out is filled by spot's WRBTC reserve only" };
      return this.spot.quote(tokenIn, tokenOut, amountIn, gasPrice, permit, true);
    }
    // A gasless (permit-funded) maker: only spot relays the permit (./spot.ts); the directions below cannot.
    if (permit) {
      if (!this.spot?.isSpotPair(tokenIn, tokenOut)) return { ok: false, reason: "inventory: permit funding is filled by spot only" };
      return this.spot.quote(tokenIn, tokenOut, amountIn, gasPrice, true);
    }
    // A spot pair (not claimed by a direction below): the spot reserves' quote. A RIF rail
    // pair shared with spot (RIF a spot reserve) falls back to the rail when spot passes.
    if (this.spot?.isSpotPair(tokenIn, tokenOut)) {
      const s = await this.spot.quote(tokenIn, tokenOut, amountIn, gasPrice);
      if (s.ok || !railPair(tokenIn, tokenOut, this.cfg)) return s;
    }
    if (tokenIn.toLowerCase() === t.usdt0.toLowerCase() && tokenOut.toLowerCase() === t.rif.toLowerCase()) return this.quoteRail(amountIn, gasPrice, "usdt0");
    if (tokenIn.toLowerCase() === t.usdrif.toLowerCase() && tokenOut.toLowerCase() === t.rif.toLowerCase()) return this.quoteRail(amountIn, gasPrice, "usdrif");
    if (tokenIn.toLowerCase() === t.rif.toLowerCase() && tokenOut.toLowerCase() === t.usdt0.toLowerCase()) return this.quoteRailBuy(amountIn, gasPrice);
    if (tokenIn.toLowerCase() !== t.usdrif.toLowerCase() || tokenOut.toLowerCase() !== t.usdt0.toLowerCase()) return { ok: false, reason: "inventory: not USDRIF→USDT0" };
    if (!p.buyUsdrif) return { ok: false, reason: "inventory: buy side disabled" };
    const ONE = 10n ** 18n;
    const priceCap = (amountIn * p.maxBuyPrice) / ONE / 10n ** 12n; // USDRIF 18 dec × price 1e18 → USDT0 6 dec
    const rif = ((await rifForUsdrif(chain, cfg, amountIn)) * (10_000n - MOC_FEE_BPS)) / 10_000n;
    const exit = await quoteRifToUsdt0(chain, cfg, rif);
    const edgeCap = (exit * 10_000n) / (10_000n + p.minExitEdgeBps);
    const shape = gasShape("inventory", "inventory", t.usdrif, t.usdt0, cfg.settlement);
    const learned = this.gasRatios.typicalEstimate(shape);
    const estimate = learned !== undefined && learned > p.inventoryGasEstimate ? learned : p.inventoryGasEstimate;
    const gasUnits = this.gasRatios.priced(shape, estimate);
    const rebalanceWei = await this.rebalanceShareWei(gasPrice, amountIn);
    const cost = await this.rbtcToUsdt0(gasPrice * gasUnits + rebalanceWei);
    if (cost === undefined) return { ok: false, reason: "inventory: cannot price gas in USDT0" };
    const capOut = priceCap < edgeCap ? priceCap : edgeCap;
    const grossOut = exit - p.minProfitUsdt0;
    if (capOut <= 0n || grossOut <= 0n) return { ok: false, reason: "inventory: no edge at this size" };
    const most = capOut < grossOut ? capOut : grossOut;
    if (most < p.minFillUsdt0) return { ok: false, reason: "inventory: below minimum fill" };
    if (most > p.maxFillUsdt0) return { ok: false, reason: "inventory: above maximum fill" };
    const now = Date.now();
    const room = this.budget.remaining(t.usdt0, now);
    const bal = await balanceOf(chain, t.usdt0);
    if (most > room || most > bal) return { ok: false, reason: "inventory: no capacity (balance / hourly budget)" };
    return { ok: true, candidate: { strategy: "inventory", grossOut, capOut, costOut: cost, gasUnits, source: "inventory" } };
  }

  /**
   * The RIF RAIL's quote candidate (USDT0 → RIF, delivered from the float). The RIF
   * the maker's `amountIn` USDT0 is worth is what the same USDT0 buys through the
   * rail: USDT0 → USDRIF on the 0.05 % pool, then `redeemTP` at the oracle minus the
   * MoC fee and RIF_RAIL_HAIRCUT_BPS (`railRif`). The cost (gas + the refill's share)
   * and the minimum profit, in USDT0, are converted to RIF at that same rate. Capped
   * by the RIF float and the hourly RIF budget.
   *
   * `via: "usdrif"` (USDRIF → RIF): the maker pays USDRIF, which IS the replacement —
   * one `redeemTP`, no pool leg: railRif = amountIn at the oracle − fee − haircut. Costs
   * convert at the same rate (USDRIF ≈ $1).
   */
  private async quoteRail(amountIn: bigint, gasPrice: bigint, via: "usdt0" | "usdrif"): Promise<Verdict<{ candidate: PricedCandidate }>> {
    const { cfg, chain } = this;
    const p = cfg.policy;
    const t = cfg.tokens;
    if (!p.sellRif) return { ok: false, reason: "inventory: RIF rail disabled" };
    // Size limits in USDT0 units; USDRIF counts at $1 (and 1 USDT0 unit = 1e12 USDRIF wei).
    const notional = via === "usdrif" ? amountIn / 10n ** 12n : amountIn;
    if (notional < p.minFillUsdt0) return { ok: false, reason: "inventory: below minimum fill" };
    if (notional > p.maxFillUsdt0) return { ok: false, reason: "inventory: above maximum fill" };
    const [usdrif, mix] = await Promise.all([via === "usdrif" ? amountIn : quoteUsdt0ToUsdrif(chain, cfg, amountIn), walletMix(chain, cfg)]);
    const bal = mix.rif;
    const railRif = railRifOut(usdrif, mix.pACtp, p.rifRailHaircutBps);
    if (railRif === 0n) return { ok: false, reason: "inventory: no rail output" };
    const blocked = await mocRedeemBlocker(chain, cfg, railRif);
    if (blocked) return { ok: false, reason: `inventory: ${blocked}` };
    const shape = gasShape("inventory", "inventory", via === "usdrif" ? t.usdrif : t.usdt0, t.rif, cfg.settlement);
    const learned = this.gasRatios.typicalEstimate(shape);
    const estimate = learned !== undefined && learned > p.inventoryGasEstimate ? learned : p.inventoryGasEstimate;
    const gasUnits = this.gasRatios.priced(shape, estimate);
    const rebalanceWei = await this.rebalanceShareWei(gasPrice, railRif, this.railBatch("sellRif", mix));
    const costUsdt0 = await this.rbtcToUsdt0(gasPrice * gasUnits + rebalanceWei);
    if (costUsdt0 === undefined) return { ok: false, reason: "inventory: cannot price gas in USDT0" };
    // USDT0 units → RIF wei at the rail rate, rounded up.
    const toRif = (u: bigint) => (u * railRif + notional - 1n) / notional;
    const grossOut = railRif - toRif(p.minProfitUsdt0);
    const room = this.budget.remaining(t.rif, Date.now());
    const capOut = bal < room ? bal : room;
    if (grossOut <= 0n) return { ok: false, reason: "inventory: no edge at this size" };
    if (capOut < grossOut - toRif(costUsdt0)) return { ok: false, reason: "inventory: no capacity (RIF float / hourly budget)" };
    return { ok: true, candidate: { strategy: "inventory", grossOut, capOut, costOut: toRif(costUsdt0), gasUnits, source: "moc-rail" } };
  }

  /**
   * The RIF rail's BUY candidate (RIF → USDT0: we pay USDT0, keep the RIF). What the
   * maker's `amountIn` RIF is worth to us is {@link rifMarkUsdt0} — its replacement cost
   * while the band is below target, its MoC exit above. Refused when the buy would lift
   * RIF above RIF_SHARE_HIGH_BPS of the wallet, or the spendable USDT0 (above
   * USDT0_RESERVE) / the hourly budget could not pay it.
   */
  private async quoteRailBuy(amountIn: bigint, gasPrice: bigint): Promise<Verdict<{ candidate: PricedCandidate }>> {
    const { cfg, chain } = this;
    const p = cfg.policy;
    const t = cfg.tokens;
    if (!p.buyRif) return { ok: false, reason: "inventory: RIF buy side disabled" };
    const mix = await walletMix(chain, cfg);
    const mark = await this.rifMarkUsdt0(amountIn, mix);
    if (mark < p.minFillUsdt0) return { ok: false, reason: "inventory: below minimum fill" };
    if (mark > p.maxFillUsdt0) return { ok: false, reason: "inventory: above maximum fill" };
    if (shareAfterBuy(mix, amountIn, mark) > p.rifShareHighBps) return { ok: false, reason: "inventory: RIF share would exceed RIF_SHARE_HIGH_BPS" };
    const shape = gasShape("inventory", "inventory", t.rif, t.usdt0, cfg.settlement);
    const learned = this.gasRatios.typicalEstimate(shape);
    const estimate = learned !== undefined && learned > p.inventoryGasEstimate ? learned : p.inventoryGasEstimate;
    const gasUnits = this.gasRatios.priced(shape, estimate);
    const rebalanceWei = await this.railBuyRebalanceWei(gasPrice, amountIn, mix);
    const cost = await this.rbtcToUsdt0(gasPrice * gasUnits + rebalanceWei);
    if (cost === undefined) return { ok: false, reason: "inventory: cannot price gas in USDT0" };
    const grossOut = mark - p.minProfitUsdt0;
    if (grossOut <= 0n) return { ok: false, reason: "inventory: no edge at this size" };
    const spendable = mix.usdt0 > p.usdt0Reserve ? mix.usdt0 - p.usdt0Reserve : 0n;
    const room = this.budget.remaining(t.usdt0, Date.now());
    const capOut = spendable < room ? spendable : room;
    if (capOut < grossOut - cost) return { ok: false, reason: "inventory: no capacity (USDT0 above the reserve / hourly budget)" };
    return { ok: true, candidate: { strategy: "inventory", grossOut, capOut, costOut: cost, gasUnits, source: "moc-rail" } };
  }

  /** USDT0 units it costs to buy back `rif` through the rail (pool → redeemTP, the fee and `haircutBps` on top). */
  private async railReplaceUsdt0(rif: bigint, haircutBps: bigint = this.cfg.policy.rifRailHaircutBps, pACtp?: bigint): Promise<bigint> {
    const price = pACtp ?? (await mocPACtp(this.chain, this.cfg));
    return quoteUsdt0ForUsdrif(this.chain, this.cfg, railUsdrifFor(rif, price, haircutBps));
  }

  /**
   * What `rif` RIF bought from a maker is worth to us, USDT0 units. While RIF stays at or
   * below RIF_SHARE_TARGET_BPS after the buy, it replaces a refill we would otherwise pay
   * for: its replacement cost (pool → redeemTP + the MoC fee; no haircut — the RIF is in
   * hand, nothing waits in a queue). Above target it is excess the band will sell: its
   * MoC exit — `mintTP` at the oracle (− the fee and the haircut), USDRIF → USDT0 on the pool.
   */
  private async rifMarkUsdt0(rif: bigint, mix: WalletMix): Promise<bigint> {
    const p = this.cfg.policy;
    const usd18 = rifValue18(rif, mix.pACtp);
    if (shareAfterBuy(mix, rif, usd18 / 10n ** 12n) <= p.rifShareTargetBps) return this.railReplaceUsdt0(rif, 0n, mix.pACtp);
    return quoteUsdrifToUsdt0(this.chain, this.cfg, (usd18 * (10_000n - MOC_FEE_BPS - p.rifRailHaircutBps)) / 10_000n);
  }

  /**
   * A RIF buy's rebalance share: none while RIF stays at or below target after it (the
   * buy REPLACES a refill — it causes no rebalance), else its share of the drain.
   */
  private async railBuyRebalanceWei(gasPrice: bigint, rif: bigint, mix: WalletMix): Promise<bigint> {
    const usd6 = rifValue18(rif, mix.pACtp) / 10n ** 12n;
    if (shareAfterBuy(mix, rif, usd6) <= this.cfg.policy.rifShareTargetBps) return 0n;
    return this.rebalanceShareWei(gasPrice, rif, this.railBatch("buyRif", mix));
  }

  /** The rebalance batch a rail fill shares (RIF units): the band leg it moves toward — refill (target − low) or drain (high − target). */
  private railBatch(direction: "sellRif" | "buyRif", mix: WalletMix): bigint {
    const p = this.cfg.policy;
    const widthBps = direction === "sellRif" ? p.rifShareTargetBps - p.rifShareLowBps : p.rifShareHighBps - p.rifShareTargetBps;
    const { total18 } = rifBand(mix, p);
    return mix.pACtp === 0n ? 0n : (total18 * widthBps * 10n ** 18n) / 10_000n / mix.pACtp;
  }

  /** What the fill earns before gas, in USDT0 units. */
  private async edgeUsdt0(direction: Direction, paid: bigint, received: bigint): Promise<bigint> {
    if (direction === "sellRif") return received - (await this.railReplaceUsdt0(paid));
    if (direction === "sellRifUsdrif") {
      // The USDRIF received buys the RIF back with one redemption: no pool leg (USDRIF ≈ $1).
      const replace = railUsdrifFor(paid, await mocPACtp(this.chain, this.cfg), this.cfg.policy.rifRailHaircutBps);
      return (received - replace) / 10n ** 12n;
    }
    if (direction === "buyRif") return (await this.rifMarkUsdt0(received, await walletMix(this.chain, this.cfg))) - paid;
    if (direction === "buyUsdrif") {
      const rif = ((await rifForUsdrif(this.chain, this.cfg, received)) * (10_000n - MOC_FEE_BPS)) / 10_000n;
      return (await quoteRifToUsdt0(this.chain, this.cfg, rif)) - paid;
    }
    // Sell side: replacing `paid` USDRIF costs ~$1 each plus the MoC mint fee.
    return received - mintReplaceUsdt0(paid);
  }

  /**
   * This fill's share (wei) of the rebalance it causes: redeem/sell gas + the MoC exec
   * fee. `amount` is the USDRIF received (buy side, batched by REDEEM_MIN_USDRIF) or,
   * on the rail, the RIF moved (batched by the band leg it moves toward, {@link railBatch}).
   */
  private async rebalanceShareWei(gasPrice: bigint, amount: bigint, batch: bigint = this.cfg.policy.redeemMin): Promise<bigint> {
    const p = this.cfg.policy;
    const execFee = await this.chain.pub
      .readContract({ address: this.cfg.moc.queue, abi: MOC_QUEUE_ABI, functionName: "getExecFee", args: [OPER_REDEEM_TP] })
      .catch(() => 0n);
    return rebalanceShare(gasPrice * p.rebalanceGas + execFee, amount, batch);
  }

  /** `rest`: a verdict about the order's terms (see FillOutcome.rest), not our transient state. */
  private skip(orderHash: Hex, reason: string, rest = false, recheckAt?: number): FillOutcome {
    if (this.skipped.get(orderHash) !== reason) {
      if (this.skipped.size > 5_000) this.skipped.clear(); // a long-running host must not grow without bound
      this.skipped.set(orderHash, reason);
      this.log(`· [inventory] skip ${orderHash}: ${reason}${recheckAt !== undefined ? ` (re-quote at ${new Date(recheckAt).toISOString()})` : ""}`);
    }
    return { orderHash, status: "skipped", reason, strategy: "inventory", ...(rest ? { rest: true } : {}), ...(rest && recheckAt !== undefined ? { recheckAt } : {}) };
  }

  /**
   * For a DECAYING order a gate refused: when it is expected to pass (ms), with the
   * market held fixed (./recheck.ts). One extra read (the lens bump the preview was
   * priced at), only on this path; a failed read is simply no prediction.
   */
  private async recheckAt(order: Order, gasPrice: bigint, paid: bigint, received: bigint, passes: (paid: bigint, received: bigint) => boolean): Promise<number | undefined> {
    if (isFixedPrice(order)) return undefined;
    try {
      const bumpNow = await previewBump(this.chain, this.cfg.lens, order, this.chain.me, gasPrice);
      return recheckAtMs(order, bumpNow, paid, received, BigInt(Math.floor(Date.now() / 1000)), passes);
    } catch {
      return undefined;
    }
  }

  private async tryFill(orderHash: Hex, order: Order, sig: Hex, fillable: bigint, direction: Direction): Promise<FillOutcome> {
    const { cfg, chain } = this;
    const p = cfg.policy;
    const { pay, receive } = legsFor(direction, cfg.tokens);
    const now = Date.now();

    // 0. Gas price ceiling (MAX_GAS_PRICE_GWEI) — the same price is what we send at.
    const gasPrice = await chain.pub.getGasPrice();
    const priceErr = this.guard.checkGasPrice(gasPrice);
    if (priceErr) return this.skip(orderHash, priceErr);

    // 1. Size: the most we are willing to PAY in this fill.
    //    Previewed at the gas price we send with (a priority / gas-bump tick reads it).
    let full = await previewFill(chain, cfg.lens, order, fillable, chain.me, gasPrice);
    const paidFull = full.paid[0] ?? 0n;
    const receivedFull = full.received[0] ?? 0n;
    const notionalFull = notionalUsdt0(direction, paidFull, receivedFull);
    const held = await balanceOf(chain, pay);
    // The rail never spends USDT0_RESERVE (it backs the USDRIF buy side).
    const balance = direction === "buyRif" ? (held > p.usdt0Reserve ? held - p.usdt0Reserve : 0n) : held;
    const budgetLeft = this.budget.remaining(pay, now);
    // The USDT0-notional cap, converted into units of the token we pay.
    const capByNotional = notionalFull === 0n ? 0n : (paidFull * p.maxFillUsdt0) / notionalFull;
    const capPaid = [capByNotional, balance, budgetLeft].reduce((a, b) => (a < b ? a : b));
    let fillAmount = capFillAmount(fillable, paidFull, capPaid);
    // A FILL-ONCE order takes the whole order or nothing (policy.ts `fillOnceBlocker`):
    // a capped size would only revert FillOnceMustBeFull. `rest` when the order's own
    // size is over MAX_FILL_USDT0 (a verdict about the order), not our balance / budget.
    if (fillAmount !== fillable && isFillOnce(order)) {
      const tooBig = capByNotional < paidFull;
      return this.skip(
        orderHash,
        `fill-once order: the whole order (pay ${paidFull}) exceeds our cap ${capPaid} (${tooBig ? "MAX_FILL_USDT0" : `balance ${balance}, budget ${budgetLeft}`}) — a partial fill reverts FillOnceMustBeFull`,
        tooBig,
      );
    }
    if (fillAmount === 0n) return this.skip(orderHash, `no capacity (balance ${balance}, budget ${budgetLeft})`);
    if (fillAmount !== fillable) full = await previewFill(chain, cfg.lens, order, fillAmount, chain.me, gasPrice);
    const paid = full.paid[0] ?? 0n;
    const received = full.received[0] ?? 0n;
    if (paid > capPaid) return this.skip(orderHash, "re-preview above cap");
    // Below the minimum: about the ORDER only when even its uncapped size is (else our balance / budget capped it).
    if (notionalUsdt0(direction, paid, received) < p.minFillUsdt0) return this.skip(orderHash, "below minimum fill", notionalFull < p.minFillUsdt0);

    // 2. Price.
    const price = priceOk(direction, paid, received, p);
    if (!price.ok) {
      return this.skip(orderHash, price.reason, true, await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => priceOk(direction, pd, rv, p).ok));
    }

    // 2b. RIF buys: never past the band's ceiling (RIF is volatile: the wallet holds a minority).
    if (direction === "buyRif" && shareAfterBuy(await walletMix(chain, cfg), received, paid) > p.rifShareHighBps) {
      return this.skip(orderHash, `RIF share would exceed RIF_SHARE_HIGH_BPS ${p.rifShareHighBps}`);
    }

    // 2c. Delivering RIF: MoC must be able to redeem its replacement (not paused / liquidated).
    if (sellsRif(direction)) {
      const blocked = await mocRedeemBlocker(chain, cfg, paid);
      if (blocked) return this.skip(orderHash, blocked);
    }

    // 3. Buy side: the live exit (redeem at oracle − MoC fee, sell RIF on the pool) must beat what we pay.
    if (direction === "buyUsdrif") {
      const rif = ((await rifForUsdrif(chain, cfg, received)) * (10_000n - MOC_FEE_BPS)) / 10_000n;
      const exitUsdt0 = await quoteRifToUsdt0(chain, cfg, rif);
      const exit = exitOk(paid, exitUsdt0, p);
      if (!exit.ok) {
        // The exit is the received USDRIF's round trip: it scales with what we receive.
        const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => exitOk(pd, scaleUp(exitUsdt0, rv, received), p).ok);
        return this.skip(orderHash, exit.reason, true, at);
      }
    }

    // 3b. All-in cost: the fill's own gas, its share of the rebalance it causes and a
    //     minimum profit, priced in USDT0 at max(pool quote, RBTC_PRICE_USD). A fill
    //     whose spread does not cover them is skipped (audit follow-up 2026-10-05).
    //     The fill's gas is priced at estimate × r (gasRatio.ts), r learned per shape.
    const shape = gasShape("inventory", "inventory", receive, pay, cfg.settlement);
    const edgeUsdt0 = await this.edgeUsdt0(direction, paid, received);
    const rebalanceWei =
      direction === "buyRif"
        ? await this.railBuyRebalanceWei(gasPrice, received, await walletMix(chain, cfg))
        : sellsRif(direction)
          ? await this.rebalanceShareWei(gasPrice, paid, this.railBatch("sellRif", await walletMix(chain, cfg)))
          : await this.rebalanceShareWei(gasPrice, direction === "buyUsdrif" ? received : paid);
    const preCost = await this.rbtcToUsdt0(gasPrice * this.gasRatios.priced(shape, p.inventoryGasEstimate) + rebalanceWei);
    if (preCost === undefined) return this.skip(orderHash, "cannot price gas in USDT0 (no pool quote and no RBTC_PRICE_USD)");
    // The edge at another (paid, received), the market held: buy — the exit value
    // (edge + paid) scales with the USDRIF received; sell — received − mint cost.
    // rail — received − the replacement cost, which scales with the RIF paid.
    const edgeAt = (pd: bigint, rv: bigint) =>
      paysUsdt0(direction)
        ? scaleUp(edgeUsdt0 + paid, rv, received) - pd
        : direction === "sellRif"
          ? rv - scaleUp(received - edgeUsdt0, pd, paid)
          : direction === "sellRifUsdrif"
            ? rv / 10n ** 12n - scaleUp(received / 10n ** 12n - edgeUsdt0, pd, paid)
            : rv - mintReplaceUsdt0(pd);
    const pre = inventoryProfitOk(edgeUsdt0, preCost, p.minProfitUsdt0);
    if (!pre.ok) {
      const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => inventoryProfitOk(edgeAt(pd, rv), preCost, p.minProfitUsdt0).ok);
      return this.skip(orderHash, pre.reason, true, at);
    }

    // 4. Floor: the bump we just priced at. Inclusion at a worse tick reverts (BumpTooLow).
    const minBumpBps = await previewBump(chain, cfg.lens, order, chain.me, gasPrice);
    const data = encodeFillUpTo({ order, sig, fillAmount, minBumpBps });

    // 5. Allowance for Settlement to pull what we pay (direct-approval path): the maximum,
    //    once — Settlement pulls from the filler only inside fills the filler sends
    //    (chain.ts `maxApprovalSpender`).
    //    Live, a missing approval is its own tx: send it and come back next tick.
    const hourly = pay.toLowerCase() === cfg.tokens.usdt0.toLowerCase() ? p.hourlyUsdt0 : sellsRif(direction) ? p.hourlyRif : p.hourlyUsdrif;
    const appr = await allowanceCall(chain, pay, cfg.settlement, paid, hourly, undefined, true);
    if (appr) {
      if (cfg.dryRun) this.log(`[dry-run] would approve ${cfg.settlement} for ${appr.amount} of ${pay}`);
      else return this.sendApproval(orderHash, pay, appr, gasPrice);
    }

    // 6. Simulate the exact calldata from our address.
    // Inside another filler's SOFT window we fill as an outsider: the preview above
    // (filler = our EOA) already priced the premium, so the gates saw it; say so.
    const ex = exclusivityFor(order, chain.me, BigInt(Math.floor(now / 1000)));
    const premium = ex.kind === "soft" ? ` (in-window outsider: +${ex.overrideBps} bps to the maker)` : "";
    const tag = `${direction} ${orderHash} pay ${paid} ${pay} for ${received} ${receive} @ ${fmt18(price.price)}${premium}`;
    let simPaid = paid;
    let simReceived = received;
    try {
      const sim = await chain.pub.call({ account: chain.me, to: cfg.settlement, data });
      if (!sim.data) throw new Error("simulation returned no data");
      const out = decodeFillUpToResult(sim.data);
      simPaid = out.paid[0] ?? 0n;
      simReceived = out.received[0] ?? 0n;
    } catch (e) {
      // In dry-run the Settlement approval may not exist yet, so a revert there is
      // reported rather than fatal. Live, nothing is sent without a clean simulation.
      if (!cfg.dryRun) throw e;
      this.log(`[dry-run] simulation reverted (missing approval?): ${e instanceof Error ? e.message.split("\n")[0] : e}`);
      this.log(`[dry-run] [inventory] would fill ${tag}`);
      return { orderHash, status: "dry-run", paid, received, strategy: "inventory" };
    }
    if (simPaid > paid || simReceived < received) throw new Error("simulation worse than preview");

    if (cfg.dryRun) {
      this.log(`[dry-run] [inventory] would fill ${tag} (simulation ok)`);
      return { orderHash, status: "dry-run", paid: simPaid, received: simReceived, strategy: "inventory" };
    }

    // 7. Gas limit = estimate × 1.25; the shared hourly budget must cover limit × price.
    const est = await chain.pub.estimateGas({ account: chain.me, to: cfg.settlement, data, gasPrice });
    const gas = (est * GAS_LIMIT_PCT + 99n) / 100n;
    const room = this.guard.gasRoom(gas * gasPrice, Date.now());
    if (room) return this.skip(orderHash, room);
    // Re-check the all-in gate with the REAL estimate × r (what the receipt is
    // expected to charge; a heavier burn loses at most (receipt − r × est) × price).
    const pricedGas = this.gasRatios.priced(shape, est);
    const realCost = await this.rbtcToUsdt0(gasPrice * pricedGas + rebalanceWei);
    if (realCost === undefined) return this.skip(orderHash, "cannot price gas in USDT0");
    const post = inventoryProfitOk(edgeUsdt0, realCost, p.minProfitUsdt0);
    if (!post.ok) {
      const at = await this.recheckAt(order, gasPrice, paid, received, (pd, rv) => inventoryProfitOk(edgeAt(pd, rv), realCost, p.minProfitUsdt0).ok);
      return this.skip(orderHash, post.reason, true, at);
    }

    // 8. Broadcast (legacy, Rootstock has no EIP-1559 market) and return: the
    //    receipt is read by a later tick. The outflow is reserved until then.
    const usdt0Eq = (amt: bigint, token: string) => (token.toLowerCase() === cfg.tokens.usdt0.toLowerCase() ? amt : amt / 10n ** 12n);
    const profitEst =
      direction === "buyUsdrif"
        ? (usdt0Eq(simReceived, receive) * (10_000n - MOC_FEE_BPS)) / 10_000n - simPaid
        : direction === "buyRif"
          ? scaleUp(edgeUsdt0 + paid, simReceived, received) - simPaid // the mark, as the gate above
        : direction === "sellRif"
          ? simReceived - scaleUp(received - edgeUsdt0, simPaid, paid) // the rail's replacement cost, as the gate above
        : direction === "sellRifUsdrif"
          ? simReceived / 10n ** 12n - scaleUp(received / 10n ** 12n - edgeUsdt0, simPaid, paid) // USDRIF at $1, in USDT0 units
          : simReceived - mintReplaceUsdt0(simPaid); // the mint fee too, as the gate above
    const r = await broadcast(chain, this.guard, {
      to: cfg.settlement,
      data,
      gas,
      gasPrice,
      kind: "fill",
      strategy: "inventory",
      orderHash,
      expiry: order.expiry,
      reserve: { budget: "inventory", token: pay, amount: simPaid },
      gasMeter: { shape, estimate: est.toString() },
      info: {
        tag,
        payToken: pay,
        paid: simPaid.toString(),
        recvToken: receive,
        received: simReceived.toString(),
        profitEst: profitEst.toString(),
        profitToken: cfg.tokens.usdt0,
      },
    });
    switch (r.kind) {
      case "refused":
        return this.skip(orderHash, r.reason);
      case "failed":
        throw new Error(r.reason);
      case "sent":
        this.onSpend();
        this.log(`→ [inventory] sent fill ${tag} tx ${r.tx} (gas limit ${gas} @ ${gasPrice} wei, estimate ${est}, priced ${pricedGas})`);
        return { orderHash, status: "pending", tx: r.tx, paid: simPaid, received: simReceived, strategy: "inventory", final: true };
    }
  }

  /** Send the approval a fill needs as its own tx; the fill itself is retried after it is mined. */
  private async sendApproval(orderHash: Hex, token: Hex, appr: { data: Hex; amount: bigint; reset: boolean }, gasPrice: bigint): Promise<FillOutcome> {
    const { cfg, chain } = this;
    const backoffKey = `approve:${token}:${cfg.settlement}`;
    const blocked = this.guard.admit(backoffKey, "approve", Date.now());
    if (blocked) return this.skip(orderHash, `approval ${blocked.reason}`);
    const r = await estimateAndBroadcast(chain, this.guard, { to: token, data: appr.data, gasPrice, kind: "approve", strategy: "inventory", backoffKey, info: { note: `approve ${cfg.settlement} for ${appr.amount} of ${token}` } });
    if (r.kind === "refused") return this.skip(orderHash, r.reason);
    if (r.kind === "failed") throw new Error(r.reason);
    this.onSpend();
    this.log(`→ [inventory] sent ${appr.reset ? "approval reset (0)" : `approval of ${appr.amount}`} of ${token} to Settlement, tx ${r.tx} — the fill follows once it is mined`);
    return { orderHash, status: "pending", reason: "approval sent", tx: r.tx, strategy: "inventory", final: true };
  }
}

/**
 * An error's first line plus viem's `details` (the node's own message and code), which the
 * first line alone drops: a spot ticket failed three times on a bare "RPC Request failed."
 * (order 0x6f70…dea3, 2026-12-05) with nothing to tell a revert from a dead endpoint.
 */
export function errLine(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const first = e.message.split("\n")[0]!;
  const err = e as { code?: unknown; details?: unknown; cause?: { code?: unknown } };
  const c = typeof err.code === "number" ? err.code : err.cause?.code;
  const details = err.details;
  const code = typeof c === "number" ? ` (code ${c})` : "";
  let d: { data?: unknown; cause?: unknown } | undefined = err;
  let data = "";
  for (let i = 0; d && i < 6 && !data; i++) {
    if (typeof d.data === "string" && d.data.startsWith("0x") && d.data.length > 2) data = ` data ${d.data.slice(0, 74)}`;
    d = d.cause as typeof d;
  }
  return typeof details === "string" && details && !first.includes(details) ? `${first} ${details}${code}${data}` : `${first}${code}${data}`;
}
