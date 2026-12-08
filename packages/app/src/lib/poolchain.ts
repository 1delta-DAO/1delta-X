import { createPublicClient, http, type Address, type PublicClient } from "viem";

import type { ChainConfig } from "../config/chains";
import { pinnedToken, symbolOfAddress } from "../config/markets";
import type { PoolMeta } from "./oku";
import { getSqrtRatioAtTick, MAX_TICK, MIN_TICK, type PoolLiquidity, type RawTick } from "./univ3";

/**
 * A Uniswap-v3-style pool read straight from the chain: the book's fallback when the
 * indexer that normally serves it is down (2026-12-08: Oku's API answered every call with
 * "failed to connect to database oku_rootstock", for every chain, and every Oku-only
 * market showed no book and blocked its ticket).
 *
 * The book needs only the liquidity within its spread window (poolbook MAX_SPREAD, ±20 %),
 * so this reads that window and no more:
 *   1. `slot0`, `liquidity`, the block — and once per pool, the immutable token0 / token1 /
 *      fee / tickSpacing;
 *   2. the `tickBitmap` words covering ±{@link WINDOW_TICKS} around the current tick;
 *   3. `ticks(i)` for every initialized tick found there.
 * Three `eth_call`s, each one Multicall3 batch. The window is closed with two synthetic
 * edge ticks that carry the liquidity active at its lower edge in and back out, so the
 * ladder's running sum (univ3.buildLadder) is exact inside the window; both edges sit
 * past the spread cap, where the ladder cuts anyway.
 *
 * RPC BUDGET: the public node is shared by every visitor, so reads are cached per pool
 * for {@link CHAIN_POOL_TTL_MS} (a Rootstock block is ~30 s; the book polls every 12 s)
 * and concurrent requests for one pool share one read.
 */

/** ±ticks read around the current one: past ln(1.2)/ln(1.0001) ≈ 1,824 and ln(1/0.8)/ln(1.0001) ≈ 2,232. */
export const WINDOW_TICKS = 2_400;
/** How long one pool's on-chain liquidity is reused. */
export const CHAIN_POOL_TTL_MS = 60_000;

const POOL_ABI = [
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "token1", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "fee", stateMutability: "view", inputs: [], outputs: [{ type: "uint24" }] },
  { type: "function", name: "tickSpacing", stateMutability: "view", inputs: [], outputs: [{ type: "int24" }] },
  { type: "function", name: "liquidity", stateMutability: "view", inputs: [], outputs: [{ type: "uint128" }] },
  {
    type: "function",
    name: "slot0",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" },
      { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" },
      { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" },
    ],
  },
  { type: "function", name: "tickBitmap", stateMutability: "view", inputs: [{ type: "int16" }], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "ticks",
    stateMutability: "view",
    inputs: [{ type: "int24" }],
    outputs: [
      { name: "liquidityGross", type: "uint128" },
      { name: "liquidityNet", type: "int128" },
      { name: "feeGrowthOutside0X128", type: "uint256" },
      { name: "feeGrowthOutside1X128", type: "uint256" },
      { name: "tickCumulativeOutside", type: "int56" },
      { name: "secondsPerLiquidityOutsideX128", type: "uint160" },
      { name: "secondsOutside", type: "uint32" },
      { name: "initialized", type: "bool" },
    ],
  },
] as const;

