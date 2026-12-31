import {
  checkAdmission,
  isOcoGroupLeg,
  OrderStatus,
  summarize,
  type AdmissionVerdict,
  type BookEntry,
  type CancelVerdict,
  type Layer2Result,
  type OrderAnnounce,
  type OrderSummary,
  type SignedSoftCancel,
  type VerifyResult,
} from "@1delta-x/orderbook/pure";
import {
  announceFromJson,
  announceToJson,
  hashOrderStruct,
  isFillOnce,
  isProportional,
  nativeBalanceMisuse,
  JsonBodyError,
  orderFromJson,
  orderToJson,
  OrderSide,
  softCancelFromJson,
  softCancelTypedData,
  type Erc2612Permit,
  type Order,
  needsPrices,
  type CapContext,
  type UsdTable,
} from "@1delta-x/sdk";
import { hashTypedData, isAddress, type Address, type Hex } from "viem";

import { checkBetaCap, PriceCache } from "./betaCap";
import { readCappedBytes } from "./body";
import { orderFromCalldata } from "./calldata";
import { decodeReceiptLogs, type ChainLog, type ChainReader, type WorkerChainEvent } from "./chain";
import type { WorkerConfig } from "./config";
import { handleRaffle } from "./raffle";
import { ROUTE_COST, SqlRateLimiter } from "./ratelimit";
import { isMethodNotFound, redactRpcUrl } from "./redact";
import { count, getMeta, migrate, orderJsonOf, setMeta, type Sql, type SqlValue } from "./store";

/** The verifier surface the book needs — `Verifier` from `@1delta-x/orderbook/pure` in production. */
export interface OrderVerifier {
  verifyLayer1(a: OrderAnnounce): Promise<{ ok: boolean; reason?: string; orderHash: Hex }>;
  verifyAnnounce(a: OrderAnnounce): Promise<VerifyResult>;
  refreshStates(entries: readonly { orderHash: Hex; announce: OrderAnnounce }[]): Promise<Map<Hex, Layer2Result>>;
  invalidate(orderHash: Hex): void;
}

/** `CancelVerifier` from `@1delta-x/orderbook/pure` in production. */
export interface SoftCancelVerifier {
  verify(signed: SignedSoftCancel): Promise<CancelVerdict>;
}

export interface CoreDeps {
  verifier: OrderVerifier;
  cancelVerifier: SoftCancelVerifier;
  chain: ChainReader;
  /** Unix seconds. */
  now: () => number;
  nowMs: () => number;
  /** ERC-1271 `isValidSignature(hash, sig)` on `signer` — the prize draw's contract-wallet path. Absent = EOA only. */
  isValidSignature?: (signer: Address, hash: Hex, signature: Hex) => Promise<boolean>;
  /** USD prices for the pre-audit cap (src/betaCap.ts; Sushi's price API in production). Absent = stables only. */
  usdPrices?: () => Promise<UsdTable>;
}

const MAX_PAGE = 500;
const DEFAULT_PAGE = 100;
/** An order the lens could not classify on its own this many sweeps in a row is dropped (the Book's default). */
const MAX_INCONCLUSIVE_STRIKES = 3;
const CANCELLED_SENTINEL = (1n << 256n) - 1n;
const HASH = /^0x[0-9a-fA-F]{64}$/;
/** After a failed `eth_getLogs` the span is held (no doubling back up) this long. */
const LOG_SPAN_COOLDOWN_SECONDS = 600;
/** What `/health` and the alarm say when the RPC serves no `eth_getLogs` at all. */
/** `POST /fills/report`: at most this many tx hashes per call. */
export const MAX_REPORTS = 20;
/** Orders per `POST /fills/orders` call. */
export const MAX_FILL_ORDERS = 50;
/** Fill orders decoded from calldata per alarm pass, and RPC attempts per order before giving up. */
export const ORDER_RECOVERY_PER_ALARM = 10;
export const ORDER_RECOVERY_TRIES = 3;
/** A "pending" fill marker is served (and kept) this long after its broadcast. */
export const PENDING_FILL_TTL_SECONDS = 600;
/** At most this many pending markers are kept (oldest dropped first). */
const MAX_PENDING_FILLS = 500;
export const LOGS_UNSUPPORTED = "RPC_URL does not serve eth_getLogs (JSON-RPC -32601): the fill index and on-chain cancels are stalled — set RPC_URL_SECRET to a provider that does (wrangler secret put RPC_URL_SECRET)";

export type GraveReason = "filled" | "cancelled" | "soft-cancelled" | "expired" | "evicted" | "displaced";

interface OrderRow {
  hash: string;
  maker: string;
  nonce: string;
  added_at: number;
  announce: string;
  state: string | null;
  strikes: number;
  filled: string | null;
}

interface StoredState {
  ok: boolean;
  status: number;
  fillableAmount: string;
  isSignatureValid: boolean;
  validatorsPass: boolean;
  /** Admitted on an unspent ERC-2612 permit (`Layer2Result.erc2612Live`); absent otherwise. */
  erc2612Live?: boolean;
}

const STATUS_NAME: Record<number, string> = {
  [OrderStatus.Invalid]: "Invalid",
  [OrderStatus.Fillable]: "Fillable",
  [OrderStatus.Filled]: "Filled",
  [OrderStatus.Cancelled]: "Cancelled",
  [OrderStatus.Expired]: "Expired",
  [OrderStatus.Inconclusive]: "Inconclusive",
};

// ──────────────────── helpers ────────────────────

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

function toStored(s: Layer2Result): StoredState {
  return {
    ok: s.ok,
    status: s.status,
    fillableAmount: s.fillableAmount.toString(),
    isSignatureValid: s.isSignatureValid,
    validatorsPass: s.validatorsPass,
    ...(s.erc2612Live ? { erc2612Live: true } : {}),
  };
}

function fromStored(s: StoredState): Layer2Result {
  return {
    ok: s.ok,
    status: s.status as OrderStatus,
    fillableAmount: BigInt(s.fillableAmount),
    isSignatureValid: s.isSignatureValid,
    validatorsPass: s.validatorsPass,
    ...(s.erc2612Live ? { erc2612Live: true } : {}),
  };
}

/**
 * The canonical stored / served form of an announce: `{order, sig, erc2612Permit?}`
 * with the SDK's fixed key order (`announceToJson`). An announce without a permit
 * stores byte-identically to before the field existed.
 */
export function canonicalAnnounce(a: { order: Order; sig: Hex; erc2612Permit?: Erc2612Permit }): string {
  return JSON.stringify(announceToJson(a));
}

function parseAnnounce(text: string): OrderAnnounce {
  return announceFromJson(JSON.parse(text));
}

/** The fill denominator when it is a fixed number; `null` for a proportional anchor. */
export function anchorOf(order: Order): bigint | null {
  if (order.fillTotal > 0n) return order.fillTotal;
  if (order.side === OrderSide.SELL) {
    const s = order.legsIn[0]?.start ?? 0n;
    return isProportional(s) ? null : s;
  }
  return order.legsOut[0]?.start ?? 0n;
}

function tokenList(tokens: readonly Address[]): string {
  return `,${tokens.map((t) => t.toLowerCase()).join(",")},`;
}

function secs(n: bigint): number {
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(n);
}

async function readCapped(request: Request, cap: number): Promise<string | null> {
  const bytes = await readCappedBytes(request.body, cap);
  if (bytes === null) return null;
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
}

// ──────────────────── the book ────────────────────

/**
 * The orderbook as one Durable Object's state machine: JSON routes over SQLite,
 * plus the {@link maintain} pass the alarm runs. Runtime-free (the DO wrapper in
 * `do.ts` supplies `sql` and the deps), so the same code serves production and tests.
 *
 * Every write is gated in cost order, as in `orderbook-server`: body size → IP
 * budget → strict parse → local admission (zero RPC) → Layer 1 + Layer 2 → maker
 * budget (only for an order the book will take) → admit.
 */
export class OrderBookCore {
  private readonly limiter: SqlRateLimiter;
  private lastError: string | null = null;

  constructor(
    private readonly sql: Sql,
    private readonly cfg: WorkerConfig,
    private readonly deps: CoreDeps,
  ) {
    migrate(sql);
    this.limiter = new SqlRateLimiter(sql, deps.nowMs);
  }

  // ──────────────────── routing ────────────────────

