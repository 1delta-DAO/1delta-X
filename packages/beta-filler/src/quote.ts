import type { Order } from "@1delta-x/sdk";
import { getAddress, isAddress, type Address, type Hex } from "viem";

import { ROOTSTOCK_POOLS, ROOTSTOCK_SYNTHETIC_MARKETS, type Config, type QuotePolicy, type RoutePool } from "./config";
import type { Filler } from "./filler";
import type { RedeemFiller } from "./redeem";
import type { Guard } from "./guard";
import { isDeltaVerify, type Verdict } from "./policy";
import type { RouteFiller } from "./routeFiller";

/**
 * INDICATIVE QUOTES (2026-10-07) — what the filler would deliver for a market ticket
 * right now, served by the Worker's public `POST /quote` (the app reaches it through
 * its Pages worker at `/api/quote`).
 *
 *     amountOut = grossOut − ⌈gasCostOut × (1 + QUOTE_GAS_MARGIN_BPS / 1e4)⌉ − grossOut × QUOTE_TOLERANCE_BPS / 1e4
 *
 *   • grossOut — the filler's real pricing for that order shape: the best route output
 *     for `amountIn` (every configured Oku path on QuoterV2; Sushi, Nordstern and
 *     SwaptoX API routes too when the delivery is PULL — Nordstern at toAmount × (1 −
 *     NORDSTERN_HAIRCUT_BPS), never its raw figure), ranked by output net of each
 *     route's own gas — or, on the
 *     USDRIF→USDT0 pull market, the inventory strategy's price when it is better.
 *   • gasCostOut — one fill's gas in the output token, exactly as the fill gate prices
 *     it: estimate × r (the receipt/estimate ratio learned per fill shape, gasRatio.ts)
 *     × the send gas price (block minimumGasPrice × GAS_PRICE_MIN_MULT_BPS), grossed up
 *     for the solver's maker/protocol surplus split (route) or plus the fill's share of
 *     the rebalance it causes (inventory). No order exists yet, so there is nothing to
 *     simulate: the estimate is the largest one learned for the shape from our own
 *     receipts, or QUOTE_GAS_ESTIMATE_DIRECT / _PULL / INVENTORY_GAS_ESTIMATE before any.
 *   • the margin on the gas (default +20 %) is the cushion; there is NO quote haircut —
 *     the quote is fresh, and the on-chain floor of the fill's plan (minOut /
 *     amountInMaximum) bounds any move before inclusion to a revert, never a loss.
 *
 * The app signs a short DUTCH order that starts AT the quote and decays to the maker's
 * slippage floor (UniswapX-style indicative quoting): the filler fills it on its next
 * tick when the price held, or a little later down the decay when it moved. An order
 * signed from one of OUR quotes is recognised by its terms ({@link quoteMatches}) and
 * gated WITHOUT the route haircut (RouteFiller): the quote's gas margin is the cushion,
 * so a quote the filler itself issued is not then refused for a haircut it never
 * charged. Everything else keeps the normal gate.
 */

export type Delivery = "direct" | "pull";
/**
 * What a request may ask for: a delivery, or `auto` — the filler prices the route on
 * DIRECT delivery and the inventory on PULL (the inventory EOA cannot fill a direct
 * order) and answers the better, naming its delivery: the app then signs that one
 * (2026-10-14, the RIF rail). A ticket worth ≥ ROUTE_AUTO_PULL_USD also prices the route
 * on PULL (2026-11-25): only there do the API sources compete, and on a large ticket their
 * routing can beat the pools by more than the pull fill's extra gas.
 */
export type RequestDelivery = Delivery | "auto";
/**
 * How an RBTC receipt is delivered in the fill, as the quote priced it (the app signs that one):
 * `balance` = the `NativeBalance` view on a DIRECT order (the solver unwraps and sends);
 * `unwrap` = the NativeUnwrapModule MAKE item on a PULL order (the wallet pays WRBTC to the
 * module, the item unwraps it to the maker).
 */
export type NativeShape = "balance" | "unwrap";
/** `nativeNote` when a large RBTC-out `auto` quote leaves the API routes out (they fill pull orders through the solver only). */
export const NATIVE_NO_API_ROUTES = "api-routes-wrbtc-only";
export type QuoteSide = "sell" | "buy";