const MULTICALL_ABI = [{ type: "function", name: "getBlockNumber", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const;

/** What `fetchPoolOnChain` needs from a client: viem's `multicall`. */
export type PoolReader = Pick<PublicClient, "multicall">;

interface Immutable {
  meta: PoolMeta;
  tickSpacing: number;
}

const immutables = new Map<string, Promise<Immutable>>();
const cache = new Map<string, { at: number; value: Promise<{ meta: PoolMeta; liquidity: PoolLiquidity }> }>();
const clients = new Map<number, PoolReader>();

/** The chain's public RPC, one client per chain, its Multicall3 from the chain definition. */
function readerFor(chain: ChainConfig): PoolReader {
  let c = clients.get(chain.chainId);
  if (!c) {
    const url = chain.chain.rpcUrls.default.http[0];
    if (!url) throw new Error(`no public RPC for chain ${chain.chainId}`);
    c = createPublicClient({ chain: chain.chain, transport: http(url, { retryCount: 1, timeout: 15_000 }) }) as PoolReader;
    clients.set(chain.chainId, c);
  }
  return c;
}

/** A token's ref from the pinned config (the identity a market signs against), else a short address. */
function tokenRef(chainId: number, address: Address) {
  const symbol = symbolOfAddress(chainId, address);
  const pinned = pinnedToken(chainId, symbol);
  if (!pinned) throw new Error(`pool token ${address} is not a pinned token`);
  return { address: pinned.address, symbol, name: symbol, decimals: pinned.decimals };
}

async function readImmutable(reader: PoolReader, chainId: number, pool: Address): Promise<Immutable> {
  const [t0, t1, fee, spacing] = await reader.multicall({
    allowFailure: false,
    contracts: (["token0", "token1", "fee", "tickSpacing"] as const).map((functionName) => ({ address: pool, abi: POOL_ABI, functionName })),
  });
  const spacingN = Number(spacing);
  if (!(spacingN > 0)) throw new Error(`pool ${pool}: bad tickSpacing ${spacing}`);
  return {
    meta: { pool, fee: Number(fee), token0: tokenRef(chainId, t0 as Address), token1: tokenRef(chainId, t1 as Address), tvlUsd: 0 },
    tickSpacing: spacingN,
  };
}

/** Initialized ticks (compressed × spacing) set in one bitmap word. */
export function ticksInWord(word: number, bits: bigint, spacing: number): number[] {
  const out: number[] = [];
  for (let b = 0; bits !== 0n && b < 256; b++, bits >>= 1n) if (bits & 1n) out.push((word * 256 + b) * spacing);
  return out;
}

/** Floor division for negative ticks, as the pool's `compress` does. */
function compress(tick: number, spacing: number): number {
  return Math.floor(tick / spacing);
}

/**
 * The window's ticks plus two edge ticks, in the {@link PoolLiquidity} shape the ladder
 * takes: the lower edge brings in what is active below the window (L − Σnet of the window's
 * ticks at or below the current one), the upper edge takes the running total back out.
 */
export function windowLiquidity(a: {
  block: number;
  currentTick: number;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  tickSpacing: number;
  decimals0: number;
  decimals1: number;
  ticks: Array<{ index: number; liquidityNet: bigint }>;
}): PoolLiquidity {
  const lo = Math.max(MIN_TICK, a.currentTick - WINDOW_TICKS);
  const hi = Math.min(MAX_TICK, a.currentTick + WINDOW_TICKS);
  const inside = a.ticks.filter((t) => t.index > lo && t.index < hi).sort((x, y) => x.index - y.index);
  const below = inside.filter((t) => t.index <= a.currentTick).reduce((s, t) => s + t.liquidityNet, 0n);
  const enter = a.liquidity - below;
  const total = inside.reduce((s, t) => s + t.liquidityNet, enter);
  const ticks: RawTick[] = [
    { index: lo, sqrtPrice: getSqrtRatioAtTick(lo), liquidityNet: enter },
    ...inside.map((t) => ({ index: t.index, sqrtPrice: getSqrtRatioAtTick(t.index), liquidityNet: t.liquidityNet })),
    { index: hi, sqrtPrice: getSqrtRatioAtTick(hi), liquidityNet: -total },
  ];
  return { block: a.block, currentTick: a.currentTick, tickSpacing: a.tickSpacing, sqrtPriceX96: a.sqrtPriceX96, decimals0: a.decimals0, decimals1: a.decimals1, ticks };
}

async function readPool(reader: PoolReader, chain: ChainConfig, pool: Address): Promise<{ meta: PoolMeta; liquidity: PoolLiquidity }> {
  const key = `${chain.chainId}:${pool.toLowerCase()}`;
  let imm = immutables.get(key);
  if (!imm) {
    imm = readImmutable(reader, chain.chainId, pool);
    immutables.set(key, imm);
    imm.catch(() => immutables.delete(key));
  }
  const { meta, tickSpacing } = await imm;
  const multicall3 = chain.chain.contracts?.multicall3?.address;
  if (!multicall3) throw new Error(`no Multicall3 on chain ${chain.chainId}`);

  // 1. Price, active liquidity, block.
  const [slot0, liquidity, block] = await reader.multicall({
    allowFailure: false,
    contracts: [
      { address: pool, abi: POOL_ABI, functionName: "slot0" },
      { address: pool, abi: POOL_ABI, functionName: "liquidity" },
      { address: multicall3, abi: MULTICALL_ABI, functionName: "getBlockNumber" },
    ],
  });
  const [sqrtPriceX96, tick] = slot0;
  const currentTick = Number(tick);

  // 2. The bitmap words of the window.
  const w0 = compress(currentTick - WINDOW_TICKS, tickSpacing) >> 8;
  const w1 = compress(currentTick + WINDOW_TICKS, tickSpacing) >> 8;
  const words: number[] = [];
  for (let w = w0; w <= w1; w++) words.push(w);
  const bitmaps = await reader.multicall({
    allowFailure: false,
    contracts: words.map((w) => ({ address: pool, abi: POOL_ABI, functionName: "tickBitmap" as const, args: [w] as const })),
  });
  const lo = currentTick - WINDOW_TICKS;
  const hi = currentTick + WINDOW_TICKS;
  const indices = words.flatMap((w, i) => ticksInWord(w, bitmaps[i] as bigint, tickSpacing)).filter((t) => t > lo && t < hi);

  // 3. Each initialized tick's net.
  const nets = indices.length
    ? await reader.multicall({
        allowFailure: false,
        contracts: indices.map((t) => ({ address: pool, abi: POOL_ABI, functionName: "ticks" as const, args: [t] as const })),
      })
    : [];
  const ticks = indices.map((index, i) => ({ index, liquidityNet: nets[i]![1] }));
  return {
    meta,
    liquidity: windowLiquidity({
      block: Number(block),
      currentTick,
      sqrtPriceX96,
      liquidity: liquidity as bigint,
      tickSpacing,
      decimals0: meta.token0.decimals,
      decimals1: meta.token1.decimals,
      ticks,
    }),
  };
}

/** One pool's identity and window liquidity from the chain, cached {@link CHAIN_POOL_TTL_MS}. */
export function fetchPoolOnChain(chain: ChainConfig, pool: Address, reader: PoolReader = readerFor(chain), now: number = Date.now()): Promise<{ meta: PoolMeta; liquidity: PoolLiquidity }> {
  const key = `${chain.chainId}:${pool.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CHAIN_POOL_TTL_MS) return hit.value;
  const value = readPool(reader, chain, pool);
  cache.set(key, { at: now, value });
  // A failed read is not cached: the next poll tries again.
  value.catch(() => {
    if (cache.get(key)?.value === value) cache.delete(key);
  });
  return value;
}

/** Only the identity (immutable), from the chain. */
export async function fetchPoolMetaOnChain(chain: ChainConfig, pool: Address, reader: PoolReader = readerFor(chain)): Promise<PoolMeta> {
  const key = `${chain.chainId}:${pool.toLowerCase()}`;
  let imm = immutables.get(key);
  if (!imm) {
    imm = readImmutable(reader, chain.chainId, pool);
    immutables.set(key, imm);
    imm.catch(() => immutables.delete(key));
  }
  return (await imm).meta;
}

/** Tests: forget every cached read. */
export function resetChainPoolCache(): void {
  immutables.clear();
  cache.clear();
}