  /**
   * @param trusted the caller presented the `BINDING_KEY` (the entry worker checked
   *   it, constant-time, and says so in a header only it can set) — the filler.
   * @param admin the caller presented the `RAFFLE_ADMIN_TOKEN` bearer (checked the same way).
   */
  async handle(request: Request, ip: string, trusted = false, admin = false): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method.toUpperCase();
    try {
      if (path === "/health") return method === "GET" ? this.health() : json({ error: "method not allowed" }, 405, { allow: "GET" });
      if (path === "/orders") {
        if (method === "POST") return await this.postOrder(request, ip);
        if (method === "GET") return this.gate(ip, ROUTE_COST.query) ?? this.listOrders(url);
        return json({ error: "method not allowed" }, 405, { allow: "GET, POST" });
      }
      if (path === "/cancels") return method === "POST" ? await this.postCancel(request, ip) : json({ error: "method not allowed" }, 405, { allow: "POST" });
      if (path === "/fills/report") {
        if (method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
        if (!trusted) return json({ error: "forbidden: /fills/report needs the binding key" }, 403);
        return await this.reportFills(request);
      }
      if (path === "/fills/orders") {
        if (method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
        if (!trusted && !admin) return json({ error: "forbidden: /fills/orders needs the binding key or the admin token" }, 403);
        return await this.attachFillOrders(request);
      }
      if (path === "/fills") return method === "GET" ? (this.gate(ip, ROUTE_COST.query) ?? this.listFills(url)) : json({ error: "method not allowed" }, 405, { allow: "GET" });
      if (path === "/raffle" || path.startsWith("/raffle/")) {
        const answered = await handleRaffle(
          {
            sql: this.sql,
            cfg: this.cfg,
            deps: this.deps,
            gate: (ip2, cost) => this.gate(ip2, cost),
            gateKey: (key, cost) => this.gateMaker(key, cost),
            readJsonBody: (r) => this.readJsonBody(r),
            json,
          },
          path,
          method,
          request,
          ip,
          admin,
        );
        if (answered) return answered;
      }
      const m = /^\/orders\/(0x[0-9a-fA-F]{64})(\/status)?$/.exec(path);
      if (m) {
        if (method !== "GET") return json({ error: "method not allowed" }, 405, { allow: "GET" });
        return this.gate(ip, ROUTE_COST.read) ?? (m[2] ? this.status(m[1]!.toLowerCase()) : this.getOrder(m[1]!.toLowerCase()));
      }
      return json({ error: "not found" }, 404);
    } catch (err) {
      // Never echo an error: an RPC error message carries the RPC URL (API key included).
      this.lastError = this.redact(err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : "error");
      return json({ error: "internal error" }, 500);
    }
  }

  private gate(ip: string, cost: number): Response | undefined {
    const r = this.limiter.take(`ip:${ip}`, this.cfg.rate.ip, cost);
    return r.ok ? undefined : json({ error: "rate limit exceeded" }, 429, { "retry-after": String(r.retryAfter) });
  }

  private gateMaker(maker: string, cost: number): Response | undefined {
    const r = this.limiter.take(`mk:${maker.toLowerCase()}`, this.cfg.rate.maker, cost);
    return r.ok ? undefined : json({ error: "maker rate limit exceeded" }, 429, { "retry-after": String(r.retryAfter) });
  }

  /** Read a JSON write body: content type, raw size cap, UTF-8, JSON syntax. */
  private async readJsonBody(request: Request): Promise<unknown | Response> {
    const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json") return json({ error: "content-type must be application/json (this node speaks JSON only)" }, 415);
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > this.cfg.maxBodyBytes) return json({ error: `body exceeds ${this.cfg.maxBodyBytes} bytes` }, 413);
    let text: string | null;
    try {
      text = await readCapped(request, this.cfg.maxBodyBytes);
    } catch {
      return json({ error: "body is not valid UTF-8" }, 400);
    }
    if (text === null) return json({ error: `body exceeds ${this.cfg.maxBodyBytes} bytes` }, 413);
    if (text.length === 0) return json({ error: "empty body" }, 400);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return json({ error: "body is not valid JSON" }, 400);
    }
  }

  private bill(key: string, maker: string, cost: number): Response | undefined {
    if (count(this.sql, `SELECT COUNT(*) AS n FROM billed WHERE key = ?`, key) > 0) return undefined;
    const refused = this.gateMaker(maker, cost);
    if (refused) return refused;
    this.sql.exec(`INSERT OR REPLACE INTO billed (key, at) VALUES (?, ?)`, key, this.deps.now());
    return undefined;
  }

  // ──────────────────── POST /orders ────────────────────

  private async postOrder(request: Request, ip: string): Promise<Response> {
    const refused = this.gate(ip, ROUTE_COST.write);
    if (refused) return refused;
    const body = await this.readJsonBody(request);
    if (body instanceof Response) return body;
    let announce: OrderAnnounce;
    try {
      announce = announceFromJson(body);
    } catch (err) {
      return json({ error: `invalid JSON OrderAnnounce: ${err instanceof JsonBodyError ? err.message : "not parseable"}` }, 400);
    }
    if (!this.cfg.configured) return json({ error: "orderbook not configured (settlement / lens not deployed yet)" }, 503);

    let orderHash: Hex;
    try {
      orderHash = hashOrderStruct(announce.order).toLowerCase() as Hex;
    } catch {
      return json({ error: "unhashable order" }, 400);
    }
    // A re-post of a live order changes nothing (first-seen announce kept): no lens call, no maker charge.
    if (this.isLive(orderHash)) return json({ orderHash, duplicate: true }, 202);

    const canonical = canonicalAnnounce(announce);
    const pre = this.precheck(announce.order, orderHash, new TextEncoder().encode(canonical).length);
    if (!pre.ok) return json({ error: pre.reason ?? "rejected" }, pre.capacity ? 503 : 422);

    let res: VerifyResult;
    try {
      const l1 = await this.deps.verifier.verifyLayer1(announce);
      if (!l1.ok) return json({ error: l1.reason ?? "rejected", orderHash: l1.orderHash }, 422);
      res = await this.deps.verifier.verifyAnnounce(announce);
    } catch {
      return json({ error: "verification unavailable, retry later" }, 503);
    }
    if (!res.ok) return json({ error: res.reason ?? "rejected", orderHash: res.orderHash }, 422);

    // The pre-audit cap's prices (only fetched when a leg of this order, or of the maker's
    // open orders, is not a $1 stable). Read before the bill: the check itself runs in admit.
    const capCtx = await this.capContext(announce.order);
    // Refused over the cap BEFORE the bill (the maker pays only for an order the book
    // takes); admit re-checks it against the state after the awaits.
    const capped = checkBetaCap(this.cfg.betaCapUsd, announce.order, this.openOrdersOf(announce.order.maker.toLowerCase()), capCtx);
    if (!capped.ok) return json({ error: capped.reason }, 422);

    // The maker is billed only for an order the book takes, once per order (see orderbook-server).
    const billed = this.bill(`o:${orderHash}`, announce.order.maker, ROUTE_COST.write);
    if (billed) return billed;

    // Synchronous from here: the caps are re-checked against the state AFTER the
    // awaits above, where another request may have run (DO output/input gates do
    // not hold across an outbound fetch).
    const admitted = this.admit(orderHash, announce, canonical, res.state, capCtx);
    if (!admitted.ok) return json({ error: admitted.reason ?? "rejected" }, admitted.capacity ? 503 : 422);
    return json({ orderHash }, 202);
  }

  private capBase(prices: UsdTable): CapContext {
    return { chainId: this.cfg.chain.chainId, prices, ...(this.cfg.nativeBalance ? { nativeBalance: this.cfg.nativeBalance } : {}) };
  }

  private priceCache: PriceCache | undefined;

  /** The cap's pricing context for `order` (+ the maker's open orders); prices only fetched when a non-stable leg needs them. */
  private async capContext(order: Order): Promise<CapContext> {
    const base = this.capBase({});
    if (!(this.cfg.betaCapUsd > 0) || !this.deps.usdPrices) return base;
    const all = [order, ...this.openOrdersOf(order.maker.toLowerCase()).map((o) => o.order)];
    if (!all.some((o) => needsPrices(o, base))) return base;
    this.priceCache ??= new PriceCache(this.deps.usdPrices);
    return this.capBase(await this.priceCache.get(this.deps.nowMs()));
  }

  /**
   * The maker's OPEN orders for the cap: every live one not yet expired, with its filled
   * counter, plus the SOFT-cancelled ones (off the book, still fillable on-chain until
   * expiry: their tombstone runs that long), with the filled amount their grave recorded.
   * An order filled or expired since is not open (its grave says `filled`, its tombstone lapsed).
   */
  private openOrdersOf(maker: string): Array<{ order: Order; filled: bigint | null }> {
    const now = this.deps.now();
    const out: Array<{ order: Order; filled: bigint | null }> = [];
    for (const r of this.sql.exec<{ announce: string; filled: string | null }>(`SELECT announce, filled FROM orders WHERE maker = ? AND expiry > ?`, maker, now).toArray()) {
      out.push({ order: parseAnnounce(r.announce).order, filled: r.filled === null ? null : BigInt(r.filled) });
    }
    const soft = this.sql
      .exec<{ announce: string; summary: string }>(
        `SELECT g.announce AS announce, g.summary AS summary FROM soft_cancels s JOIN graves g ON g.hash = s.hash
         WHERE s.maker = ? AND s.pending = 0 AND s.until > ? AND g.reason = 'soft-cancelled'`,
        maker,
        now,
      )
      .toArray();
    for (const r of soft) {
      const order = parseAnnounce(r.announce).order;
      if (Number(order.expiry) <= now) continue;
      const f = (JSON.parse(r.summary) as { filledAmount?: string | null }).filledAmount;
      out.push({ order, filled: typeof f === "string" && /^[0-9]+$/.test(f) ? BigInt(f) : null });
    }
    return out;
  }

  private isLive(hash: string): boolean {
    return count(this.sql, `SELECT COUNT(*) AS n FROM orders WHERE hash = ?`, hash) > 0;
  }

  private size(): number {
    return count(this.sql, `SELECT COUNT(*) AS n FROM orders`);
  }

  private makerCount(maker: string): number {
    return count(this.sql, `SELECT COUNT(*) AS n FROM orders WHERE maker = ?`, maker.toLowerCase());
  }

  private isSoftCancelled(hash: string, maker: string): boolean {
    return (
      count(this.sql, `SELECT COUNT(*) AS n FROM soft_cancels WHERE hash = ? AND maker = ? AND until > ?`, hash, maker.toLowerCase(), this.deps.now()) > 0
    );
  }

  /** Soft-cancel tombstones, then the admission policy (with displacement) — the Book's `precheck`. */
  private precheck(order: Order, hash: string, encodedBytes: number): AdmissionVerdict {
    if (this.isSoftCancelled(hash, order.maker)) return { ok: false, reason: "order was soft-cancelled by its maker" };
    // The NativeBalance view is only ever a DELTA-VERIFIED output (task 30): as an input or
    // a pull output it can never settle (it has no transferFrom) — refuse before the lens call.
    const native = nativeBalanceMisuse(order, this.cfg.nativeBalance);
    if (native) return { ok: false, reason: native };
    return checkAdmission(
      order,
      {
        size: this.size(),
        makerCount: (m) => this.makerCount(m),
        now: this.deps.now(),
        known: this.isLive(hash),
        encodedBytes,
        canDisplace: (m) => this.displacementVictim(m) !== undefined,
      },
      this.cfg.admission,
    );
  }

  /**
   * A full book first drops an order it already knows is unfillable, else takes a
   * slot from the LARGEST maker while it holds more than one order beyond the
   * newcomer — its furthest-dated order. Same rule as the library `Book`.
   */
  private displacementVictim(maker: string): string | undefined {
    const policy = this.cfg.admission;
    if (policy.maxOrders <= 0 || this.size() < policy.maxOrders) return undefined;
    const dead = this.sql
      .exec<{ hash: string }>(`SELECT hash FROM orders WHERE state IS NOT NULL AND ok = 0 AND status != ? LIMIT 1`, OrderStatus.Inconclusive)
      .toArray()[0];
    if (dead) return dead.hash;
    const top = this.sql.exec<{ maker: string; n: number }>(`SELECT maker, COUNT(*) AS n FROM orders GROUP BY maker ORDER BY n DESC LIMIT 1`).toArray()[0];
    if (!top || top.n <= this.makerCount(maker) + 1) return undefined;
    return this.sql.exec<{ hash: string }>(`SELECT hash FROM orders WHERE maker = ? ORDER BY expiry DESC, hash ASC LIMIT 1`, top.maker).toArray()[0]?.hash;
  }

  private admit(hash: string, announce: OrderAnnounce, canonical: string, state?: Layer2Result, capCtx?: CapContext): AdmissionVerdict {
    if (this.isLive(hash)) return { ok: true };
    const order = announce.order;
    const maker = order.maker.toLowerCase();
    if (this.isSoftCancelled(hash, maker)) {
      // Seen now: honour the cancel for the order's whole life.
      this.sql.exec(`UPDATE soft_cancels SET until = MAX(until, ?) WHERE hash = ? AND maker = ?`, secs(order.expiry), hash, maker);
      return { ok: false, reason: "order was soft-cancelled by its maker" };
    }
    // PRE-AUDIT CAPS (src/betaCap.ts): per order and per wallet's open orders, the app's rule.
    const cap = checkBetaCap(this.cfg.betaCapUsd, order, this.openOrdersOf(maker), capCtx ?? this.capBase({}));
    if (!cap.ok) return { ok: false, reason: cap.reason };
    const policy = this.cfg.admission;
    if (policy.maxOrdersPerMaker > 0 && this.makerCount(maker) >= policy.maxOrdersPerMaker) {
      return { ok: false, reason: `maker is at its order limit (${policy.maxOrdersPerMaker})`, capacity: true };
    }
    if (policy.maxOrders > 0 && this.size() >= policy.maxOrders) {
      const victim = this.displacementVictim(maker);
      if (!victim) return { ok: false, reason: "book is at capacity", capacity: true };
      this.evict(victim, "displaced");
    }
    const now = this.deps.now();
    this.sql.exec(
      `INSERT INTO orders (hash, maker, nonce, side, expiry, added_at, tokens_in, tokens_out, announce, state, ok, status, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      hash,
      maker,
      order.nonce.toString(),
      order.side,
      secs(order.expiry),
      now,
      tokenList(order.legsIn.map((l) => l.token)),
      tokenList(order.legsOut.map((l) => l.token)),
      canonical,
      state ? JSON.stringify(toStored(state)) : null,
      state?.ok ? 1 : 0,
      state ? state.status : -1,
      now,
    );
    return { ok: true };
  }

  // ──────────────────── POST /cancels ────────────────────

  private async postCancel(request: Request, ip: string): Promise<Response> {
    const refused = this.gate(ip, ROUTE_COST.cancel);
    if (refused) return refused;
    const body = await this.readJsonBody(request);
    if (body instanceof Response) return body;
    let signed: SignedSoftCancel;
    try {
      signed = softCancelFromJson(body);
    } catch (err) {
      return json({ error: `invalid JSON SoftCancel: ${err instanceof JsonBodyError ? err.message : "not parseable"}` }, 400);
    }
    if (!this.cfg.configured) return json({ error: "orderbook not configured (settlement / lens not deployed yet)" }, 503);
    let verdict: CancelVerdict;
    try {
      verdict = await this.deps.cancelVerifier.verify(signed);
    } catch {
      return json({ error: "verification unavailable, retry later" }, 503);
    }
    if (!verdict.ok) return json({ error: verdict.reason ?? "rejected" }, 403);

    // Billed to the PROVEN maker, once per cancel CONTENT (a re-signed copy is the same cancel).
    const d = this.cfg.chain;
    const key = hashTypedData(softCancelTypedData(signed.cancel, { chainId: d.chainId, settlement: d.settlement, permit3: d.permit3 }) as never);
    const billed = this.bill(`c:${key}`, signed.cancel.maker, ROUTE_COST.cancel);
    if (billed) return billed;

    const evicted = this.applyVerifiedCancel(signed, verdict);
    return json({ evicted, requested: signed.cancel.orderHashes.length }, 202);
  }

  /**
   * A verified signature proves WHO signed, never what they may retract: only the
   * named orders whose maker is that signer are evicted; every named hash leaves
   * a maker-bound tombstone (until the order's deadline, or — for a hash not seen
   * yet — until the cancel's expiry capped at `maxTtlSeconds`). The Book's rule.
   */
  private applyVerifiedCancel(signed: SignedSoftCancel, verdict: CancelVerdict): Hex[] {
    const maker = signed.cancel.maker.toLowerCase();
    if (!verdict.ok || verdict.maker?.toLowerCase() !== maker) return [];
    const evicted: Hex[] = [];
    const now = this.deps.now();
    for (const raw of signed.cancel.orderHashes) {
      const h = raw.toLowerCase();
      const row = this.sql.exec<{ maker: string; announce: string }>(`SELECT maker, announce FROM orders WHERE hash = ?`, h).toArray()[0];
      if (row) {
        if (row.maker !== maker) continue; // not theirs to retract
        this.softTombstone(h, maker, secs(parseAnnounce(row.announce).order.expiry), false);
        this.evict(h, "soft-cancelled");
        evicted.push(h as Hex);
      } else {
        const ttl = this.cfg.admission.maxTtlSeconds;
        const cap = BigInt(now + ttl);
        const until = ttl > 0 && signed.cancel.expiry > cap ? cap : signed.cancel.expiry;
        this.softTombstone(h, maker, secs(until), true);
      }
    }
    return evicted;
  }

  private softTombstone(hash: string, maker: string, until: number, pending: boolean): void {
    const prior = this.sql.exec<{ until: number; pending: number }>(`SELECT until, pending FROM soft_cancels WHERE hash = ? AND maker = ?`, hash, maker).toArray()[0];
    if (prior) {
      this.sql.exec(
        `UPDATE soft_cancels SET until = MAX(until, ?), pending = ? WHERE hash = ? AND maker = ?`,
        until,
        pending && prior.pending === 1 ? 1 : 0,
        hash,
        maker,
      );
      return;
    }
    if (pending && count(this.sql, `SELECT COUNT(*) AS n FROM soft_cancels WHERE maker = ? AND pending = 1`, maker) >= this.cfg.maxPendingSoftCancelsPerMaker) return;
    this.sql.exec(`INSERT INTO soft_cancels (hash, maker, until, pending) VALUES (?, ?, ?, ?)`, hash, maker, until, pending ? 1 : 0);
    const over = count(this.sql, `SELECT COUNT(*) AS n FROM soft_cancels`) - this.cfg.maxSoftCancels;
    if (over > 0) {
      // Pending (free to mint) go first, oldest first; real ones only after.
      this.sql.exec(`DELETE FROM soft_cancels WHERE rowid IN (SELECT rowid FROM soft_cancels ORDER BY pending DESC, rowid ASC LIMIT ?)`, over);
    }
  }

  // ──────────────────── eviction / tombstones ────────────────────

  private entryOf(row: OrderRow): BookEntry {
    return {
      orderHash: row.hash as Hex,
      announce: parseAnnounce(row.announce),
      addedAt: row.added_at,
      ...(row.state ? { state: fromStored(JSON.parse(row.state) as StoredState) } : {}),
    };
  }

  private summaryOf(row: OrderRow): OrderSummary {
    return summarize(this.entryOf(row), row.filled === null ? undefined : BigInt(row.filled));
  }

  /** Move a live order to the graves, keeping its last summary readable at `/orders/:hash/status`. */
  private evict(hash: string, reason: GraveReason, opts?: { status?: OrderSummary["status"]; txHash?: Hex }): void {
    const row = this.sql.exec<OrderRow>(`SELECT * FROM orders WHERE hash = ?`, hash).toArray()[0];
    if (!row) return;
    const summary = this.summaryOf(row);
    if (opts?.status) summary.status = opts.status;
    summary.fillable = false;
    this.sql.exec(
      `INSERT OR REPLACE INTO graves (hash, maker, reason, removed_at, summary, announce, tx_hash) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      hash,
      row.maker,
      reason,
      this.deps.now(),
      JSON.stringify(summary),
      row.announce,
      opts?.txHash ?? null,
    );
    this.sql.exec(`DELETE FROM orders WHERE hash = ?`, hash);
    this.sql.exec(`DELETE FROM pending_fills WHERE order_hash = ?`, hash);
    this.deps.verifier.invalidate(hash as Hex);
  }

  // ──────────────────── reads ────────────────────

  private listOrders(url: URL): Response {
    const allowed = new Set(["maker", "token", "tokenIn", "tokenOut", "side", "fillableOnly", "includeExpired", "expiresAfter", "limit", "cursor", "format"]);
    for (const k of url.searchParams.keys()) {
      if (!allowed.has(k)) return json({ error: `unsupported filter "${k}" on this node` }, 400);
    }
    const q = url.searchParams;
    const where: string[] = [];
    const args: SqlValue[] = [];
    for (const [key, column, either] of [
      ["maker", "maker", false],
      ["token", "", true],
      ["tokenIn", "tokens_in", false],
      ["tokenOut", "tokens_out", false],
    ] as const) {
      const v = q.get(key);
      if (v === null) continue;
      if (!isAddress(v, { strict: false })) return json({ error: `${key} is not an address` }, 400);
      const a = v.toLowerCase();
      if (key === "maker") {
        where.push(`maker = ?`);
        args.push(a);
      } else if (either) {
        where.push(`(tokens_in LIKE ? OR tokens_out LIKE ?)`);
        args.push(`%,${a},%`, `%,${a},%`);
      } else {
        where.push(`${column} LIKE ?`);
        args.push(`%,${a},%`);
      }
    }
    const side = q.get("side");
    if (side !== null) {
      const s = side.toUpperCase();
      if (s === "SELL" || s === "0") where.push(`side = 0`);
      else if (s === "BUY" || s === "1") where.push(`side = 1`);
      else return json({ error: "side must be SELL or BUY" }, 400);
    }
    if (q.get("fillableOnly") !== null && q.get("fillableOnly") !== "false") where.push(`ok = 1`);
    const expiresAfter = q.get("expiresAfter");
    if (expiresAfter !== null) {
      if (!/^\d+$/.test(expiresAfter)) return json({ error: "expiresAfter is not a unix timestamp" }, 400);
      where.push(`expiry >= ?`);
      args.push(Number(expiresAfter));
    } else if (q.get("includeExpired") !== "true") {
      where.push(`expiry > ?`);
      args.push(this.deps.now());
    }
    const limitRaw = q.get("limit");
    const limit = limitRaw === null ? DEFAULT_PAGE : Number(limitRaw);
    if (!Number.isInteger(limit) || limit <= 0) return json({ error: "limit must be a positive integer" }, 400);
    const pageSize = Math.min(limit, MAX_PAGE);

    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = count(this.sql, `SELECT COUNT(*) AS n FROM orders ${filter}`, ...args);
    // Keyset paging, newest first, ties by hash: `<addedAt>~<hash>` (the server's cursor shape).
    const pageWhere = [...where];
    const pageArgs = [...args];
    const cursor = q.get("cursor");
    if (cursor) {
      const m = /^(\d+)~(0x[0-9a-fA-F]{64})$/.exec(cursor);
      if (!m) return json({ error: "cursor is malformed" }, 400);
      pageWhere.push(`(added_at < ? OR (added_at = ? AND hash > ?))`);
      pageArgs.push(Number(m[1]), Number(m[1]), m[2]!.toLowerCase());
    }
    const rows = this.sql
      .exec<OrderRow>(
        `SELECT * FROM orders ${pageWhere.length ? `WHERE ${pageWhere.join(" AND ")}` : ""} ORDER BY added_at DESC, hash ASC LIMIT ?`,
        ...pageArgs,
        pageSize + 1,
      )
      .toArray();
    const more = rows.length > pageSize;
    const page = rows.slice(0, pageSize);
    const last = page[page.length - 1];
    const nextCursor = more && last ? `${last.added_at}~${last.hash}` : undefined;
    return json(
      {
        orders: page.map((r) => this.served(r)),
        total,
        ...(nextCursor ? { nextCursor } : {}),
      },
      200,
      { "x-total-count": String(total), ...(nextCursor ? { "x-next-cursor": nextCursor } : {}) },
    );
  }

  /** One live order as served: the full signed announce (JSON) plus what the node knows about it. */
  private served(r: OrderRow): Record<string, unknown> {
    const a = JSON.parse(r.announce) as { order: unknown; sig: string; erc2612Permit?: unknown };
    const s = r.state ? (JSON.parse(r.state) as StoredState) : null;
    return {
      orderHash: r.hash,
      order: a.order,
      sig: a.sig,
      // The maker's gasless funding permit, verbatim as admitted: a filler relays it
      // (`token.permit(...)`) before its first fill. Absent for ordinary orders.
      ...(a.erc2612Permit !== undefined ? { erc2612Permit: a.erc2612Permit } : {}),
      addedAt: r.added_at,
      filledAmount: this.summaryOf(r).filledAmount,
      pendingFill: this.pendingFillOf(r.hash),
      state: s
        ? {
            status: STATUS_NAME[s.status] ?? "Unknown",
            ok: s.ok,
            fillableAmount: s.fillableAmount,
            isSignatureValid: s.isSignatureValid,
            validatorsPass: s.validatorsPass,
            ...(s.erc2612Live ? { erc2612Live: true } : {}),
          }
        : null,
    };
  }

  private getOrder(hash: string): Response {
    const row = this.sql.exec<OrderRow>(`SELECT * FROM orders WHERE hash = ?`, hash).toArray()[0];
    return row ? json(this.served(row)) : json({ error: "not found" }, 404);
  }

  private status(hash: string): Response {
    const row = this.sql.exec<OrderRow>(`SELECT * FROM orders WHERE hash = ?`, hash).toArray()[0];
    if (row) return json({ live: true, ...this.summaryOf(row), pendingFill: this.pendingFillOf(hash) });
    const grave = this.sql
      .exec<{ reason: string; removed_at: number; summary: string; tx_hash: string | null }>(
        `SELECT reason, removed_at, summary, tx_hash FROM graves WHERE hash = ?`,
        hash,
      )
      .toArray()[0];
    if (grave) {
      return json({
        live: false,
        ...(JSON.parse(grave.summary) as object),
        reason: grave.reason,
        removedAt: grave.removed_at,
        ...(grave.tx_hash ? { txHash: grave.tx_hash } : {}),
      });
    }
    return json({ error: "unknown order", hint: "never seen here, or evicted long ago" }, 404);
  }

  private listFills(url: URL): Response {
    const q = url.searchParams;
    const where: string[] = [];
    const args: SqlValue[] = [];
    for (const key of ["maker", "solver"] as const) {
      const v = q.get(key);
      if (v === null) continue;
      if (!isAddress(v, { strict: false })) return json({ error: `${key} is not an address` }, 400);
      where.push(`f.${key} = ?`);
      args.push(v.toLowerCase());
    }
    const oh = q.get("orderHash");
    if (oh !== null) {
      if (!HASH.test(oh)) return json({ error: "orderHash is not a 32-byte hash" }, 400);
      where.push(`f.order_hash = ?`);
      args.push(oh.toLowerCase());
    }
    const fromBlock = q.get("fromBlock");
    if (fromBlock !== null) {
      if (!/^\d+$/.test(fromBlock)) return json({ error: "fromBlock must be a block number" }, 400);
      where.push(`f.block_number >= ?`);
      args.push(Number(fromBlock));
    }
    const limitRaw = q.get("limit");
    const limit = limitRaw === null ? DEFAULT_PAGE : Number(limitRaw);
    if (!Number.isInteger(limit) || limit <= 0) return json({ error: "limit must be a positive integer" }, 400);
    const pageSize = Math.min(limit, MAX_PAGE);
    const total = count(this.sql, `SELECT COUNT(*) AS n FROM fills f ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`, ...args);
    const cursor = q.get("cursor");
    if (cursor) {
      const m = /^(\d+)~(\d+)$/.exec(cursor);
      if (!m) return json({ error: "cursor is malformed" }, 400);
      where.push(`(f.block_number < ? OR (f.block_number = ? AND f.log_index < ?))`);
      args.push(Number(m[1]), Number(m[1]), Number(m[2]));
    }
    const rows = this.sql
      .exec<{
        order_hash: string;
        maker: string;
        solver: string;
        block_number: number;
        tx_hash: string;
        log_index: number;
        at: number | null;
        cumulative: string | null;
        amount: string | null;
        order_json: string | null;
        live_announce: string | null;
        grave_announce: string | null;
      }>(
        `SELECT f.*, o.announce AS live_announce, g.announce AS grave_announce
           FROM fills f
           LEFT JOIN orders o ON o.hash = f.order_hash
           LEFT JOIN graves g ON g.hash = f.order_hash
           ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
           ORDER BY f.block_number DESC, f.log_index DESC LIMIT ?`,
        ...args,
        pageSize + 1,
      )
      .toArray();
    const more = rows.length > pageSize;
    const page = rows.slice(0, pageSize);
    const last = page[page.length - 1];
    return json({
      fills: page.map((f) => {
        // The copy taken at index time first; the join covers a row indexed before
        // the column existed whose order the book still holds.
        const announce = f.live_announce ?? f.grave_announce;
        const order = f.order_json !== null ? (JSON.parse(f.order_json) as unknown) : announce ? (JSON.parse(announce) as { order: unknown }).order : undefined;
        return {
          orderHash: f.order_hash,
          maker: f.maker,
          solver: f.solver,
          blockNumber: String(f.block_number),
          txHash: f.tx_hash,
          logIndex: f.log_index,
          at: f.at,
          cumulative: f.cumulative,
          amount: f.amount,
          // The signed order when this node held it — lets a client place the fill in its market.
          ...(order !== undefined ? { order } : {}),
        };
      }),
      total,
      ...(more && last ? { nextCursor: `${last.block_number}~${last.log_index}` } : {}),
      coverage: this.coverage(),
    });
  }

  private coverage(): Record<string, unknown> {
    const from = getMeta(this.sql, "logFrom");
    const cursor = getMeta(this.sql, "logCursor");
    const dropped = Number(getMeta(this.sql, "fillsDropped") ?? "0");
    const oldest = dropped > 0 ? this.sql.exec<{ b: number | null }>(`SELECT MIN(block_number) AS b FROM fills`).toArray()[0]?.b : undefined;
    return {
      fromBlock: oldest != null ? String(oldest) : (from ?? null),
      toBlock: cursor ? String(BigInt(cursor) - 1n) : null,
      records: count(this.sql, `SELECT COUNT(*) AS n FROM fills`),
      // Rows still without their order (the alarm decodes them from calldata).
      withoutOrder: count(this.sql, `SELECT COUNT(*) AS n FROM fills WHERE order_json IS NULL`),
      live: this.cfg.configured,
      dropped,
    };
  }

  private health(): Response {
    const c = this.cfg;
    const logs = this.logsHealth();
    return json({
      chainId: c.chain.chainId,
      settlement: c.chain.settlement,
      permit3: c.chain.permit3,
      lens: c.chain.lens,
      configured: c.configured,
      // Which binding the RPC URL came from — never the URL (it may carry an API key).
      rpc: c.rpcSource,
      orders: this.size(),
      tombstones: count(this.sql, `SELECT COUNT(*) AS n FROM graves`),
      softCancels: count(this.sql, `SELECT COUNT(*) AS n FROM soft_cancels`),
      admission: { maxOrders: c.admission.maxOrders, maxOrdersPerMaker: c.admission.maxOrdersPerMaker },
      fills: this.coverage(),
      // The alarm loop: a monitor flags `lastAlarm` older than ~3 × `alarmIntervalSeconds`.
      alarmIntervalSeconds: c.alarmIntervalMs / 1000,
      revalidateSeconds: this.revalidateSeconds(),
      lastAlarm: getMeta(this.sql, "lastAlarm") ?? null,
      // Top-level for monitors: the RPC answers eth_getLogs with "method not found".
      logsUnsupported: logs.unsupported,
      logs,
      lastError: this.lastError ?? getMeta(this.sql, "lastError") ?? null,
    });
  }

  /** The log scan's state: ok / unsupported, the current adaptive span, the last success and failure. */
  private logsHealth(): { ok: boolean; unsupported: boolean; span: string; lastOkAt: number | null; lastErrorAt: number | null; lastError: string | null } {
    const okAt = getMeta(this.sql, "logsOkAt");
    const errAt = getMeta(this.sql, "logsErrorAt");
    const unsupported = getMeta(this.sql, "logsUnsupported") !== undefined;
    return {
      ok: !unsupported && (errAt === undefined || (okAt !== undefined && Number(okAt) >= Number(errAt))),
      unsupported,
      span: this.logSpan().toString(),
      lastOkAt: okAt === undefined ? null : Number(okAt),
      lastErrorAt: errAt === undefined ? null : Number(errAt),
      lastError: getMeta(this.sql, "logsError") ?? null,
    };
  }

  /** Re-check cadence: the configured one, or the fallback while the RPC serves no logs. */
  private revalidateSeconds(): number {
    return getMeta(this.sql, "logsUnsupported") !== undefined ? this.cfg.revalidateNoLogsSeconds : this.cfg.revalidateSeconds;
  }

  private redact(text: string): string {
    // The primary AND every fallback (a keyed fallback secret must not leak either).
    let out = redactRpcUrl(text, this.cfg.chain.rpcUrl);
    for (const u of this.cfg.rpcFallbackUrls ?? []) out = redactRpcUrl(out, u);
    return out;
  }

  // ──────────────────── maintenance (the alarm) ────────────────────

  /**
   * One maintenance pass. Returns the delay (ms) until the next one: the normal
   * interval, or 1s while the log cursor is still catching up.
   *
   *   1. prune tombstones, soft cancels, rate buckets, bills (TTL + caps);
   *   2. evict orders past their deadline;
   *   3. read Settlement logs from the cursor, at most `maxLogRange` blocks, to
   *      `head − confirmations`: index fills, evict on-chain cancels and nonce
   *      invalidations (zero lens calls), mark partially filled orders dirty;
   *   4. re-check dirty orders, then the stalest, on the lens (bounded per pass).
   *
   * The pass has a wall-clock budget (`ALARM_BUDGET_SECONDS`): past it no further
   * fill is sized (the cursor stops at the first log not applied) and no re-check
   * starts; the next pass runs 1 s later. Every RPC call has an 8 s timeout and the
   * re-check sweep its own call and time bound, so a hanging RPC cannot push an
   * alarm toward Cloudflare's 15-minute alarm wall-clock limit.
   */
  async maintain(): Promise<number> {
    const now = this.deps.now();
    const deadline = this.deps.nowMs() + this.cfg.alarmBudgetMs;
    const errors: string[] = [];
    this.prune(now);

    for (const r of this.sql.exec<{ hash: string }>(`SELECT hash FROM orders WHERE expiry <= ?`, now).toArray()) {
      this.evict(r.hash, "expired", { status: "Expired" });
    }

    let behind = false;
    if (this.cfg.configured) {
      try {
        behind = await this.scanLogs(deadline);
      } catch (err) {
        const msg = this.redact(err instanceof Error ? err.message.split("\n")[0]! : String(err)).slice(0, 300);
        errors.push(`logs: ${msg}`);
        setMeta(this.sql, "logsError", msg);
        setMeta(this.sql, "logsErrorAt", String(now));
      }
      if (this.deps.nowMs() < deadline) {
        try {
          await this.recoverFillOrders(deadline);
        } catch (err) {
          errors.push(`fill orders: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
        }
      }
      if (this.deps.nowMs() < deadline) {
        try {
          await this.recheck(now);
        } catch (err) {
          errors.push(`recheck: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
        }
      } else {
        behind = true; // the budget went on the log scan: re-check on the next pass, 1 s from now
      }
    }
    setMeta(this.sql, "lastAlarm", String(now));
    if (errors.length) setMeta(this.sql, "lastError", this.redact(`${now} ${errors.join("; ")}`).slice(0, 400));
    return behind ? 1_000 : this.cfg.alarmIntervalMs;
  }

  /**
   * Fill rows without their order — a fill of an order this node never held, or one
   * indexed before `fills.order_json` whose tombstone was pruned — get it from the
   * fill tx's calldata ({@link orderFromCalldata}: only an order hashing to the row's
   * `orderHash` is taken). Newest first, a few per pass. A tx that holds no such order
   * is given up at once; a missing tx or an RPC error is retried on later passes, up to
   * {@link ORDER_RECOVERY_TRIES}.
   */
  private async recoverFillOrders(deadline: number): Promise<void> {
    const todo = this.sql
      .exec<{ order_hash: string; tx_hash: string }>(
        `SELECT order_hash, MAX(tx_hash) AS tx_hash FROM fills
          WHERE order_json IS NULL AND order_tries < ?
          GROUP BY order_hash ORDER BY MAX(block_number) DESC LIMIT ?`,
        ORDER_RECOVERY_TRIES,
        ORDER_RECOVERY_PER_ALARM,
      )
      .toArray();
    for (const r of todo) {
      if (this.deps.nowMs() >= deadline) return;
      let input: Hex | null;
      try {
        input = await this.deps.chain.txInput(r.tx_hash as Hex);
      } catch (err) {
        this.sql.exec(`UPDATE fills SET order_tries = order_tries + 1 WHERE order_hash = ? AND order_json IS NULL`, r.order_hash);
        throw err;
      }
      const order = input === null ? null : orderFromCalldata(input, r.order_hash);
      if (order) {
        this.sql.exec(`UPDATE fills SET order_json = ? WHERE order_hash = ? AND order_json IS NULL`, JSON.stringify(orderToJson(order)), r.order_hash);
      } else {
        // Not mined / unknown to this RPC: try again later. Decoded but no match: never will.
        this.sql.exec(
          `UPDATE fills SET order_tries = ? WHERE order_hash = ? AND order_json IS NULL`,
          input === null ? count(this.sql, `SELECT MAX(order_tries) AS n FROM fills WHERE order_hash = ?`, r.order_hash) + 1 : ORDER_RECOVERY_TRIES,
          r.order_hash,
        );
      }
    }
  }

  private prune(now: number): void {
    const c = this.cfg;
    this.sql.exec(`DELETE FROM soft_cancels WHERE until <= ?`, now);
    this.sql.exec(`DELETE FROM graves WHERE removed_at < ?`, now - c.tombstoneTtlSeconds);
    this.sql.exec(`DELETE FROM graves WHERE hash IN (SELECT hash FROM graves ORDER BY removed_at DESC LIMIT -1 OFFSET ?)`, c.maxTombstones);
    this.sql.exec(`DELETE FROM pending_fills WHERE sent_at <= ?`, now - PENDING_FILL_TTL_SECONDS);
    this.sql.exec(`DELETE FROM billed WHERE key IN (SELECT key FROM billed ORDER BY at DESC LIMIT -1 OFFSET ?)`, c.maxBilled);
    const over = count(this.sql, `SELECT COUNT(*) AS n FROM fills`) - c.maxFills;
    if (over > 0) {
      this.sql.exec(
        `DELETE FROM fills WHERE rowid IN (SELECT rowid FROM fills ORDER BY block_number ASC, log_index ASC LIMIT ?)`,
        over,
      );
      setMeta(this.sql, "fillsDropped", String(Number(getMeta(this.sql, "fillsDropped") ?? "0") + over));
    }
    this.limiter.prune(
      [
        { prefix: "ip:", bucket: c.rate.ip },
        { prefix: "mk:", bucket: c.rate.maker },
      ],
      c.rate.idleSeconds,
      c.rate.maxKeys,
    );
  }

  /**
   * The blocks one `eth_getLogs` asks for: `MAX_LOG_RANGE`, halved after every failed
   * read (a provider range cap, or a timeout on a wide range) and doubled back after
   * a successful one once no read failed for {@link LOG_SPAN_COOLDOWN_SECONDS} —
   * persisted in `meta`, so a capped provider cannot stall the cursor forever.
   */
  private logSpan(): bigint {
    const stored = getMeta(this.sql, "logSpan");
    const max = this.cfg.maxLogRange > 0n ? this.cfg.maxLogRange : 1n;
    if (stored === undefined || !/^\d+$/.test(stored)) return max;
    const v = BigInt(stored);
    return v < 1n ? 1n : v > max ? max : v;
  }

  /** @returns true when the cursor is still behind the confirmed head. */
  private async scanLogs(deadline = Infinity): Promise<boolean> {
    const head = await this.deps.chain.blockNumber();
    const safe = head > this.cfg.confirmations ? head - this.cfg.confirmations : 0n;
    const stored = getMeta(this.sql, "logCursor");
    let from: bigint;
    if (stored !== undefined) from = BigInt(stored);
    else {
      from = this.cfg.startBlock ?? (safe > this.cfg.initialLookback ? safe - this.cfg.initialLookback : 0n);
      setMeta(this.sql, "logFrom", from.toString());
    }
    if (from > safe) return false;
    const span = this.logSpan();
    const to = from + span - 1n < safe ? from + span - 1n : safe;
    const now = this.deps.now();
    let logs: ChainLog[];
    try {
      logs = await this.deps.chain.logs(from, to);
    } catch (err) {
      if (isMethodNotFound(err)) {
        // Not a range problem: no span helps. Loud, and the lens re-check falls back
        // to the 60 s cadence (it is then the only way fills and cancels reach the book).
        if (getMeta(this.sql, "logsUnsupported") === undefined) setMeta(this.sql, "logsUnsupported", String(now));
        throw new Error(LOGS_UNSUPPORTED);
      }
      setMeta(this.sql, "logSpan", (span > 1n ? span / 2n : 1n).toString());
      setMeta(this.sql, "logSpanFailedAt", String(now));
      throw err;
    }
    this.sql.exec(`DELETE FROM meta WHERE key = 'logsUnsupported'`);
    setMeta(this.sql, "logsOkAt", String(now));
    const failedAt = Number(getMeta(this.sql, "logSpanFailedAt") ?? "0");
    if (span < this.cfg.maxLogRange && now - failedAt >= LOG_SPAN_COOLDOWN_SECONDS) {
      const grown = span * 2n;
      setMeta(this.sql, "logSpan", (grown > this.cfg.maxLogRange ? this.cfg.maxLogRange : grown).toString());
    }
    const stoppedAt = await this.applyLogs(logs, deadline);
    if (stoppedAt < logs.length) {
      // Out of time: resume AT the block of the first log not applied. That block's
      // logs before it are re-read idempotently (fills by their (txHash, logIndex)
      // key, cancellations are no-ops the second time).
      setMeta(this.sql, "logCursor", logs[stoppedAt]!.blockNumber.toString());
      return true;
    }
    // Advanced only after the whole range applied: a failure re-reads it, and the
    // fill table's (txHash, logIndex) key makes the re-read idempotent.
    setMeta(this.sql, "logCursor", (to + 1n).toString());
    return to < safe;
  }

  /**
   * Apply one range of logs in chain order. Exposed for tests through {@link maintain}.
   * @returns the index of the first log NOT applied (`logs.length` = all): sizing a
   *   fill costs RPC calls, so none is started once `deadline` (ms) has passed.
   */
  private async applyLogs(logs: readonly ChainLog[], deadline = Infinity): Promise<number> {
    // The block that carries the LAST fill of an order within a block gets the
    // delta; same-block siblings report `null` (one cumulative covers them all).
    const lastInBlock = new Map<string, number>();
    logs.forEach((l, i) => {
      if (l.event.kind === "filled") lastInBlock.set(`${l.event.orderHash.toLowerCase()}@${l.blockNumber}`, i);
    });
    const cumCache = new Map<string, bigint | null>();
    const times = new Map<bigint, number | null>();

    for (let i = 0; i < logs.length; i++) {
      const log = logs[i]!;
      const e = log.event;
      if (e.kind !== "filled") {
        this.applyCancelEvent(e);
        continue;
      }
      const hash = e.orderHash.toLowerCase();
      const known = count(this.sql, `SELECT COUNT(*) AS n FROM fills WHERE tx_hash = ? AND log_index = ?`, log.txHash.toLowerCase(), log.logIndex);
      if (known > 0) continue;
      if (this.deps.nowMs() >= deadline) return i;

      // A FILL-ONCE order's `filled` counter stays 0 (its progress is the consumed
      // nonce) and the core only accepts a fill that closes it outright
      // (`FillOnceMustBeFull`): its one OrderFilled IS the whole order, so the size is
      // the fixed anchor — no `filled()` read, and nothing a lens re-check could add.
      const heldText = this.knownAnnounce(hash);
      const held = heldText === null ? null : parseAnnounce(heldText).order;
      const once = held !== null && isFillOnce(held);
      const onceSize = once ? anchorOf(held) : null;
      const cum = once ? onceSize : await this.cumulativeAt(hash as Hex, log.blockNumber, cumCache);
      let amount: bigint | null = once ? onceSize : null;
      // A row of ANOTHER tx in this block already carries the block's delta (one
      // reported from its receipt): this one says null, so the total is not doubled.
      const blockSized =
        count(this.sql, `SELECT COUNT(*) AS n FROM fills WHERE order_hash = ? AND block_number = ? AND amount IS NOT NULL`, hash, Number(log.blockNumber)) > 0;
      if (!once && cum !== null && !blockSized && lastInBlock.get(`${hash}@${log.blockNumber}`) === i) {
        const prev = await this.cumulativeBefore(hash as Hex, log.blockNumber, cumCache);
        if (prev !== null && cum > prev) amount = cum - prev;
      }
      if (!times.has(log.blockNumber)) times.set(log.blockNumber, await this.deps.chain.blockTime(log.blockNumber));
      this.sql.exec(
        `INSERT OR IGNORE INTO fills (tx_hash, log_index, order_hash, maker, solver, block_number, at, cumulative, amount, order_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        log.txHash.toLowerCase(),
        log.logIndex,
        hash,
        e.maker.toLowerCase(),
        e.solver.toLowerCase(),
        Number(log.blockNumber),
        times.get(log.blockNumber) ?? null,
        cum === null ? null : cum.toString(),
        amount === null ? null : amount.toString(),
        // The order rides on the row: its tombstone is pruned, the fill is not.
        heldText === null ? null : orderJsonOf(heldText),
      );
      // The broadcast marker of this tx (if a filler reported one) is now a real fill.
      this.sql.exec(`DELETE FROM pending_fills WHERE tx_hash = ?`, log.txHash.toLowerCase());
      this.applyFillProgress(hash, cum, log.txHash.toLowerCase() as Hex, once);
      // The fill consumed the maker's nonce: every other order of this maker on it
      // (a shared-nonce OCO bracket's siblings) is now dead on-chain, exactly as
      // after `cancelOrders([nonce])` — retired now, as that event would.
      if (once && held.maker.toLowerCase() === e.maker.toLowerCase()) this.evictNonceSiblings(e.maker, held.nonce, hash);
    }
    return logs.length;
  }

  /** The stored announce behind `hash`, live or tombstoned; `null` when this book never held it. */
  private knownAnnounce(hash: string): string | null {
    const row =
      this.sql.exec<{ announce: string }>(`SELECT announce FROM orders WHERE hash = ?`, hash).toArray()[0] ??
      this.sql.exec<{ announce: string }>(`SELECT announce FROM graves WHERE hash = ?`, hash).toArray()[0];
    return row?.announce ?? null;
  }

  /** Live orders of `maker` on `nonce` other than `except`: retired as on-chain cancelled. */
  private evictNonceSiblings(maker: string, nonce: bigint, except: string): void {
    const rows = this.sql
      .exec<{ hash: string; nonce: string }>(`SELECT hash, nonce FROM orders WHERE maker = ? AND hash != ?`, maker.toLowerCase(), except)
      .toArray();
    for (const r of rows) if (BigInt(r.nonce) === nonce) this.evict(r.hash, "cancelled", { status: "Cancelled" });
  }

  /**
   * `filled(hash)` at a block, `null` when it does not carry a size: the
   * cancelled sentinel, or `0` (a fill-once order keeps progress in its nonce —
   * one this book holds is sized from its anchor instead, see {@link applyLogs}).
   * A node that cannot serve the historical read falls back to latest.
   */
  private async cumulativeAt(hash: Hex, block: bigint, cache: Map<string, bigint | null>): Promise<bigint | null> {
    const key = `${hash}@${block}`;
    if (cache.has(key)) return cache.get(key)!;
    let v: bigint | null;
    try {
      v = await this.deps.chain.filledAt(hash, block);
    } catch {
      try {
        v = await this.deps.chain.filledAt(hash);
      } catch {
        v = null;
      }
    }
    if (v === CANCELLED_SENTINEL || v === 0n) v = null;
    cache.set(key, v);
    return v;
  }

  /** The cumulative before `block`: the newest indexed row below it, else `filled(hash)` at `block − 1`. */
  private async cumulativeBefore(hash: Hex, block: bigint, cache: Map<string, bigint | null>): Promise<bigint | null> {
    const row = this.sql
      .exec<{ cumulative: string | null }>(
        `SELECT cumulative FROM fills WHERE order_hash = ? AND block_number < ? ORDER BY block_number DESC, log_index DESC LIMIT 1`,
        hash,
        Number(block),
      )
      .toArray()[0];
    if (row) return row.cumulative === null ? null : BigInt(row.cumulative);
    if (block === 0n) return 0n;
    const key = `${hash}@${block - 1n}`;
    if (cache.has(key)) return cache.get(key) ?? 0n;
    let v: bigint;
    try {
      v = await this.deps.chain.filledAt(hash, block - 1n);
    } catch {
      return null; // no historical state: the amount stays unknown, never a guess
    }
    if (v === CANCELLED_SENTINEL) return null;
    cache.set(key, v);
    return v;
  }

  /**
   * A fill moved an order: a full fill tombstones it (with the tx), a partial updates
   * progress and marks it dirty. `once`: the order is FILL-ONCE, so this fill closed
   * it whatever `cum` says (`null` for a proportional one, whose size is not fixed).
   */
  private applyFillProgress(hash: string, cum: bigint | null, txHash: Hex, once = false): void {
    const row = this.sql.exec<OrderRow>(`SELECT * FROM orders WHERE hash = ?`, hash).toArray()[0];
    if (row) {
      const order = parseAnnounce(row.announce).order;
      const anchor = anchorOf(order);
      if (cum !== null) {
        const prior = row.filled === null ? -1n : BigInt(row.filled);
        if (cum > prior) this.sql.exec(`UPDATE orders SET filled = ? WHERE hash = ?`, cum.toString(), hash);
      }
      if (once || (cum !== null && anchor !== null && anchor > 0n && cum >= anchor)) {
        this.evict(hash, "filled", { status: "Filled", txHash });
        return;
      }
      // Partial or proportional: only the lens knows what is left.
      this.sql.exec(`UPDATE orders SET dirty = 1 WHERE hash = ?`, hash);
      return;
    }
    // Already evicted (soft-cancelled, displaced, …) but it still filled on-chain:
    // keep the tombstone truthful. That includes a fill-once order a lens re-check
    // tombstoned as `cancelled` before this log was scanned (the lens cannot tell its
    // fill from a nonce cancel — see {@link recheck}).
    const grave = this.sql.exec<{ summary: string; announce: string }>(`SELECT summary, announce FROM graves WHERE hash = ?`, hash).toArray()[0];
    if (!grave || (cum === null && !once)) return;
    const summary = JSON.parse(grave.summary) as OrderSummary;
    if (cum !== null) summary.filledAmount = cum.toString();
    const anchor = anchorOf(parseAnnounce(grave.announce).order);
    const full = once || (cum !== null && anchor !== null && anchor > 0n && cum >= anchor);
    if (full) summary.status = "Filled";
    this.sql.exec(
      `UPDATE graves SET summary = ?, reason = CASE WHEN ? THEN 'filled' ELSE reason END, tx_hash = COALESCE(?, tx_hash) WHERE hash = ?`,
      JSON.stringify(summary),
      full ? 1 : 0,
      full ? txHash : null,
      hash,
    );
  }

  /** The four on-chain cancellations and a bracket claim: evict with zero RPC, maker re-checked on every branch. */
  private applyCancelEvent(e: Exclude<WorkerChainEvent, { kind: "filled" }>): void {
    const maker = e.maker.toLowerCase();
    if (e.kind === "cancelledByHash") {
      const h = e.orderHash.toLowerCase();
      if (count(this.sql, `SELECT COUNT(*) AS n FROM orders WHERE hash = ? AND maker = ?`, h, maker) > 0) {
        this.evict(h, "cancelled", { status: "Cancelled" });
      }
      return;
    }
    const rows = this.sql.exec<{ hash: string; nonce: string; announce: string }>(`SELECT hash, nonce, announce FROM orders WHERE maker = ?`, maker).toArray();
    for (const r of rows) {
      const nonce = BigInt(r.nonce);
      let dead = false;
      switch (e.kind) {
        case "cancelledNonces":
          dead = e.nonces.some((n) => n === nonce);
          break;
        case "rolledBack":
          dead = nonce < e.minValidNonce;
          break;
        case "wordInvalidated":
          dead = nonce >> 8n === e.wordIndex;
          break;
        case "groupClaimed":
          dead = nonce !== e.nonce && isOcoGroupLeg(parseAnnounce(r.announce).order.validators, e.module, e.groupId);
          break;
      }
      if (dead) this.evict(r.hash, "cancelled", { status: "Cancelled" });
    }
  }

  /** Dirty orders first, then the stalest; one batched `getOrderRelevantStates` sweep. */
  private async recheck(now: number): Promise<void> {
    const rows = this.sql
      .exec<OrderRow>(
        `SELECT * FROM orders WHERE dirty = 1 OR checked_at <= ? ORDER BY dirty DESC, checked_at ASC LIMIT ?`,
        now - this.revalidateSeconds(),
        this.cfg.maxRecheckPerAlarm,
      )
      .toArray();
    if (rows.length === 0) return;
    const entries = rows.map((r) => ({ orderHash: r.hash as Hex, announce: parseAnnounce(r.announce) }));
    // Throws only when NO lens call worked — then nothing is evicted (the RPC is the problem).
    const states = await this.deps.verifier.refreshStates(entries);
    for (const r of rows) {
      const s = states.get(r.hash as Hex);
      if (!s) continue;
      if (s.status === OrderStatus.Inconclusive) {
        if (s.isolated) {
          const strikes = r.strikes + 1;
          if (strikes >= MAX_INCONCLUSIVE_STRIKES) this.evict(r.hash, "evicted");
          else this.sql.exec(`UPDATE orders SET strikes = ?, checked_at = ?, dirty = 0 WHERE hash = ?`, strikes, now, r.hash);
        } else {
          this.sql.exec(`UPDATE orders SET checked_at = ?, dirty = 0 WHERE hash = ?`, now, r.hash);
        }
        continue;
      }
      this.sql.exec(
        `UPDATE orders SET state = ?, ok = ?, status = ?, strikes = 0, checked_at = ?, dirty = 0 WHERE hash = ?`,
        JSON.stringify(toStored(s)),
        s.ok ? 1 : 0,
        s.status,
        now,
        r.hash,
      );
      if (!s.ok) {
        // A FILL-ONCE order's fill and a cancel of its nonce leave the SAME state (the
        // bit is set, `filled` stays 0), so the lens reports a completed fill-once order
        // as `Cancelled`. An indexed fill row (log scan or a confirmed /fills/report)
        // is what tells the two apart. Without one it stays `cancelled`; a fill row
        // that arrives later still upgrades the tombstone ({@link applyFillProgress}).
        const order = parseAnnounce(r.announce).order;
        const onceFilled = s.status === OrderStatus.Cancelled && isFillOnce(order) && this.latestFillTx(r.hash) !== undefined;
        const reason: GraveReason =
          s.status === OrderStatus.Filled || onceFilled
            ? "filled"
            : s.status === OrderStatus.Cancelled
              ? "cancelled"
              : s.status === OrderStatus.Expired
                ? "expired"
                : "evicted";
        // A fill the log scan saw but could not size (proportional) still names its tx.
        const tx = reason === "filled" ? this.latestFillTx(r.hash) : undefined;
        // A fill nobody reported (no log, no receipt — another filler, an RPC with no
        // eth_getLogs): the tombstone is the record. The lens said Filled, so a fixed
        // anchor is fully consumed; `/orders/:hash/status` then serves status "Filled",
        // this filledAmount, `removedAt` (when it was detected) and no txHash.
        if (reason === "filled" && (r.filled === null || onceFilled)) {
          const anchor = anchorOf(order);
          if (anchor !== null && anchor > 0n) this.sql.exec(`UPDATE orders SET filled = ? WHERE hash = ?`, anchor.toString(), r.hash);
        }
        this.evict(r.hash, reason, { ...(onceFilled ? { status: "Filled" as const } : {}), ...(tx ? { txHash: tx } : {}) });
      }
    }
  }

  // ──────────────────── POST /fills/report ────────────────────

  /** The newest unexpired broadcast marker of a live order, or null. */
  private pendingFillOf(hash: string): { txHash: string; sentAt: number } | null {
    const row = this.sql
      .exec<{ tx_hash: string; sent_at: number }>(
        `SELECT tx_hash, sent_at FROM pending_fills WHERE order_hash = ? AND sent_at > ? ORDER BY sent_at DESC, tx_hash ASC LIMIT 1`,
        hash,
        this.deps.now() - PENDING_FILL_TTL_SECONDS,
      )
      .toArray()[0];
    return row ? { txHash: row.tx_hash, sentAt: row.sent_at } : null;
  }

  /**
   * A trusted filler reports its own fill txs (the book's RPC may serve no
   * `eth_getLogs`, so the log scan never sees them). Body: one report or an array
   * of at most {@link MAX_REPORTS}; a report is a tx hash string or
   * `{ txHash, status?: "confirmed" | "pending" | "failed", orderHash? }`.
   *
   *   confirmed (default) — the book reads the receipt ITSELF and indexes the
   *     Settlement's own logs through {@link applyLogs}, the very code the log scan
   *     runs: the stored fill and its side effects are identical. Nothing the
   *     reporter says beyond the hash is used.
   *   pending — a broadcast marker on the live order `orderHash` (served as
   *     `pendingFill` until the fill is indexed, the tx is reported failed, or
   *     {@link PENDING_FILL_TTL_SECONDS} pass).
   *   failed — the tx reverted or was dropped: its markers are cleared.
   */
  private async reportFills(request: Request): Promise<Response> {
    const body = await this.readJsonBody(request);
    if (body instanceof Response) return body;
    const items = Array.isArray(body) ? body : [body];
    if (items.length === 0) return json({ error: "no reports" }, 400);
    if (items.length > MAX_REPORTS) return json({ error: `at most ${MAX_REPORTS} reports per call` }, 413);
    const reports: Array<{ txHash: string; status: "confirmed" | "pending" | "failed"; orderHash?: string }> = [];
    for (const it of items) {
      const o = typeof it === "string" ? { txHash: it } : (it as Record<string, unknown> | null);
      const tx = o?.txHash;
      if (typeof tx !== "string" || !HASH.test(tx)) return json({ error: "txHash is not a 32-byte hash" }, 400);
      const status = o?.status ?? "confirmed";
      if (status !== "confirmed" && status !== "pending" && status !== "failed") return json({ error: 'status must be "confirmed", "pending" or "failed"' }, 400);
      const oh = o?.orderHash;
      if (oh !== undefined && (typeof oh !== "string" || !HASH.test(oh))) return json({ error: "orderHash is not a 32-byte hash" }, 400);
      if (status === "pending" && oh === undefined) return json({ error: 'a "pending" report needs its orderHash' }, 400);
      reports.push({ txHash: tx.toLowerCase(), status, ...(oh ? { orderHash: oh.toLowerCase() } : {}) });
    }
    if (!this.cfg.configured) return json({ error: "orderbook not configured (settlement / lens not deployed yet)" }, 503);
    const results: Record<string, unknown>[] = [];
    for (const r of reports) results.push(await this.reportOne(r));
    return json({ results });
  }

  /**
   * `POST /fills/orders` (2026-11-02): put the order back on fill rows that lost it — rows
   * indexed before `fills.order_json` existed whose tombstone was already pruned. Body: an
   * order JSON or an array of them. An order is written only where it HASHES to the row's
   * `orderHash` and the row has none, so a caller can restore the truth and nothing else.
   */
  private async attachFillOrders(request: Request): Promise<Response> {
    const body = await this.readJsonBody(request);
    if (body instanceof Response) return body;
    const items = Array.isArray(body) ? body : [body];
    if (items.length === 0) return json({ error: "no orders" }, 400);
    if (items.length > MAX_FILL_ORDERS) return json({ error: `at most ${MAX_FILL_ORDERS} orders per call` }, 413);
    const results: Record<string, unknown>[] = [];
    for (const it of items) {
      let order: Order;
      try {
        order = orderFromJson(it);
      } catch (err) {
        results.push({ result: "invalid", error: err instanceof JsonBodyError ? err.message : "not an order" });
        continue;
      }
      const hash = hashOrderStruct(order).toLowerCase();
      const rows = count(this.sql, `SELECT COUNT(*) AS n FROM fills WHERE order_hash = ? AND order_json IS NULL`, hash);
      if (rows > 0) this.sql.exec(`UPDATE fills SET order_json = ? WHERE order_hash = ? AND order_json IS NULL`, JSON.stringify(orderToJson(order)), hash);
      results.push({ orderHash: hash, result: rows > 0 ? "attached" : count(this.sql, `SELECT COUNT(*) AS n FROM fills WHERE order_hash = ?`, hash) > 0 ? "known" : "no-fill", rows });
    }
    return json({ results });
  }

  private async reportOne(r: { txHash: string; status: "confirmed" | "pending" | "failed"; orderHash?: string }): Promise<Record<string, unknown>> {
    const tx = r.txHash;
    if (r.status === "failed") {
      this.sql.exec(`DELETE FROM pending_fills WHERE tx_hash = ?`, tx);
      return { txHash: tx, result: "cleared" };
    }
    if (r.status === "pending") {
      const oh = r.orderHash!;
      if (!this.isLive(oh)) return { txHash: tx, orderHash: oh, result: "unknown-order" };
      // Already indexed (the receipt beat the broadcast report): no marker.
      if (count(this.sql, `SELECT COUNT(*) AS n FROM fills WHERE tx_hash = ?`, tx) > 0) return { txHash: tx, orderHash: oh, result: "already-indexed" };
      this.sql.exec(`INSERT OR IGNORE INTO pending_fills (order_hash, tx_hash, sent_at) VALUES (?, ?, ?)`, oh, tx, this.deps.now());
      const over = count(this.sql, `SELECT COUNT(*) AS n FROM pending_fills`) - MAX_PENDING_FILLS;
      if (over > 0) this.sql.exec(`DELETE FROM pending_fills WHERE rowid IN (SELECT rowid FROM pending_fills ORDER BY sent_at ASC LIMIT ?)`, over);
      return { txHash: tx, orderHash: oh, result: "pending" };
    }
    let receipt;
    try {
      receipt = await this.deps.chain.receipt(tx as Hex);
    } catch (err) {
      this.lastError = this.redact(err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : "error");
      return { txHash: tx, result: "rpc-error" };
    }
    if (!receipt) return { txHash: tx, result: "no-receipt" };
    if (receipt.status !== "success") {
      this.sql.exec(`DELETE FROM pending_fills WHERE tx_hash = ?`, tx);
      return { txHash: tx, result: "reverted" };
    }
    // Only the Settlement's own events (and configured OCO modules'), positioned
    // by the receipt — never the reporter's word.
    const logs = decodeReceiptLogs(receipt.logs, this.cfg.chain.settlement, this.cfg.ocoModules).filter((l) => l.txHash.toLowerCase() === tx);
    const fills = logs.filter((l) => l.event.kind === "filled");
    const known = (l: ChainLog) => count(this.sql, `SELECT COUNT(*) AS n FROM fills WHERE tx_hash = ? AND log_index = ?`, tx, l.logIndex) > 0;
    const before = fills.filter(known).length;
    await this.applyLogs(logs);
    this.sql.exec(`DELETE FROM pending_fills WHERE tx_hash = ?`, tx);
    if (fills.length === 0) return { txHash: tx, result: "no-fills", events: logs.length };
    return {
      txHash: tx,
      result: before === fills.length ? "known" : "indexed",
      blockNumber: receipt.blockNumber.toString(),
      fills: fills.map((l) => ({ orderHash: (l.event as { orderHash: Hex }).orderHash.toLowerCase(), logIndex: l.logIndex })),
      indexed: fills.length - before,
    };
  }

  private latestFillTx(hash: string): Hex | undefined {
    return this.sql
      .exec<{ tx_hash: string }>(`SELECT tx_hash FROM fills WHERE order_hash = ? ORDER BY block_number DESC, log_index DESC LIMIT 1`, hash)
      .toArray()[0]?.tx_hash as Hex | undefined;
  }
}

/** Re-export for the node-side parity test and clients. */
export { orderFromJson };