export interface QuoteRequest {
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  /** Exact input, wei of `tokenIn` (the app's pay amount, for a SELL and a BUY alike). */
  amountIn: bigint;
  side: QuoteSide;
  marketId?: string;
  /** Optional: when given, only an order by this maker matches the quote. */
  maker?: Address;
  /** How the app will sign the order (its deployment config): direct = delta-verify to our solver; `auto` = whichever quotes better. */
  delivery: RequestDelivery;
  /**
   * How the maker funds it: `permit` = a gasless ERC-2612 permit the fill must execute
   * (+ PERMIT_IN_FILL_GAS on the route, and never the inventory EOA, which cannot carry
   * one); absent / `approval` = standing allowances.
   */
  funding?: "permit" | "approval";
  /**
   * The maker receives raw RBTC, inside the fill. `tokenOut` is WRBTC (what every path pays
   * out) and the delivery picks the order shape the quote prices:
   *   • `direct` — the `NativeBalance` view as the output token, DIRECT to the solver, which
   *     unwraps and sends the coin (task 30): the pool routes, + NATIVE_DIRECT_GAS until learned;
   *   • `pull` — the NativeUnwrapModule shape (the WRBTC leg to the module + one MAKE item
   *     that unwraps it to the maker, task 28): spot's WRBTC reserve only (`fillUpTo` from the
   *     wallet), + SPOT_NATIVE_GAS until learned;
   *   • `auto` — both, the better net wins; the result names the shape (`nativeShape`).
   * The API routes (Sushi, Nordstern, SwaptoX) fill pull orders through the solver, which
   * cannot run the unwrap item on the live Settlement: they never price an RBTC receipt, and
   * a large `auto` quote says so (`nativeNote`).
   */
  nativeOut?: boolean;
}

/** One priced way to fill: before the gas margin and tolerance. */
export interface PricedCandidate {
  strategy: "route" | "inventory" | "redeem";
  /** The delivery this candidate was priced for (set by the quoter; route = the request's, inventory = pull). */
  delivery?: Delivery;
  /** What the fill would deliver before gas (route output, or the inventory price), wei of tokenOut. */
  grossOut: bigint;
  /** A hard cap on the delivered amount independent of gas (inventory: MAX_BUY_PRICE / exit edge). */
  capOut?: bigint;
  /** One fill's cost in tokenOut (gas + min profit, grossed up / + rebalance share). */
  costOut: bigint;
  /** The gas units the cost is priced at (estimate × r). */
  gasUnits: bigint;
  /** The route's OWN gas as ranked (an API route: its corrected figure; a pool path: the quoter's) — transparency/diagnostics. */
  routeGas?: bigint;
  /** The fill estimate the cost was priced from, before × r — transparency/diagnostics. */
  gasEstimate?: bigint;
  /** Of `gasUnits`, the part a permit-funded fill spends on the maker's ERC-2612 permit (0 otherwise). */
  permitGasUnits?: bigint;
  /** Where the price comes from: `oku` (n hops), `sushi`, `nordstern`, `swaptox`, `inventory`. */
  source: string;
  /** An RBTC-out candidate's order shape: `balance` = the NativeBalance view (direct), `unwrap` = the NativeUnwrapModule item (pull). */
  native?: NativeShape;
  hops?: number;
  /** A pool route's hops: tokens in swap order, each hop's fee tier and venue (`oku` / `sushi-v3`). */
  path?: { tokens: Address[]; fees: number[]; venues: string[] };
  /**
   * The redeem candidate only (./redeem.ts): how much the subsidy budget may add on top of
   * `grossOut − costOut`, tokenOut units — what lets it match the best other route.
   */
  subsidyRoomOut?: bigint;
}

/**
 * The REDEEM candidate's quote (task 32 B.3): no worse for the maker than the best other
 * route at the same block. Its own net (`own`: the redemption's value less gas, exec fee and
 * the gas margin) is raised to the best other candidate's net (`floorOut`) when the subsidy
 * budget covers the gap — `value − cost + room` is the most the budget allows — and capped
 * by the solver's capacity. 0 = it cannot match (the others then quote alone).
 */
/** The most the redeem candidate can quote: its value plus the subsidy room, less its cost, within its capacity. */
const minOf = (a: bigint, b: bigint) => (a < b ? a : b);

export function redeemRoomOut(c: PricedCandidate): bigint {
  const room = c.grossOut + (c.subsidyRoomOut ?? 0n) - c.costOut;
  return c.capOut !== undefined && c.capOut < room ? c.capOut : room;
}

