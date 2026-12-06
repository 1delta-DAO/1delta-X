import { DEFAULT_ADMISSION, type AdmissionPolicy, type OrderbookConfig } from "@1delta-x/orderbook/pure";
import { isAddress, zeroAddress, type Address } from "viem";

import { BETA_CAP_USD_DEFAULT } from "./betaCap";

/**
 * The worker's bindings. Every knob is a `[vars]` string (see `wrangler.toml`);
 * `BINDING_KEY` and `RPC_URL_SECRET` are secrets (`wrangler secret put …`).
 */
export interface Env {
  BOOK: DurableObjectNamespace;
  CHAIN_ID: string;
  SETTLEMENT: string;
  PERMIT3: string;
  LENS: string;
  RPC_URL: string;
  /**
   * A keyed RPC endpoint (secret), read IN PREFERENCE to the `RPC_URL` var — a var
   * and a secret cannot share a name, so the secret has its own and the var line can
   * stay. It must serve `eth_getLogs`: Rootstock's public node does not.
   */
  RPC_URL_SECRET?: string;
  /**
   * Further RPC endpoints tried in order when the primary errors, times out or rate-limits
   * (comma-separated). 2026-10-13: the 1delta gateway answered 429 under the filler's load
   * and every POST /orders failed "verification unavailable".
   */
  RPC_FALLBACK_URLS?: string;
  /** Keyed fallback endpoint(s), a secret: tried before RPC_FALLBACK_URLS. */
  RPC_FALLBACK_URLS_SECRET?: string;
  /**
   * Blockscout PRO API key (a secret, `proapi_…`): when set, the fill index and on-chain
   * cancels read their logs from Blockscout's keyed `module=logs` API instead of
   * `eth_getLogs`, which no keyless Rootstock RPC serves (chain.ts `blockscoutLogs`).
   */
  BLOCKSCOUT_API_KEY?: string;
  RPC_MULTICALL?: string;
  /** Optional Durable Object location hint (`wnam`, `enam`, `weur`, …); only affects object CREATION. */
  DO_LOCATION_HINT?: string;
  DEFAULT_FILLER?: string;
  OCO_MODULES?: string;
  ALLOWED_TOKENS?: string;
  /**
   * The `NativeBalance` view (task 30), or unset/"" = none: an order receiving the RAW
   * native coin names it as its DIRECT output token. Added to ALLOWED_TOKENS (when that
   * list is set) and policed at admission: never an input leg, never a pull output.
   */
  NATIVE_BALANCE?: string;
  MAX_ORDERS?: string;
  MAX_ORDERS_PER_MAKER?: string;
  MAX_CURVE_POINTS?: string;
  MAX_ORDER_JSON_BYTES?: string;
  MIN_TTL_SECONDS?: string;
  MAX_TTL_SECONDS?: string;
  REQUIRE_DELTA_VERIFY?: string;
  MAX_BODY_BYTES?: string;
  RATE_LIMIT_IP_CAPACITY?: string;
  RATE_LIMIT_IP_REFILL?: string;
  RATE_LIMIT_MAKER_CAPACITY?: string;
  RATE_LIMIT_MAKER_REFILL?: string;
  RATE_LIMIT_MAX_KEYS?: string;
  ALARM_INTERVAL_SECONDS?: string;
  MAX_LOG_RANGE?: string;
  CONFIRMATIONS?: string;
  START_BLOCK?: string;
  INITIAL_LOOKBACK_BLOCKS?: string;
  REVALIDATE_SECONDS?: string;
  MAX_RECHECK_PER_ALARM?: string;
  TOMBSTONE_TTL_SECONDS?: string;
  MAX_TOMBSTONES?: string;
  MAX_FILLS?: string;
  ALARM_BUDGET_SECONDS?: string;
  /** Shared secret proving a request came through the app's service binding. */
  BINDING_KEY?: string;
  /**
   * The key the optional feedback forms are stored under (src/raffle.ts); unset/"" =
   * no feedback form. The draw itself is run by hand off the fill index.
   */
  RAFFLE_ID?: string;
  /** Secret: `authorization: Bearer …` for the `/raffle/admin/*` routes (the operator console). */
  RAFFLE_ADMIN_TOKEN?: string;
  /**
   * The pre-audit per-order and per-wallet-open cap, USD (src/betaCap.ts); `0` = off.
   * Unset = the code default for the chain ({@link BETA_CAP_USD_DEFAULT}: $1,000 on
   * Rootstock). Deliberately NOT in wrangler.toml: the default is the policy.
   */
  BETA_CAP_USD?: string;
}

