import { decodeFillUpToResult, encodeErc2612Permit, encodeFillUpTo, type Erc2612Permit, type Order } from "@1delta-x/sdk";
import type { Address, Hex } from "viem";

import { allowanceCall, balanceOf, previewBump, previewFill, type Chain } from "./chain";
import { spotBand, type Config, type SpotReserve } from "./config";
import type { FillOutcome } from "./filler";
import { gasShape, type GasRatios } from "./gasRatio";
import { broadcast, type Guard } from "./guard";
import type { BookEntry } from "./intake";
import { claimedPair, exclusivityFor, fillOnceBlocker, fmtUnits, isDeltaVerify, plainShape, type Budget, type Verdict } from "./policy";
import type { PricedCandidate } from "./quote";

/**
 * SPOT RESERVES (2026-10-19, INVENTORY-POLICY §9): small tickets filled from the wallet.
 *
 * The wallet holds small reserves of the busiest assets (`SPOT_RESERVES`, e.g. WRBTC $60,
 * USDRIF $50) next to its USD₮0. A PULL ticket of `MIN_FILL_USDT0`..`SPOT_MAX_TICKET_USD`
 * between any two of {USD₮0, the reserves} — and not claimed by another inventory
 * direction (`claimedPair`) — is filled from the wallet with `fillUpTo` (~92k gas)
 * instead of routed (222k–409k). It is:
 *   • VALUED at the live pool quote for swapping the received token back into the paid
 *     one (`dexQuoteFee`, the route's own pool quoting), grossed up to the pool's PRE-FEE
 *     rate less the fee part the wallet keeps (`feeShared`, SPOT_FEE_SHARE_BPS): a spot
 *     fill swaps nothing, so it pays no pool fee — half of it goes to the maker, half is
 *     kept as spread toward the operator's eventual re-centring swap (2026-10-20);
 *   • GATED at fill time: value − paid ≥ the fill's gas (estimate × r) + its share of the
 *     rebalance swap it causes + the min profit;
 *   • QUOTED at that value less `SPOT_CHARGE_GAS` (150k, about a direct DEX swap's
 *     86–132k) against the real ~92k: on a 0.3 % pool the maker gets ~0.15 % more than
 *     swapping on the DEX themselves, gasless; the gas gap is the margin.
 * GASLESS MAKERS (2026-10-20): an order funded only by its maker's ERC-2612 permit
 * (`permit(maker, Settlement, …)`, ./permit.ts) cannot be carried by an EOA `fillUpTo`, so
 * the wallet RELAYS the permit in its own tx first (`permit()` is public; SPOT_PERMIT_GAS,
 * 100k; 92k on the fork) once the gate passes with that gas included, and fills on the next tick, when the
 * lens reports the order funded — ~200–260k gas in two txs against the route's 303–409k.
 * NO SWAP RUNS ON ITS OWN (operator's rule, 2026-10-19: unpredictable gas and conversion
 * fees). Reserves move only with the flow. At a threshold — the paid reserve cannot cover
 * the ticket, or the fill would lift the RECEIVED reserve past its band top — spot passes,
 * and the ticket is QUOTED AND FILLED THROUGH THE DEX ROUTE instead: the quoter prices both
 * strategies in parallel and the dispatcher hands a spot skip (never `final`) to the route
 * in the same sweep. Spot never blocks a pair. Re-centring a reserve is an operator action
 * (rebalance.ts `spotStep`, `POST /rebalance-spot`).
 */

/** The `Budget` key spot outflows are counted under, in USD₮0 units (6 dec). */
export const SPOT_BUDGET_KEY = "spot-usd" as Address;