export function redeemQuoteOut(c: PricedCandidate, floorOut: bigint, p: { gasMarginBps: bigint; toleranceBps: bigint }): bigint {
  const own = netQuote({ grossOut: c.grossOut, costOut: c.costOut, gasMarginBps: p.gasMarginBps, toleranceBps: p.toleranceBps }).amountOut;
  const room = c.grossOut + (c.subsidyRoomOut ?? 0n) - c.costOut;
  let out = own > floorOut ? own : floorOut;
  if (out > room) out = room;
  if (c.capOut !== undefined && out > c.capOut) out = c.capOut;
  return out >= floorOut && out > 0n ? out : 0n;
}

export interface QuoteResult {
  quoteId: string;
  chainId: number;
  side: QuoteSide;
  marketId?: string;
  delivery: Delivery;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  /** Net: what the order should ask for. */
  amountOut: bigint;
  grossOut: bigint;
  gasUnits: bigint;
  gasPriceWei: bigint;
  /** The fill's cost in tokenOut, before the margin. */
  gasCostOut: bigint;
  /** What the quote charges for it: ⌈gasCostOut × (1 + margin)⌉. */
  gasChargeOut: bigint;
  /** Of `gasChargeOut`, the in-fill ERC-2612 permit's share (`funding: "permit"`; else 0) — display only. */
  permitChargeOut: bigint;
  gasMarginBps: bigint;
  toleranceBps: bigint;
  toleranceOut: bigint;
  issuedAt: number;
  /** Unix seconds. */
  validUntil: number;
  strategy: "route" | "inventory" | "redeem";
  /** Priced for a native order (echo of the request); `nativeShape` says which order shape to sign. */
  nativeOut?: boolean;
  /** The RBTC-out shape priced: `balance` (NativeBalance view, sign DIRECT) or `unwrap` (NativeUnwrapModule item, sign PULL). */
  nativeShape?: NativeShape;
  /** Set to {@link NATIVE_NO_API_ROUTES} when the API routes were left out because they cannot deliver RBTC in the fill. */
  nativeNote?: string;
  route: { source: string; hops?: number; path?: { tokens: Address[]; fees: number[]; venues: string[] }; gas?: bigint; estimate?: bigint };
}

/**
 * The quote arithmetic. `capOut` (inventory) bounds the result independently of gas.
 * Returns `amountOut` 0 when the costs eat the whole output (unquotable).
 */
/** How long a quote may reuse the last good gas-price read when the RPC fails, ms. */
export const GAS_PRICE_STALE_MS = 10 * 60_000;
/** A gas-price read younger than this is reused without asking the RPC again, ms. */
export const GAS_PRICE_FRESH_MS = 20_000;
/** Quotes slower than this are logged with a breakdown, ms. */
export const SLOW_QUOTE_MS = 2_000;

export function netQuote(a: { grossOut: bigint; costOut: bigint; gasMarginBps: bigint; toleranceBps: bigint; capOut?: bigint }): {
  amountOut: bigint;
  chargeOut: bigint;
  toleranceOut: bigint;
} {
  const chargeOut = (a.costOut * (10_000n + a.gasMarginBps) + 9_999n) / 10_000n;
  const toleranceOut = (a.grossOut * a.toleranceBps + 9_999n) / 10_000n;
  let amountOut = a.grossOut - chargeOut - toleranceOut;
  if (a.capOut !== undefined && amountOut > a.capOut) amountOut = a.capOut;
  return { amountOut: amountOut > 0n ? amountOut : 0n, chargeOut, toleranceOut };
}

// ──────────────────── request parsing ────────────────────

const KEYS = new Set(["chainId", "marketId", "tokenIn", "tokenOut", "side", "amountIn", "maker", "delivery", "funding", "nativeOut"]);
const MAX_AMOUNT = 2n ** 128n;
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Market id → (base, quote): the app's market ids on the configured pools (`tokenA` is the base). */
export function quoteMarkets(cfg: Pick<Config, "route">): Map<string, { base: Address; quote: Address }> {
  const out = new Map<string, { base: Address; quote: Address }>();
  const pools: readonly RoutePool[] = cfg.route?.pools?.some((p) => p.market) ? cfg.route.pools : ROOTSTOCK_POOLS;
  for (const p of pools) if (p.market) out.set(p.market, { base: getAddress(p.tokenA), quote: getAddress(p.tokenB) });
  for (const m of ROOTSTOCK_SYNTHETIC_MARKETS) if (!out.has(m.market)) out.set(m.market, { base: getAddress(m.base), quote: getAddress(m.quote) });
  return out;
}

/**
 * Strict request validation: a JSON object with only the known keys; `chainId` this
 * filler's; `side` and `delivery` from their enums; `amountIn` a positive decimal
 * string below 2^128; tokens either given or derived from a known `marketId` (`sell`
 * pays the base) — and consistent when both are.
 */