export interface WorkerConfig {
  chain: OrderbookConfig;
  /** Backup RPC endpoints, in order (RPC_FALLBACK_URLS). */
  rpcFallbackUrls: string[];
  /** Merge concurrent eth_call reads into Multicall3 (RPC_MULTICALL=1). */
  rpcMulticall: boolean;
  /** BLOCKSCOUT_API_KEY: logs from Blockscout's PRO API instead of `eth_getLogs` (never echoed). */
  blockscoutApiKey?: string;
  /** Which binding `chain.rpcUrl` came from (status only; the URL itself is never echoed). */
  rpcSource: "RPC_URL_SECRET" | "RPC_URL" | "none";
  /** False while SETTLEMENT / PERMIT3 / LENS are still placeholders: writes 503, the alarm skips chain work. */
  configured: boolean;
  ocoModules: Address[];
  /** NATIVE_BALANCE (lower-case), when configured — see {@link Env.NATIVE_BALANCE}. */
  nativeBalance?: Address;
  admission: AdmissionPolicy;
  /** Raw JSON body cap for POST /orders and /cancels. */
  maxBodyBytes: number;
  rate: {
    ip: { capacity: number; refillPerSecond: number };
    maker: { capacity: number; refillPerSecond: number };
    maxKeys: number;
    idleSeconds: number;
  };
  alarmIntervalMs: number;
  /** Blocks scanned per alarm, at most. */
  maxLogRange: bigint;
  /** Blocks behind head the log cursor stays, so a scanned range is not reorged out from under it. */
  confirmations: bigint;
  startBlock?: bigint;
  initialLookback: bigint;
  /** A live order is re-checked on the lens at least this often. */
  revalidateSeconds: number;
  /**
   * The re-check cadence while the RPC does not serve `eth_getLogs`: fills and
   * cancels then reach the book ONLY through the lens re-check, so it falls back to
   * this (≤ `revalidateSeconds`) automatically.
   */
  revalidateNoLogsSeconds: number;
  /** Lens re-checks per alarm (dirty orders first, then the stalest). */
  maxRecheckPerAlarm: number;
  tombstoneTtlSeconds: number;
  maxTombstones: number;
  maxFills: number;
  /** Soft-cancel tombstones: total cap and pending-per-maker cap (same defaults as the Book). */
  maxSoftCancels: number;
  maxPendingSoftCancelsPerMaker: number;
  /** Bills remembered (an order/cancel is billed to its maker once). */
  maxBilled: number;
  /**
   * Wall-clock budget of one maintenance pass, ms. Past it the pass stops sizing
   * fills (the log cursor stops at the first log it did not apply) and starts no
   * lens re-check; the next alarm continues 1 s later. With the 8 s RPC timeout it
   * keeps an alarm far inside Cloudflare's 15-minute alarm wall-clock limit.
   */
  alarmBudgetMs: number;
  /** Bounds of one lens re-check sweep (the library Verifier's bisection). */
  verifier: { maxRecheckCalls: number; maxSweepMs: number };
  /** The feedback forms' key (`RAFFLE_ID`), or absent: no form. */
  raffleId?: string;
  /** Pre-audit cap per order and per wallet's open orders, USD; 0 = off (`BETA_CAP_USD`, src/betaCap.ts). */
  betaCapUsd: number;
}

/** Re-check cadence when the RPC serves no `eth_getLogs` (see {@link WorkerConfig.revalidateNoLogsSeconds}). */
export const REVALIDATE_NO_LOGS_SECONDS = 60;
/** viem HTTP transport timeout for every orderbook RPC call, ms. */
export const RPC_TIMEOUT_MS = 8_000;

/** The RPC endpoint: the `RPC_URL_SECRET` secret if set, else the `RPC_URL` var. */
export function rpcUrlOf(env: Pick<Env, "RPC_URL" | "RPC_URL_SECRET">): { url: string; source: WorkerConfig["rpcSource"] } {
  const secret = (env.RPC_URL_SECRET ?? "").trim();
  if (secret) return { url: secret, source: "RPC_URL_SECRET" };
  const plain = (env.RPC_URL ?? "").trim();
  return plain ? { url: plain, source: "RPC_URL" } : { url: "", source: "none" };
}

/** Durable Object location hints Cloudflare accepts (https://developers.cloudflare.com/durable-objects/reference/data-location/). */
const LOCATION_HINTS = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"]);