export interface SpotDeps {
  /** Best exact-input pool output (routeFiller.ts `dexQuote`). */
  dexQuote(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<bigint | undefined>;
  /** The same, with the best path's compound pool fee in ppm (routeFiller.ts `dexQuoteFee`). */
  dexQuoteFee(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<{ amount: bigint; feePpm: number } | undefined>;
  /** RBTC wei → `token` units at the route's reference price (routeFiller.ts `nativeToToken`). */
  nativeToToken(wei: bigint, token: Address): Promise<bigint | undefined>;
  /**
   * Whether another strategy fills this gasless order with the permit INSIDE its fill
   * (the redeem solver v2): then spot never relays the permit in a tx of its own.
   */
  permitInFill?(entry: BookEntry): boolean;
}

/** What the spot path needs from the inventory Filler it runs inside. */
export interface SpotHost {
  skip(orderHash: Hex, reason: string, rest?: boolean): FillOutcome;
  sendApproval(orderHash: Hex, token: Hex, appr: { data: Hex; amount: bigint; reset: boolean }, gasPrice: bigint): Promise<FillOutcome>;
  onSpend(): void;
  log(m: string): void;
}

const lc = (a: string) => a.toLowerCase();

/**
 * A pool output `out` (after a `feePpm` fee) re-priced with `shareBps` of that fee handed
 * back: out × (1e6 − fee × (1 − share)) / (1e6 − fee). share 0 = `out`; 10000 = the pre-fee rate.
 */
export function feeShared(out: bigint, feePpm: number, shareBps: bigint): bigint {
  const f = BigInt(feePpm);
  if (f <= 0n || f >= 1_000_000n || shareBps === 0n) return out;
  return (out * (1_000_000n * 10_000n - f * (10_000n - shareBps))) / ((1_000_000n - f) * 10_000n);
}
const GAS_LIMIT_PCT = 125n;

export class SpotFiller {
  constructor(
    private readonly cfg: Config,
    private readonly chain: Chain,
    private readonly budget: Budget,
    private readonly guard: Guard,
    private readonly gasRatios: GasRatios,
    private readonly deps: SpotDeps,
  ) {}

  get enabled(): boolean {
    return this.cfg.policy.spot.reserves.length > 0;
  }

  /** The spot assets: USD₮0 (the hub) and every reserve. */
  private isSpotToken(t: string): boolean {
    return lc(t) === lc(this.cfg.tokens.usdt0) || this.cfg.policy.spot.reserves.some((r) => lc(r.token) === lc(t));
  }

  reserveOf(t: string): SpotReserve | undefined {
    return this.cfg.policy.spot.reserves.find((r) => lc(r.token) === lc(t));
  }

  /** Spot's pair: both tokens spot assets, distinct, and no enabled inventory direction owns it. */
  isSpotPair(tokenIn: Address, tokenOut: Address): boolean {
    return this.enabled && lc(tokenIn) !== lc(tokenOut) && this.isSpotToken(tokenIn) && this.isSpotToken(tokenOut) && !claimedPair(tokenIn, tokenOut, this.cfg);
  }

  /**
   * RBTC OUT: the NativeUnwrapModule spot tickets may name (SpotPolicy.nativeUnwrap), with
   * the wrapped coin its leg must carry. Undefined = native-out tickets are not spot's.
   */
  private get nativeUnwrap(): { module: Address; wrapped: Address } | undefined {
    const m = this.cfg.policy.spot.nativeUnwrap;
    return m ? { module: m, wrapped: this.cfg.wrbtc } : undefined;
  }

  /** Whether spot quotes and fills RBTC-out tickets (the NativeUnwrapModule shape) paying `tokenOut`: WRBTC, a reserve. */
  nativeOutOn(tokenOut: Address): boolean {
    return this.enabled && !!this.nativeUnwrap && lc(tokenOut) === lc(this.cfg.wrbtc) && !!this.reserveOf(tokenOut);
  }

  /**
   * Zero-RPC classification: the plain shape, PULL, fillable by us now, a spot pair; `permit` = a gasless maker's to relay first.
   * `nativeOut`: the RBTC-out shape (the WRBTC leg to the NativeUnwrapModule + its one MAKE
   * item, policy.ts `nativeOutShape`): the wallet pays the WRBTC leg as for any WRBTC ticket
   * and the item unwraps it to the maker inside the same `fillUpTo` (Settlement delivers the
   * outputs before it runs the items).
   */
  classify(entry: BookEntry, me: Address): Verdict<{ tokenIn: Address; tokenOut: Address; permit?: Erc2612Permit; nativeOut?: boolean }> {
    const order = entry.announce.order;
    const native = this.nativeUnwrap;
    const shape = plainShape(order, { hasPermitBatch: !!entry.announce.permitBatch, sigless: !!entry.announce.sigless, ...(native ? { nativeUnwrap: native } : {}) });
    if (!shape.ok) return shape;
    if (shape.nativeOut) {
      // plainShape admits the item shape ahead of its validator check: spot takes the bare shape only.
      if (order.validators.length || order.invariants.length) return { ok: false, reason: "spot: validators/invariants not supported" };
      if (!this.nativeOutOn(order.legsOut[0]!.token)) return { ok: false, reason: "spot: native-out needs a WRBTC reserve and NATIVE_UNWRAP_MODULE" };
    } else if (order.items.length) return { ok: false, reason: "spot: items not supported" };
    if (isDeltaVerify(order)) return { ok: false, reason: "spot: delta-verify order needs a callback filler" };
    const permit = entry.fillPermit;
    if (permit && lc(permit.spender) !== lc(this.cfg.settlement)) return { ok: false, reason: "spot: the maker's permit is not for Settlement" };
    const ex = exclusivityFor(order, me, BigInt(Math.floor(Date.now() / 1000)));
    if (ex.kind === "hard") return { ok: false, reason: "spot: exclusive to another filler" };
    const tokenIn = order.legsIn[0]!.token;
    const tokenOut = order.legsOut[0]!.token;
    if (!this.isSpotPair(tokenIn, tokenOut)) return { ok: false, reason: "spot: not a spot pair" };
    if (permit && lc(permit.token) !== lc(tokenIn)) return { ok: false, reason: "spot: the maker's permit is not for the input token" };
    return { ok: true, tokenIn, tokenOut, ...(permit ? { permit } : {}), ...(shape.nativeOut ? { nativeOut: true } : {}) };
  }

  /** The maker's price for `amount` of `tokenIn` in `tokenOut`: the pool output with SPOT_FEE_SHARE_BPS of its fee handed back, and the raw pool output. */
  private async value(tokenIn: Address, tokenOut: Address, amount: bigint): Promise<{ value: bigint; pool: bigint } | undefined> {
    const q = await this.deps.dexQuoteFee(tokenIn, tokenOut, amount);
    if (!q || q.amount === 0n) return undefined;
    return { value: feeShared(q.amount, q.feePpm, this.cfg.policy.spot.feeShareBps), pool: q.amount };
  }

  /**
   * What spot would pay for `amount` of `tokenIn` in `tokenOut` before gas — the pool output
   * with SPOT_FEE_SHARE_BPS of its fee handed back (the redeem strategy's best-other-route
   * price, engine.ts `altGross`). `undefined` with no pool quote.
   */
  async marketValue(tokenIn: Address, tokenOut: Address, amount: bigint): Promise<bigint | undefined> {
    return (await this.value(tokenIn, tokenOut, amount))?.value;
  }

  /** USD₮0 (6 dec) value of `amount` of `token`: 1:1 for USD₮0, else the pool quote into it. */
  private async usd6(token: Address, amount: bigint): Promise<bigint | undefined> {
    if (lc(token) === lc(this.cfg.tokens.usdt0)) return amount;
    return this.deps.dexQuote(token, this.cfg.tokens.usdt0, amount);
  }

  /** What the wallet may pay out of `token`: its balance above USDT0_RESERVE for USD₮0, all of it otherwise. */
  private async spendable(token: Address): Promise<bigint> {
    const bal = await balanceOf(this.chain, token);
    if (lc(token) !== lc(this.cfg.tokens.usdt0)) return bal;
    const r = this.cfg.policy.usdt0Reserve;
    return bal > r ? bal - r : 0n;
  }

  /**
   * This fill's share (wei) of a rebalance swap, pro rata to its USD over one band's width.
   * Reserves are rebalanced only by the OPERATOR (rebalance.ts `spotStep`, never on its own),
   * so the default SPOT_REBALANCE_GAS is 0: fills charge nothing they do not cause.
   */
  private rebalanceShareWei(gasPrice: bigint, usd6: bigint, tokenIn: Address, tokenOut: Address): bigint {
    const p = this.cfg.policy.spot;
    const res = this.reserveOf(tokenOut) ?? this.reserveOf(tokenIn);
    if (!res || p.rebalanceGas === 0n) return 0n;
    const width = (res.targetUsd6 * spotBand(res, p)) / 10_000n;
    const whole = gasPrice * p.rebalanceGas;
    if (width === 0n || usd6 >= width) return whole;
    return (whole * usd6 + width - 1n) / width;
  }

  /**
   * With no automatic rebalancing, a fill must not grow the RECEIVED reserve past its
   * band's top (target × (1 + SPOT_BAND_BPS)) — the wallet would otherwise pile up a
   * volatile asset nothing sells down. USD₮0 (the hub) has no cap. `addUsd6` = the fill's
   * USD value. Returns the refusal, or undefined.
   */
  private async overReserve(tokenIn: Address, addUsd6: bigint): Promise<string | undefined> {
    const res = this.reserveOf(tokenIn);
    if (!res) return undefined;
    const bal = await balanceOf(this.chain, tokenIn);
    const held = bal === 0n ? 0n : await this.usd6(tokenIn, bal);
    if (held === undefined) return "spot: cannot value the received reserve";
    const top = (res.targetUsd6 * (10_000n + spotBand(res, this.cfg.policy.spot))) / 10_000n;
    return held + addUsd6 > top ? `spot: would lift the ${tokenIn} reserve to $${fmtUnits(held + addUsd6, 6)}, over its band top $${fmtUnits(top, 6)}` : undefined;
  }

  /**
   * The spot QUOTE candidate (pull, no permit): gross = the pool quote for `amountIn` with
   * SPOT_FEE_SHARE_BPS of the pool fee handed back (`value`), cost = SPOT_CHARGE_GAS + the
   * min profit, capped by the paid token's spendable balance. `permit`: a gasless maker —
   * the relayed permit's gas (SPOT_PERMIT_GAS) is charged on top (`permitGasUnits`).
   * `nativeOut`: an RBTC-out ticket (`tokenOut` WRBTC, the NativeUnwrapModule shape): the
   * unwrap item's gas (SPOT_NATIVE_GAS) on top, learned under its own `+native` shape.
   */
  async quote(tokenIn: Address, tokenOut: Address, amountIn: bigint, gasPrice: bigint, permit = false, nativeOut = false): Promise<Verdict<{ candidate: PricedCandidate }>> {
    if (!this.isSpotPair(tokenIn, tokenOut)) return { ok: false, reason: "spot: not a spot pair" };
    if (nativeOut && !this.nativeOutOn(tokenOut)) return { ok: false, reason: "spot: native-out needs a WRBTC reserve and NATIVE_UNWRAP_MODULE" };
    const p = this.cfg.policy;
    const [q, spendable] = await Promise.all([this.value(tokenIn, tokenOut, amountIn), this.spendable(tokenOut)]);
    if (q === undefined) return { ok: false, reason: "spot: no pool quote" };
    const dexOut = q.pool;
    // The ticket's USD value: the output itself when it is USD₮0, else the input's pool value.
    const usd = lc(tokenOut) === lc(this.cfg.tokens.usdt0) ? dexOut : await this.usd6(tokenIn, amountIn);
    if (usd === undefined) return { ok: false, reason: "spot: cannot value the ticket in USD₮0" };
    if (usd < p.minFillUsdt0) return { ok: false, reason: "spot: below minimum fill" };
    if (usd > p.spot.maxTicketUsd6) return { ok: false, reason: `spot: above SPOT_MAX_TICKET_USD ${fmtUnits(p.spot.maxTicketUsd6, 6)}` };
    if (this.budget.remaining(SPOT_BUDGET_KEY, Date.now()) < usd) return { ok: false, reason: "spot: hourly spot budget exhausted" };
    const over = await this.overReserve(tokenIn, usd);
    if (over) return { ok: false, reason: over };
    const shape = this.fillShape(tokenIn, tokenOut, nativeOut);
    const learned = this.gasRatios.typicalEstimate(shape);
    const base = nativeOut ? p.spot.chargeGas + p.spot.nativeGas : p.spot.chargeGas;
    const charge = learned !== undefined && learned > base ? learned : base;
    const permitGasUnits = permit ? this.permitUnits(tokenIn) : 0n;
    const gasUnits = this.gasRatios.priced(shape, charge) + permitGasUnits;
    const [gasOut, profitOut] = await Promise.all([this.deps.nativeToToken(gasPrice * gasUnits, tokenOut), Promise.resolve(usd === 0n ? 0n : (p.minProfitUsdt0 * dexOut) / usd)]);
    if (gasOut === undefined) return { ok: false, reason: "spot: cannot price gas" };
    const costOut = gasOut + profitOut;
    if (spendable < q.value - costOut) return { ok: false, reason: "spot: reserve too small for this ticket" };
    return {
      ok: true,
      candidate: {
        strategy: "inventory",
        grossOut: q.value,
        capOut: spendable,
        costOut,
        gasUnits,
        ...(permitGasUnits > 0n ? { permitGasUnits } : {}),
        source: "inventory-spot",
        ...(nativeOut ? { native: "unwrap" as const } : {}),
      },
    };
  }

  /** A spot fill's gas shape; an RBTC-out fill (the unwrap item on top) learns under its own `+native` key. */
  private fillShape(tokenIn: Address, tokenOut: Address, nativeOut: boolean): string {
    return gasShape("spot", "inventory", tokenIn, tokenOut, this.cfg.settlement, undefined, nativeOut ? "native" : undefined);
  }

  /** The relayed permit's gas shape (learned from its receipts). */
  private permitShape(token: Address): string {
    return gasShape("spot-permit", "inventory", token, token, this.cfg.settlement);
  }

  /** A relayed permit's gas, priced (estimate × r): SPOT_PERMIT_GAS, or the learned estimate when higher. */
  private permitUnits(token: Address): bigint {
    const shape = this.permitShape(token);
    const learned = this.gasRatios.typicalEstimate(shape);
    const gas = this.cfg.policy.spot.permitGas;
    return this.gasRatios.priced(shape, learned !== undefined && learned > gas ? learned : gas);
  }

  /**
   * Fill one spot order from the wallet (the inventory Filler calls this; it holds the busy
   * lock and the guard admission). `permit`: the order is funded only by its maker's
   * ERC-2612 permit — once the gate passes (permit gas included) the permit is RELAYED and
   * the fill follows on a later tick, when the order reads as funded. `nativeOut`: the
   * RBTC-out shape ({@link classify}): paid and gated like a WRBTC ticket, plus the item's gas.
   */
  async fill(host: SpotHost, entry: BookEntry, tokenIn: Address, tokenOut: Address, permit?: Erc2612Permit, nativeOut = false): Promise<FillOutcome> {
    const { cfg, chain } = this;
    const p = cfg.policy;
    const order: Order = entry.announce.order;
    const { orderHash } = entry;
    const fillable = entry.state?.fillableAmount ?? 0n;
    const once = fillOnceBlocker(order, fillable);
    if (once) return host.skip(orderHash, once, true);

    const gasPrice = await chain.pub.getGasPrice();
    const priceErr = this.guard.checkGasPrice(gasPrice);
    if (priceErr) return host.skip(orderHash, priceErr);

    // 1. What the full fill pays / receives, previewed as us at the send price.
    const pv = await previewFill(chain, cfg.lens, order, fillable, chain.me, gasPrice);
    const paid = pv.paid[0] ?? 0n;
    const received = pv.received[0] ?? 0n;
    if (paid === 0n || received === 0n) return host.skip(orderHash, "spot: zero-sized preview", true);

    // 2. Value the received token at the live pool (swapping it back into the paid one), with the maker's fee share.
    const [q, usd, spendable] = await Promise.all([this.value(tokenIn, tokenOut, received), this.usd6(tokenIn, received), this.spendable(tokenOut)]);
    if (q === undefined || usd === undefined) return host.skip(orderHash, "spot: no pool quote to value the fill");
    const value = q.value;
    // The minimum sizes the ORDER, as the quote did (its amountIn = the input at its most):
    // a rising input starts under it (a $5 ticket opens at ~$4.91) and reaches it only at
    // the auction's end, so the preview's `received` alone refused every minimum-size
    // ticket until it expired (2026-12-05). Plain shape: one input leg, never proportional.
    const leg = order.legsIn[0]!;
    const most = leg.end > leg.start ? leg.end : leg.start;
    const sizeUsd = most > received ? await this.usd6(tokenIn, most) : usd;
    if (sizeUsd === undefined || sizeUsd < p.minFillUsdt0) return host.skip(orderHash, "spot: below minimum fill", true);
    if (usd > p.spot.maxTicketUsd6) return host.skip(orderHash, `spot: above SPOT_MAX_TICKET_USD`, true);
    if (paid > spendable) return host.skip(orderHash, `spot: reserve ${fmtUnits(spendable, 18)} short of ${paid} ${tokenOut}`);
    if (this.budget.remaining(SPOT_BUDGET_KEY, Date.now()) < usd) return host.skip(orderHash, "spot: hourly spot budget exhausted");
    const over = await this.overReserve(tokenIn, usd);
    if (over) return host.skip(orderHash, over);

    // 3. The all-in gate at the pre-simulation estimate: value − paid ≥ gas + rebalance share + min profit.
    const shape = this.fillShape(tokenIn, tokenOut, nativeOut);
    const rebalanceWei = this.rebalanceShareWei(gasPrice, usd, tokenIn, tokenOut);
    const profitOut = (p.minProfitUsdt0 * value) / usd;
    const permitWei = permit ? gasPrice * this.permitUnits(tokenIn) : 0n;
    const costAt = async (gasUnits: bigint) => this.deps.nativeToToken(gasPrice * this.gasRatios.priced(shape, gasUnits) + rebalanceWei + permitWei, tokenOut);
    const preCost = await costAt(nativeOut ? p.spot.fillGas + p.spot.nativeGas : p.spot.fillGas);
    if (preCost === undefined) return host.skip(orderHash, "spot: cannot price gas");
    const edge = value - paid;
    if (edge < preCost + profitOut) {
      return host.skip(orderHash, `spot: unprofitable: value ${value} − paid ${paid} = ${edge} < gas+rebalance${permit ? "+permit" : ""} ${preCost} + min profit ${profitOut}`, true);
    }

    // 3b. A gasless maker: relay the permit (its own tx); the fill follows once it is mined.
    // Not when the redeem solver v2 takes the order: it runs the permit in its own fill,
    // one tx, and a relay here would only hand it an already-funded order a block later.
    if (permit && this.deps.permitInFill?.(entry)) return host.skip(orderHash, "spot: the redeem solver v2 fills this gasless order with the permit in the fill (no relay)");
    if (permit) return this.relayPermit(host, order, orderHash, permit, gasPrice);

    // 4. Settlement may pull what we pay: the maximum, once (chain.ts `maxApprovalSpender`).
    const appr = await allowanceCall(chain, tokenOut, cfg.settlement, paid, paid, undefined, true);
    if (appr) {
      if (cfg.dryRun) host.log(`[dry-run] would approve ${cfg.settlement} for ${appr.amount} of ${tokenOut}`);
      else return host.sendApproval(orderHash, tokenOut as Hex, appr, gasPrice);
    }

    // 5. Simulate the exact calldata; the bump we priced is the on-chain floor.
    const minBumpBps = await previewBump(chain, cfg.lens, order, chain.me, gasPrice);
    const data = encodeFillUpTo({ order, sig: entry.announce.sig, fillAmount: fillable, minBumpBps });
    const tag = `spot${nativeOut ? " (RBTC out)" : ""} ${orderHash} pay ${paid} ${tokenOut} for ${received} ${tokenIn} (pool ${q.pool}, value ${value}, edge ${edge})`;
    let simPaid = paid;
    let simReceived = received;
    try {
      const sim = await chain.pub.call({ account: chain.me, to: cfg.settlement, data });
      if (!sim.data) throw new Error("simulation returned no data");
      const out = decodeFillUpToResult(sim.data);
      simPaid = out.paid[0] ?? 0n;
      simReceived = out.received[0] ?? 0n;
    } catch (e) {
      if (!cfg.dryRun) throw e;
      host.log(`[dry-run] [inventory] spot simulation reverted (missing approval?): ${e instanceof Error ? e.message.split("\n")[0] : e}`);
      return { orderHash, status: "dry-run", paid, received, strategy: "inventory" };
    }
    if (simPaid > paid || simReceived < received) throw new Error("spot: simulation worse than preview");
    if (cfg.dryRun) {
      host.log(`[dry-run] [inventory] would fill ${tag} (simulation ok)`);
      return { orderHash, status: "dry-run", paid: simPaid, received: simReceived, strategy: "inventory" };
    }

    // 6. Gas limit = estimate × 1.25 within the shared budget; re-check the gate at the real estimate × r.
    const est = await chain.pub.estimateGas({ account: chain.me, to: cfg.settlement, data, gasPrice });
    const gas = (est * GAS_LIMIT_PCT + 99n) / 100n;
    const room = this.guard.gasRoom(gas * gasPrice, Date.now());
    if (room) return host.skip(orderHash, room);
    const realCost = await costAt(est);
    if (realCost === undefined) return host.skip(orderHash, "spot: cannot price gas");
    if (edge < realCost + profitOut) return host.skip(orderHash, `spot: unprofitable at the estimate ${est}: edge ${edge} < ${realCost} + ${profitOut}`, true);

    // 7. Send; the receipt is read by a later tick. The USD outflow is reserved until then.
    const r = await broadcast(chain, this.guard, {
      to: cfg.settlement,
      data,
      gas,
      gasPrice,
      kind: "fill",
      strategy: "inventory",
      orderHash,
      expiry: order.expiry,
      reserve: { budget: "inventory", token: SPOT_BUDGET_KEY, amount: usd },
      gasMeter: { shape, estimate: est.toString() },
      info: { tag, payToken: tokenOut, paid: simPaid.toString(), recvToken: tokenIn, received: simReceived.toString(), profitEst: (edge - realCost).toString(), profitToken: tokenOut },
    });
    switch (r.kind) {
      case "refused":
        return host.skip(orderHash, r.reason);
      case "failed":
        throw new Error(r.reason);
      case "sent":
        host.onSpend();
        host.log(`→ [inventory] sent ${tag} tx ${r.tx} (gas limit ${gas} @ ${gasPrice} wei, estimate ${est})`);
        return { orderHash, status: "pending", tx: r.tx, paid: simPaid, received: simReceived, strategy: "inventory", final: true };
    }
  }

  /** Send the maker's ERC-2612 permit (`permit(maker, Settlement, …)`) from the wallet. */
  private async relayPermit(host: SpotHost, order: Order, orderHash: Hex, permit: Erc2612Permit, gasPrice: bigint): Promise<FillOutcome> {
    const { cfg, chain } = this;
    const data = encodeErc2612Permit(order.maker, permit);
    if (cfg.dryRun) {
      host.log(`[dry-run] [inventory] would relay the maker's permit for ${orderHash} (${permit.value} of ${permit.token})`);
      return { orderHash, status: "dry-run", strategy: "inventory" };
    }
    let est: bigint;
    try {
      est = await chain.pub.estimateGas({ account: chain.me, to: permit.token, data, gasPrice });
    } catch (e) {
      // Spent (front-run — the next tick reads the order as funded), expired or revoked.
      return host.skip(orderHash, `spot: the maker's permit does not run: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
    }
    const gas = (est * GAS_LIMIT_PCT + 99n) / 100n;
    const r = await broadcast(chain, this.guard, {
      to: permit.token,
      data,
      gas,
      gasPrice,
      kind: "permit",
      strategy: "inventory",
      orderHash,
      expiry: order.expiry,
      gasMeter: { shape: this.permitShape(permit.token), estimate: est.toString() },
      info: { note: `relay ${order.maker}'s permit of ${permit.value} ${permit.token} to Settlement for ${orderHash}` },
    });
    switch (r.kind) {
      case "refused":
        return host.skip(orderHash, r.reason);
      case "failed":
        throw new Error(r.reason);
      case "sent":
        host.onSpend();
        host.log(`→ [inventory] relayed the maker's permit for spot ${orderHash} tx ${r.tx} (gas limit ${gas}) — the fill follows once it is mined`);
        return { orderHash, status: "pending", reason: "permit relayed", tx: r.tx, strategy: "inventory", final: true };
    }
  }
}