export function parseQuoteRequest(raw: unknown, cfg: Pick<Config, "chainId" | "route">): Verdict<{ req: QuoteRequest }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "body must be a JSON object" };
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).find((k) => !KEYS.has(k));
  if (extra) return { ok: false, reason: `unknown field ${JSON.stringify(extra.slice(0, 40))}` };
  if (o.chainId !== cfg.chainId) return { ok: false, reason: `chainId must be ${cfg.chainId}` };
  if (o.side !== "sell" && o.side !== "buy") return { ok: false, reason: 'side must be "sell" or "buy"' };
  if (o.delivery !== "direct" && o.delivery !== "pull" && o.delivery !== "auto") return { ok: false, reason: 'delivery must be "direct", "pull" or "auto"' };
  if (typeof o.amountIn !== "string" || !/^\d{1,40}$/.test(o.amountIn)) return { ok: false, reason: "amountIn must be a decimal string (wei)" };
  const amountIn = BigInt(o.amountIn);
  if (amountIn === 0n || amountIn >= MAX_AMOUNT) return { ok: false, reason: "amountIn out of range" };
  const addr = (v: unknown): Address | undefined => (typeof v === "string" && isAddress(v, { strict: false }) ? getAddress(v) : undefined);
  let maker: Address | undefined;
  if (o.maker !== undefined) {
    maker = addr(o.maker);
    if (!maker) return { ok: false, reason: "maker must be an address" };
  }
  let tokenIn: Address | undefined;
  let tokenOut: Address | undefined;
  if (o.tokenIn !== undefined || o.tokenOut !== undefined) {
    tokenIn = addr(o.tokenIn);
    tokenOut = addr(o.tokenOut);
    if (!tokenIn || !tokenOut) return { ok: false, reason: "tokenIn and tokenOut must both be addresses" };
  }
  let marketId: string | undefined;
  if (o.marketId !== undefined) {
    if (typeof o.marketId !== "string" || o.marketId.length > 64) return { ok: false, reason: "marketId must be a string" };
    const m = quoteMarkets(cfg).get(o.marketId);
    if (!m) return { ok: false, reason: "unknown marketId" };
    marketId = o.marketId;
    const [mi, mo] = o.side === "sell" ? [m.base, m.quote] : [m.quote, m.base];
    if (tokenIn && tokenOut && (!eq(tokenIn, mi) || !eq(tokenOut, mo))) return { ok: false, reason: "tokens do not match marketId/side" };
    tokenIn = mi;
    tokenOut = mo;
  }
  if (!tokenIn || !tokenOut) return { ok: false, reason: "give tokenIn/tokenOut or a marketId" };
  if (eq(tokenIn, tokenOut)) return { ok: false, reason: "tokenIn equals tokenOut" };
  if (o.funding !== undefined && o.funding !== "permit" && o.funding !== "approval") return { ok: false, reason: 'funding must be "permit" or "approval"' };
  if (o.nativeOut !== undefined && typeof o.nativeOut !== "boolean") return { ok: false, reason: "nativeOut must be a boolean" };
  return {
    ok: true,
    req: {
      chainId: cfg.chainId,
      tokenIn,
      tokenOut,
      amountIn,
      side: o.side,
      // Native delivery: `direct` = the NativeBalance shape, `pull` = the unwrap item, `auto` = both.
      delivery: o.delivery,
      ...(marketId ? { marketId } : {}),
      ...(maker ? { maker } : {}),
      ...(o.funding === "permit" ? { funding: "permit" as const } : {}),
      ...(o.nativeOut === true ? { nativeOut: true } : {}),
    },
  };
}

// ──────────────────── the registry of issued quotes ────────────────────

/** One issued quote as the registry keeps (and persists) it. */
export interface IssuedQuote {
  id: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: string;
  amountOut: string;
  maker?: string;
  delivery: Delivery;
  issuedAt: number;
  validUntil: number;
  /**
   * Quoted for a native order (task 30): `tokenOut` is then the `NativeBalance` view the
   * order signs (not the WRBTC the request named), so only such an order matches.
   */
  nativeOut?: boolean;
  /** The order this quote was matched to (one quote → one order). */
  order?: string;
  /** That order's expiry (unix s): a bound quote is kept until then. */
  orderExpiry?: number;
}

export type QuoteBookState = IssuedQuote[];

/** Issued quotes kept, at most (unbound and oldest are evicted first). */
export const MAX_QUOTES = 300;