/**
 * `DO_LOCATION_HINT`, validated: a hint only matters when the object is first
 * CREATED (an existing object never moves), and an unknown one would make `get()`
 * throw on every request — so anything not on Cloudflare's list is ignored.
 */
export function locationHint(env: { DO_LOCATION_HINT?: string }): DurableObjectLocationHint | undefined {
  const h = (env.DO_LOCATION_HINT ?? "").trim().toLowerCase();
  return LOCATION_HINTS.has(h) ? (h as DurableObjectLocationHint) : undefined;
}

/** `MAX_BODY_BYTES` for the entry worker's body buffering (same parse as {@link loadConfig}). */
export function maxBodyBytesOf(env: Pick<Env, "MAX_BODY_BYTES">): number {
  return num(env.MAX_BODY_BYTES, 256 * 1024, "MAX_BODY_BYTES");
}

function num(v: string | undefined, fallback: number, name: string): number {
  if (v === undefined || v.trim() === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

function big(v: string | undefined, fallback: bigint, name: string): bigint {
  if (v === undefined || v.trim() === "") return fallback;
  if (!/^\d+$/.test(v.trim())) throw new Error(`${name} must be a non-negative integer`);
  return BigInt(v.trim());
}

function addr(v: string | undefined, name: string): Address {
  const s = (v ?? "").trim();
  if (!s) return zeroAddress;
  if (!isAddress(s, { strict: false })) throw new Error(`${name} is not an address`);
  return s.toLowerCase() as Address;
}

function addrList(v: string | undefined, name: string): Address[] {
  return (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => addr(s, name));
}

/** `RAFFLE_ID`, validated; undefined when unset. */
export function raffleIdOf(env: Pick<Env, "RAFFLE_ID">): string | undefined {
  const id = (env.RAFFLE_ID ?? "").trim();
  if (!id) return undefined;
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new Error("RAFFLE_ID must be lower-case letters, digits and dashes (≤ 64)");
  return id;
}

export function loadConfig(env: Env): WorkerConfig {
  const chainId = num(env.CHAIN_ID, NaN, "CHAIN_ID");
  if (!Number.isInteger(chainId) || chainId <= 0) throw new Error("CHAIN_ID must be a positive integer");
  const settlement = addr(env.SETTLEMENT, "SETTLEMENT");
  const permit3 = addr(env.PERMIT3, "PERMIT3");
  const lens = addr(env.LENS, "LENS");
  const defaultFiller = env.DEFAULT_FILLER ? addr(env.DEFAULT_FILLER, "DEFAULT_FILLER") : undefined;
  const nativeBalance = addr(env.NATIVE_BALANCE, "NATIVE_BALANCE");
  // The view is a listed token wherever the book names its tokens: it is how a native
  // receipt is signed. (Unlisted, an allowlisted book would refuse every such order.)
  const allowed = [...addrList(env.ALLOWED_TOKENS, "ALLOWED_TOKENS")];
  if (allowed.length && nativeBalance !== zeroAddress && !allowed.includes(nativeBalance)) allowed.push(nativeBalance);
  const rpc = rpcUrlOf(env);
  const raffleId = raffleIdOf(env);
  const configured = settlement !== zeroAddress && permit3 !== zeroAddress && lens !== zeroAddress && !!rpc.url;

  const admission: AdmissionPolicy = {
    ...DEFAULT_ADMISSION,
    // 1000 = the beta filler's intake window (INTAKE_MAX_PAGES 2 × INTAKE_PAGE_SIZE 500):
    // every order this book holds is one the filler can see.
    maxOrders: num(env.MAX_ORDERS, 1_000, "MAX_ORDERS"),
    maxOrdersPerMaker: num(env.MAX_ORDERS_PER_MAKER, DEFAULT_ADMISSION.maxOrdersPerMaker, "MAX_ORDERS_PER_MAKER"),
    maxCurvePoints: num(env.MAX_CURVE_POINTS, DEFAULT_ADMISSION.maxCurvePoints, "MAX_CURVE_POINTS"),
    // Measured on the canonical JSON announce, not protobuf (the worker has no
    // protobuf). JSON spells bytes as hex plus field names, so the default is 2×.
    maxOrderBytes: num(env.MAX_ORDER_JSON_BYTES, 2 * DEFAULT_ADMISSION.maxOrderBytes, "MAX_ORDER_JSON_BYTES"),
    minTtlSeconds: num(env.MIN_TTL_SECONDS, 120, "MIN_TTL_SECONDS"),
    maxTtlSeconds: num(env.MAX_TTL_SECONDS, DEFAULT_ADMISSION.maxTtlSeconds, "MAX_TTL_SECONDS"),
    requireDeltaVerifyOutputs: (env.REQUIRE_DELTA_VERIFY ?? "").trim().toLowerCase() === "true",
    ...(allowed.length ? { allowedTokens: allowed } : {}),
  };

  return {
    chain: { chainId, settlement, permit3, lens, rpcUrl: rpc.url, ...(defaultFiller ? { defaultFiller } : {}) },
    // RPC_FALLBACK_URLS_SECRET (a keyed endpoint, never in a committed file) goes first.
    rpcFallbackUrls: [env.RPC_FALLBACK_URLS_SECRET ?? "", env.RPC_FALLBACK_URLS ?? ""]
      .join(",")
      .split(",")
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//.test(u) && u !== rpc.url),
    rpcMulticall: (env.RPC_MULTICALL ?? "") === "1",
    ...(env.BLOCKSCOUT_API_KEY?.trim() ? { blockscoutApiKey: env.BLOCKSCOUT_API_KEY.trim() } : {}),
    rpcSource: rpc.source,
    configured,
    ocoModules: addrList(env.OCO_MODULES, "OCO_MODULES"),
    ...(nativeBalance !== zeroAddress ? { nativeBalance } : {}),
    admission,
    maxBodyBytes: num(env.MAX_BODY_BYTES, 256 * 1024, "MAX_BODY_BYTES"),
    rate: {
      ip: {
        capacity: num(env.RATE_LIMIT_IP_CAPACITY, 120, "RATE_LIMIT_IP_CAPACITY"),
        refillPerSecond: num(env.RATE_LIMIT_IP_REFILL, 3, "RATE_LIMIT_IP_REFILL"),
      },
      maker: {
        capacity: num(env.RATE_LIMIT_MAKER_CAPACITY, 120, "RATE_LIMIT_MAKER_CAPACITY"),
        refillPerSecond: num(env.RATE_LIMIT_MAKER_REFILL, 1, "RATE_LIMIT_MAKER_REFILL"),
      },
      maxKeys: num(env.RATE_LIMIT_MAX_KEYS, 100_000, "RATE_LIMIT_MAX_KEYS"),
      idleSeconds: 600,
    },
    alarmIntervalMs: 1000 * num(env.ALARM_INTERVAL_SECONDS, 20, "ALARM_INTERVAL_SECONDS"),
    maxLogRange: big(env.MAX_LOG_RANGE, 2_000n, "MAX_LOG_RANGE"),
    confirmations: big(env.CONFIRMATIONS, 2n, "CONFIRMATIONS"),
    ...(env.START_BLOCK && env.START_BLOCK.trim() ? { startBlock: big(env.START_BLOCK, 0n, "START_BLOCK") } : {}),
    initialLookback: big(env.INITIAL_LOOKBACK_BLOCKS, 2_880n, "INITIAL_LOOKBACK_BLOCKS"),
    revalidateSeconds: num(env.REVALIDATE_SECONDS, 300, "REVALIDATE_SECONDS"),
    revalidateNoLogsSeconds: Math.min(REVALIDATE_NO_LOGS_SECONDS, num(env.REVALIDATE_SECONDS, 300, "REVALIDATE_SECONDS")),
    maxRecheckPerAlarm: num(env.MAX_RECHECK_PER_ALARM, 500, "MAX_RECHECK_PER_ALARM"),
    tombstoneTtlSeconds: num(env.TOMBSTONE_TTL_SECONDS, 14 * 24 * 3600, "TOMBSTONE_TTL_SECONDS"),
    maxTombstones: num(env.MAX_TOMBSTONES, 20_000, "MAX_TOMBSTONES"),
    maxFills: num(env.MAX_FILLS, 50_000, "MAX_FILLS"),
    maxSoftCancels: 100_000,
    maxPendingSoftCancelsPerMaker: 1_024,
    maxBilled: 100_000,
    alarmBudgetMs: 1000 * num(env.ALARM_BUDGET_SECONDS, 240, "ALARM_BUDGET_SECONDS"),
    // 16 bisection calls and 60 s per sweep: with the 8 s transport timeout (and one
    // retry) a dead RPC costs one sweep about a minute, not (chunks + 64) × 16 s.
    verifier: { maxRecheckCalls: 16, maxSweepMs: 60_000 },
    ...(raffleId ? { raffleId } : {}),
    betaCapUsd: num(env.BETA_CAP_USD, BETA_CAP_USD_DEFAULT[chainId] ?? 0, "BETA_CAP_USD"),
  };
}