/**
 * Whether `order` was signed from quote `q`: same tokens, same maker (when the quote
 * named one), the quoted delivery mode, first seen within the quote's validity + grace,
 * no larger than quoted (the input never exceeds `amountIn`), and its START price no
 * better for the maker than the quote's rate (1 bp slack for the app's float rounding).
 * The Dutch decay below the start only makes the order cheaper for the filler.
 */
export function quoteMatches(q: IssuedQuote, order: Order, nowS: number, graceS: number): boolean {
  if (order.legsIn.length !== 1 || order.legsOut.length !== 1) return false;
  const legIn = order.legsIn[0]!;
  const legOut = order.legsOut[0]!;
  if (!eq(legIn.token, q.tokenIn) || !eq(legOut.token, q.tokenOut)) return false;
  if (q.maker && !eq(order.maker, q.maker)) return false;
  if ((q.delivery === "direct") !== isDeltaVerify(order)) return false;
  // No quote prices an item (an item fill's gas is its own); a native quote binds by its
  // `tokenOut` (the NativeBalance view), which a WRBTC order never carries.
  if (order.items.length > 0) return false;
  if (nowS > q.validUntil + graceS) return false;
  const qIn = BigInt(q.amountIn);
  const qOut = BigInt(q.amountOut);
  const inMax = legIn.end > legIn.start ? legIn.end : legIn.start;
  if (inMax === 0n || inMax > qIn || legIn.start === 0n) return false;
  return legOut.start * qIn * 10_000n <= qOut * legIn.start * 10_001n;
}

export class QuoteBook {
  private readonly quotes: IssuedQuote[];
  private readonly byOrder = new Map<string, IssuedQuote>();

  constructor(
    state: QuoteBookState = [],
    private readonly persist: () => void = () => {},
  ) {
    this.quotes = (Array.isArray(state) ? state : []).filter((q) => q && typeof q.id === "string" && typeof q.amountIn === "string").slice(-MAX_QUOTES);
    for (const q of this.quotes) if (q.order) this.byOrder.set(q.order, q);
  }

  get size(): number {
    return this.quotes.length;
  }

  issue(q: IssuedQuote, nowMs: number, graceS: number): void {
    this.prune(nowMs, graceS);
    this.quotes.push(q);
    this.evict();
    this.persist();
  }

  /**
   * The quote `order` was signed from, if any: its existing binding, else the first
   * unbound live quote it matches, NEWEST first — which is then bound to it (a quote prices ONE order).
   */
  match(orderHash: Hex, order: Order, nowMs: number, graceS: number): IssuedQuote | undefined {
    const h = orderHash.toLowerCase();
    const bound = this.byOrder.get(h);
    if (bound) return bound;
    const nowS = Math.floor(nowMs / 1000);
    // Newest first: the app re-quotes every ~15 s and right before signing.
    let q: IssuedQuote | undefined;
    for (let i = this.quotes.length - 1; i >= 0 && !q; i--) {
      const x = this.quotes[i]!;
      if (!x.order && quoteMatches(x, order, nowS, graceS)) q = x;
    }
    if (!q) return undefined;
    q.order = h;
    q.orderExpiry = Number(order.expiry);
    this.byOrder.set(h, q);
    this.persist();
    return q;
  }

  /** Drop unbound quotes past validUntil + grace and bound ones whose order has expired. */
  prune(nowMs: number, graceS: number): void {
    const nowS = Math.floor(nowMs / 1000);
    const keep = this.quotes.filter((q) => (q.order ? (q.orderExpiry ?? 0) >= nowS : q.validUntil + graceS >= nowS));
    if (keep.length === this.quotes.length) return;
    for (const q of this.quotes) if (q.order && !keep.includes(q)) this.byOrder.delete(q.order);
    this.quotes.splice(0, this.quotes.length, ...keep);
    this.persist();
  }

  private evict(): void {
    while (this.quotes.length > MAX_QUOTES) {
      const i = this.quotes.findIndex((q) => !q.order);
      const [gone] = this.quotes.splice(i >= 0 ? i : 0, 1);
      if (gone?.order) this.byOrder.delete(gone.order);
    }
  }

  toJSON(): QuoteBookState {
    return this.quotes.map((q) => ({ ...q }));
  }
}

// ──────────────────── the quoter ────────────────────

function randomId(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return `q_${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Prices a {@link QuoteRequest} with the engine's own strategies and records the
 * issued quote in the {@link QuoteBook}. Stateless otherwise (a short result cache).
 */
export class Quoter {
  private readonly cache = new Map<string, { at: number; priced: PricedCandidate[]; gasPrice: bigint; nativeNote?: string }>();
  private lastGasPrice: { at: number; wei: bigint } | undefined;

  constructor(
    private readonly cfg: Config,
    private readonly chain: { pub: { getGasPrice(): Promise<bigint> } },
    private readonly guard: Pick<Guard, "checkGasPrice">,
    readonly book: QuoteBook,
    private readonly strategies: { route?: RouteFiller; inventory?: Filler; redeem?: RedeemFiller },
    private readonly now: () => number = Date.now,
    private readonly log: (m: string) => void = () => {},
  ) {}

  private policy(): QuotePolicy {
    return this.cfg.quote;
  }

  /** Price every applicable strategy for `req` (cached for QUOTE_CACHE_MS per identical request). */
  private async price(req: QuoteRequest): Promise<{ priced: PricedCandidate[]; gasPrice: bigint; reasons: string[]; nativeNote?: string }> {
    const key = `${req.tokenIn}:${req.tokenOut}:${req.amountIn}:${req.delivery}:${req.funding ?? "approval"}:${req.nativeOut ? "native" : "wrapped"}`.toLowerCase();
    const at = this.now();
    const hit = this.cache.get(key);
    if (hit && at - hit.at < this.policy().cacheMs) return { priced: hit.priced, gasPrice: hit.gasPrice, reasons: [], ...(hit.nativeNote ? { nativeNote: hit.nativeNote } : {}) };
    // An RPC hiccup on the gas price must not sink the quote: reuse the last good read
    // for up to {@link GAS_PRICE_STALE_MS} (Rootstock's minimum gas price moves rarely
    // and slowly; the FILL re-reads it live before sending anything).
    // A read under GAS_PRICE_FRESH_MS old is reused outright: it saves the quote one or
    // two sequential RPC round trips (the minimum gas price changes rarely; the FILL
    // re-reads it live).
    const t0 = Date.now();
    let gasPrice: bigint;
    if (this.lastGasPrice && at - this.lastGasPrice.at < GAS_PRICE_FRESH_MS) {
      gasPrice = this.lastGasPrice.wei;
    } else {
      try {
        gasPrice = await this.chain.pub.getGasPrice();
        this.lastGasPrice = { at, wei: gasPrice };
      } catch (e) {
        if (!this.lastGasPrice || at - this.lastGasPrice.at > GAS_PRICE_STALE_MS) throw e;
        gasPrice = this.lastGasPrice.wei;
      }
    }
    const tGas = Date.now() - t0;
    const err = this.guard.checkGasPrice(gasPrice);
    if (err) return { priced: [], gasPrice, reasons: [err] };
    const priced: PricedCandidate[] = [];
    const reasons: string[] = [];
    const { route, inventory, redeem } = this.strategies;
    // Both strategies price in PARALLEL (they were awaited one after the other).
    const t1 = Date.now();
    const [rr, ri, rp, noApi, rd] = await Promise.all([
      // RBTC out on PULL is the unwrap item, which only spot fills: no route then.
      route && !(req.nativeOut && req.delivery === "pull")
        ? route
            .quoteRoute({
              tokenIn: req.tokenIn,
              tokenOut: req.tokenOut,
              amountIn: req.amountIn,
              direct: req.delivery !== "pull",
              gasPrice,
              permit: req.funding === "permit",
              ...(req.nativeOut ? { nativeOut: true } : {}),
            })
            .then((r) =>
              r.ok
                ? { ...r, candidate: { ...r.candidate, delivery: req.delivery === "pull" ? ("pull" as const) : ("direct" as const), ...(req.nativeOut ? { native: "balance" as const } : {}) } }
                : r,
            )
            .catch((e: unknown) => ({ ok: false as const, reason: `route: ${(e as Error).message?.split("\n")[0] ?? e}` }))
        : undefined,
      // The inventory EOA fills PULL orders only (an EOA cannot run a delta-verify callback).
      // A permit-funded one only through spot, which relays the permit first (./spot.ts).
      // An RBTC-out one only through spot too: the NativeUnwrapModule item shape, which the
      // wallet's `fillUpTo` runs after paying the WRBTC leg (fork-proven, e2e/spot-fork.sh).
      inventory && req.delivery !== "direct"
        ? inventory
            .quoteInventory(req.tokenIn, req.tokenOut, req.amountIn, gasPrice, req.funding === "permit", !!req.nativeOut)
            .then((r) => (r.ok ? { ...r, candidate: { ...r.candidate, delivery: "pull" as const } } : r))
            .catch((e: unknown) => ({ ok: false as const, reason: `inventory: ${(e as Error).message?.split("\n")[0] ?? e}` }))
        : undefined,
      // An `auto` ticket worth ≥ ROUTE_AUTO_PULL_USD: the route on PULL too, where the API
      // sources (Sushi, Nordstern, SwaptoX) compete — they fill pull orders only, and on a
      // large ticket one can out-earn its extra gas (10k USD₮0 → RIF, 2026-11-25: Nordstern
      // on pull 204,317 RIF vs the direct pool route 197,324). The better net wins below.
      route && req.delivery === "auto" && !req.nativeOut
        ? route
            .autoPullWorthIt(req.tokenIn, req.amountIn)
            .then((go) =>
              go
                ? route
                    .quoteRoute({ tokenIn: req.tokenIn, tokenOut: req.tokenOut, amountIn: req.amountIn, direct: false, gasPrice, permit: req.funding === "permit" })
                    .then((r) => (r.ok ? { ...r, candidate: { ...r.candidate, delivery: "pull" as const } } : r))
                : undefined,
            )
            .catch((e: unknown) => ({ ok: false as const, reason: `route (pull): ${(e as Error).message?.split("\n")[0] ?? e}` }))
        : undefined,
      // ...but not for RBTC out: the API routes fill pull orders through the solver, which
      // cannot run the unwrap item on the live Settlement (matchSettle refuses a pre-funded
      // MAKE, PostInputs refuses items). A ticket large enough that they WOULD have been
      // asked says so, so the app can tell the maker the RBTC price is the pools' price.
      route && req.delivery === "auto" && req.nativeOut
        ? route
            .autoPullWorthIt(req.tokenIn, req.amountIn)
            .then((go) => (go ? NATIVE_NO_API_ROUTES : undefined))
            .catch(() => undefined)
        : undefined,
      // The REDEEM strategy (task 32): a USDRIF → USD₮0 ticket the solver fills as a PULL
      // order with a same-tx MoC redemption. Not for a permit-funded maker (the solver's
      // `fill` cannot run the permit) nor a DIRECT-only request (it would name another solver).
      redeem && req.delivery !== "direct" && req.funding !== "permit" && !req.nativeOut && redeem.quotes(req.tokenIn, req.tokenOut)
        ? redeem.quote(req.amountIn, gasPrice, req.tokenIn, req.tokenOut).catch((e: unknown) => ({ ok: false as const, reason: `redeem: ${(e as Error).message?.split("\n")[0] ?? e}` }))
        : undefined,
    ]);
    for (const r of [rr, ri, rp, rd]) {
      if (!r) continue;
      if (r.ok) priced.push(r.candidate);
      else reasons.push(r.reason);
    }
    const tAll = Date.now() - t0;
    if (tAll > SLOW_QUOTE_MS) this.log(`quote slow: ${tAll} ms (gas price ${tGas} ms, strategies ${Date.now() - t1} ms) ${req.delivery} ${req.tokenIn.slice(0, 8)}→${req.tokenOut.slice(0, 8)}`);
    if (this.cache.size > 200) this.cache.clear();
    if (priced.length) this.cache.set(key, { at, priced, gasPrice, ...(noApi ? { nativeNote: noApi } : {}) });
    return { priced, gasPrice, reasons, ...(noApi ? { nativeNote: noApi } : {}) };
  }

  async quote(req: QuoteRequest): Promise<Verdict<{ quote: QuoteResult }>> {
    const p = this.policy();
    if (!p.enabled) return { ok: false, reason: "quotes disabled" };
    if (req.chainId !== this.cfg.chainId) return { ok: false, reason: `chainId must be ${this.cfg.chainId}` };
    const { priced, gasPrice, reasons, nativeNote } = await this.price(req);
    let best: { c: PricedCandidate; n: ReturnType<typeof netQuote> } | undefined;
    // The best candidate that does NOT spend our own wallet (the DEX routes).
    let bestRoute: bigint | undefined;
    for (const c of priced) {
      if (c.strategy === "redeem") continue; // matched against the best of the others, below
      const n = netQuote({ grossOut: c.grossOut, costOut: c.costOut, gasMarginBps: p.gasMarginBps, toleranceBps: p.toleranceBps, capOut: c.capOut });
      if (n.amountOut === 0n) {
        reasons.push(`${c.strategy}: gas ${n.chargeOut} exceeds the output ${c.grossOut}`);
        continue;
      }
      if (!best || n.amountOut > best.n.amountOut) best = { c, n };
      if (c.strategy === "route" && (bestRoute === undefined || n.amountOut > bestRoute)) bestRoute = n.amountOut;
    }
    // REDEEM: at least what the best other route quotes, the gap paid from the subsidy
    // budget (redeemQuoteOut); it wins a tie — the maker gets the same and the fill is
    // redemption-backed. When it cannot match, the others quote alone (no redemption).
    // REDEEM_OVER_INVENTORY (2026-12-03, the grant's M1 KPI): our own inventory (spot, the
    // rail) does not count as "another route": the redemption must beat the DEX only, and
    // then gets as close to the inventory's price as its subsidy room allows. Both pay out
    // the same wallet's RIF; the maker still gets more than the DEX gives.
    const rc = priced.find((c) => c.strategy === "redeem");
    if (rc) {
      const overInventory = this.cfg.redeem?.overInventory === true && best?.c.strategy === "inventory";
      let out = redeemQuoteOut(rc, (overInventory ? bestRoute : best?.n.amountOut) ?? 0n, p);
      if (out > 0n && overInventory && best!.n.amountOut > out) out = minOf(best!.n.amountOut, redeemRoomOut(rc));
      const charge = (rc.costOut * (10_000n + p.gasMarginBps) + 9_999n) / 10_000n;
      if (out > 0n) best = { c: rc, n: { amountOut: out, chargeOut: charge, toleranceOut: 0n } };
      else reasons.push("redeem: cannot match the best other route within the subsidy budget / solver capacity");
    }
    if (!best) return { ok: false, reason: reasons.length ? reasons.join("; ") : "no route" };
    const issuedAt = this.now();
    const validUntil = Math.floor(issuedAt / 1000) + p.ttlSeconds;
    const delivery: Delivery = best.c.delivery ?? (req.delivery === "direct" ? "direct" : "pull");
    const quote: QuoteResult = {
      quoteId: randomId(),
      chainId: this.cfg.chainId,
      side: req.side,
      ...(req.marketId ? { marketId: req.marketId } : {}),
      delivery,
      tokenIn: req.tokenIn,
      tokenOut: req.tokenOut,
      amountIn: req.amountIn,
      amountOut: best.n.amountOut,
      grossOut: best.c.grossOut,
      gasUnits: best.c.gasUnits,
      gasPriceWei: gasPrice,
      gasCostOut: best.c.costOut,
      gasChargeOut: best.n.chargeOut,
      permitChargeOut: best.c.permitGasUnits && best.c.gasUnits > 0n ? (best.n.chargeOut * best.c.permitGasUnits) / best.c.gasUnits : 0n,
      gasMarginBps: p.gasMarginBps,
      toleranceBps: p.toleranceBps,
      toleranceOut: best.n.toleranceOut,
      issuedAt,
      validUntil,
      strategy: best.c.strategy,
      ...(req.nativeOut ? { nativeOut: true, nativeShape: best.c.native ?? "balance" } : {}),
      ...(req.nativeOut && nativeNote ? { nativeNote } : {}),
      route: {
        source: best.c.source,
        ...(best.c.hops !== undefined ? { hops: best.c.hops } : {}),
        ...(best.c.path ? { path: best.c.path } : {}),
        // What the gas charge was built from: the route's own gas and the fill estimate.
        ...(best.c.routeGas !== undefined ? { gas: best.c.routeGas } : {}),
        ...(best.c.gasEstimate !== undefined ? { estimate: best.c.gasEstimate } : {}),
      },
    };
    this.book.issue(
      {
        id: quote.quoteId,
        tokenIn: req.tokenIn.toLowerCase(),
        // A NativeBalance quote binds the order's view leg, not the WRBTC it was routed as (an
        // unwrap-item quote is spot's, which gates every fill itself and binds no quote).
        tokenOut: (req.nativeOut && quote.nativeShape === "balance" && this.cfg.route?.nativeBalance ? this.cfg.route.nativeBalance : req.tokenOut).toLowerCase(),
        amountIn: req.amountIn.toString(),
        amountOut: quote.amountOut.toString(),
        ...(req.maker ? { maker: req.maker.toLowerCase() } : {}),
        delivery,
        ...(req.nativeOut ? { nativeOut: true } : {}),
        issuedAt,
        validUntil,
      },
      issuedAt,
      p.matchGraceSeconds,
    );
    return { ok: true, quote };
  }
}

/** A quote as JSON (bigints as decimal strings) — the `POST /quote` response body. */
export function quoteToJson(q: QuoteResult): Record<string, unknown> {
  return JSON.parse(JSON.stringify(q, (_k, v) => (typeof v === "bigint" ? v.toString() : v))) as Record<string, unknown>;
}
