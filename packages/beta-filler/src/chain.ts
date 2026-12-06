import { orderComponents, packOrder, SETTLEMENT_LENS_ABI, type Order } from "@1delta-x/sdk";
import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  fallback,
  http,
  maxUint256,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import type { Config } from "./config";
import type { WalletMix } from "./policy";

export const MOC_CORE_ABI = [
  {
    type: "function",
    name: "redeemTP",
    stateMutability: "payable",
    inputs: [
      { name: "tp_", type: "address" },
      { name: "qTP_", type: "uint256" },
      { name: "qACmin_", type: "uint256" },
      { name: "recipient_", type: "address" },
      { name: "vendor_", type: "address" },
    ],
    outputs: [{ name: "operId", type: "uint256" }],
  },
  {
    type: "function",
    name: "mintTP",
    stateMutability: "payable",
    inputs: [
      { name: "tp_", type: "address" },
      { name: "qTP_", type: "uint256" },
      { name: "qACmax_", type: "uint256" },
      { name: "recipient_", type: "address" },
      { name: "vendor_", type: "address" },
    ],
    outputs: [{ name: "operId", type: "uint256" }],
  },
  {
    type: "function",
    name: "getPACtp",
    stateMutability: "view",
    inputs: [{ name: "tp_", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "liquidated", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "getTotalACavailable", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

export const MOC_QUEUE_ABI = [
  {
    type: "function",
    name: "getExecFee",
    stateMutability: "view",
    inputs: [{ name: "operType_", type: "uint8" }],
    outputs: [{ type: "uint256" }],
  },
  { type: "function", name: "firstOperId", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

/**
 * `RootstockInventorySolver` (packages/solvers/src/inventory, task 32 Part 1): the redeem
 * strategy's fills, its reads, and the `RedemptionInitiated` / `MintInitiated` events that carry the MoC opId.
 */
/** `RootstockInventorySolver.SwapLeg`. */
const swapLegComponents = [
  { name: "venue", type: "address" },
  { name: "tokenIn", type: "address" },
  { name: "amountIn", type: "uint256" },
  { name: "data", type: "bytes" },
] as const;

/**
 * The redeem solver v2 (`RootstockRedeemSolver`, task 34): one entry, `fill(fills, permits, op)`,
 * payable (the MoC exec fee). Every payout is drawn from the funder (this EOA) and swept back.
 */
export const REDEEM_V2_ABI = [
  {
    type: "function",
    name: "fill",
    stateMutability: "payable",
    inputs: [
      {
        name: "fills",
        type: "tuple[]",
        components: [
          { name: "order", type: "tuple", components: orderComponents },
          { name: "sig", type: "bytes" },
          { name: "fillAmountIn", type: "uint256" },
          { name: "maxSpent", type: "uint256" },
          { name: "kind", type: "uint8" },
          { name: "draw", type: "uint256" },
          { name: "swap", type: "tuple", components: swapLegComponents },
        ],
      },
      {
        name: "permits",
        type: "tuple[]",
        components: [
          { name: "token", type: "address" },
          { name: "owner", type: "address" },
          { name: "value", type: "uint256" },
          { name: "deadline", type: "uint256" },
          { name: "v", type: "uint8" },
          { name: "r", type: "bytes32" },
          { name: "s", type: "bytes32" },
        ],
      },
      {
        name: "op",
        type: "tuple",
        components: [
          { name: "kind", type: "uint8" },
          { name: "qTP", type: "uint256" },
          { name: "limit", type: "uint256" },
          { name: "draw", type: "uint256" },
        ],
      },
    ],
    outputs: [
      { name: "paid", type: "uint256[][]" },
      { name: "opId", type: "uint256" },
    ],
  },
  { type: "function", name: "sweepToFunder", stateMutability: "nonpayable", inputs: [{ name: "tokens", type: "address[]" }], outputs: [] },
  { type: "function", name: "funder", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "KIND_PLAIN", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;

export const INVENTORY_SOLVER_ABI = [
  {
    type: "function",
    name: "executeSwapFillAndRedeem",
    stateMutability: "nonpayable",
    inputs: [
      { name: "order", type: "tuple", components: orderComponents },
      { name: "sig", type: "bytes" },
      { name: "fillAmountIn", type: "uint256" },
      { name: "maxSpent", type: "uint256" },
      { name: "qACmin", type: "uint256" },
      { name: "swap", type: "tuple", components: swapLegComponents },
    ],
    outputs: [
      { name: "paid", type: "uint256[]" },
      { name: "opId", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "executeFillSwapAndRedeem",
    stateMutability: "nonpayable",
    inputs: [
      { name: "order", type: "tuple", components: orderComponents },
      { name: "sig", type: "bytes" },
      { name: "fillAmountIn", type: "uint256" },
      { name: "maxSpent", type: "uint256" },
      { name: "qACmin", type: "uint256" },
      { name: "fromFunder", type: "uint256" },
      { name: "swap", type: "tuple", components: swapLegComponents },
    ],
    outputs: [
      { name: "paid", type: "uint256[]" },
      { name: "opId", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "executeFillSwapAndMint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "order", type: "tuple", components: orderComponents },
      { name: "sig", type: "bytes" },
      { name: "fillAmountIn", type: "uint256" },
      { name: "maxSpent", type: "uint256" },
      { name: "qTP", type: "uint256" },
      { name: "fromFunder", type: "uint256" },
      { name: "swap", type: "tuple", components: swapLegComponents },
    ],
    outputs: [
      { name: "paid", type: "uint256[]" },
      { name: "opId", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "executeSwapFillAndMint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "order", type: "tuple", components: orderComponents },
      { name: "sig", type: "bytes" },
      { name: "fillAmountIn", type: "uint256" },
      { name: "maxSpent", type: "uint256" },
      { name: "qTP", type: "uint256" },
      { name: "swap", type: "tuple", components: swapLegComponents },
    ],
    outputs: [
      { name: "paid", type: "uint256[]" },
      { name: "opId", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "executeFillAndMint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "order", type: "tuple", components: orderComponents },
      { name: "sig", type: "bytes" },
      { name: "fillAmountIn", type: "uint256" },
      { name: "maxSpent", type: "uint256" },
      { name: "qTP", type: "uint256" },
    ],
    outputs: [
      { name: "paid", type: "uint256[]" },
      { name: "opId", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "executeFillAndRedeem",
    stateMutability: "nonpayable",
    inputs: [
      { name: "order", type: "tuple", components: orderComponents },
      { name: "sig", type: "bytes" },
      { name: "fillAmountIn", type: "uint256" },
      { name: "maxSpent", type: "uint256" },
      { name: "qACmin", type: "uint256" },
    ],
    outputs: [
      { name: "paid", type: "uint256[]" },
      { name: "opId", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "withdraw",
    stateMutability: "nonpayable",
    inputs: [
      { name: "token", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "to", type: "address" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "returnToFunder",
    stateMutability: "nonpayable",
    inputs: [
      { name: "token", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "funder", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "owedToFunder", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "operators", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "maxOutflowPerFill", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "fillMinRate", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "outflowBudget",
    stateMutability: "view",
    inputs: [{ type: "address" }],
    outputs: [
      { name: "start", type: "uint64" },
      { name: "used", type: "uint96" },
      { name: "limit", type: "uint96" },
    ],
  },
  {
    type: "event",
    name: "RedemptionInitiated",
    inputs: [
      { name: "opId", type: "uint256", indexed: true },
      { name: "qTP", type: "uint256", indexed: false },
      { name: "qACmin", type: "uint256", indexed: false },
      { name: "execFee", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "MintInitiated",
    inputs: [
      { name: "opId", type: "uint256", indexed: true },
      { name: "qTP", type: "uint256", indexed: false },
      { name: "qACmax", type: "uint256", indexed: false },
      { name: "execFee", type: "uint256", indexed: false },
    ],
  },
] as const;

/** `OperType` in the MoC queue: {none, mintTC, redeemTC, mintTP, redeemTP, …}. */
export const OPER_MINT_TP = 3;
export const OPER_REDEEM_TP = 4;

export const QUOTER_V2_ABI = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "fee", type: "uint24" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "quoteExactOutputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amount", type: "uint256" },
          { name: "fee", type: "uint24" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [
      { name: "amountIn", type: "uint256" },
      { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

/** SwapRouter02: `ExactInputSingleParams` / `ExactOutputSingleParams` have no deadline. */
export const SWAP_ROUTER02_ABI = [
  {
    type: "function",
    name: "exactOutputSingle",
    stateMutability: "payable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "recipient", type: "address" },
          { name: "amountOut", type: "uint256" },
          { name: "amountInMaximum", type: "uint256" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [{ name: "amountIn", type: "uint256" }],
  },
  {
    type: "function",
    name: "exactInputSingle",
    stateMutability: "payable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "fee", type: "uint24" },
          { name: "recipient", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "amountOutMinimum", type: "uint256" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }],
  },
] as const;

/**
 * What the filler needs from a chain: a public client for reads and simulation,
 * and a LOCAL account that signs legacy transactions itself (the signed bytes'
 * hash is recorded as pending BEFORE the broadcast — see guard.ts `broadcast`).
 */
export interface Chain {
  pub: PublicClient;
  account: LocalAccount;
  me: Address;
  chainId: number;
}

export interface ConnectOptions {
  /** Custom fetch for the RPC transport (the Worker counts subrequests through it). */
  fetchFn?: typeof fetch;
  /** Transport retries per call (viem's default 3; the Worker uses 1). */
  retryCount?: number;
}

/**
 * Which errors END a fallback walk instead of moving to the next endpoint: a revert is the
 * chain's answer, and every endpoint gives the same one. viem's default recognises only
 * Ethereum's "execution reverted"; RSKj says "VM Exception while processing transaction:
 * transaction reverted" (code -32015), so every Rootstock revert — a fill preview before
 * its auction, a quoter probe — walked the whole list, timeouts and 429s included, and the
 * error that surfaced was the LAST endpoint's, not the primary's (2026-12-06). User and
 * wallet rejections end it too, as in viem.
 */
export function fallbackShouldThrow(err: Error): boolean {
  const e = err as Error & { code?: unknown };
  if (e.code === -32015 || e.code === 4001 || e.code === -32003 || e.code === 5000) return true;
  return /VM Exception while processing transaction|execution reverted/i.test(e.message ?? "");
}

export function connect(cfg: Config, opts: ConnectOptions = {}): Chain {
  const chain = defineChain({
    id: cfg.chainId,
    name: cfg.chainId === 30 ? "Rootstock" : `chain-${cfg.chainId}`,
    nativeCurrency: { name: "RBTC", symbol: "RBTC", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
    // Multicall3 is deployed at its canonical address on Rootstock (code verified 2026-10-12).
    contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
  });
  const account = privateKeyToAccount(cfg.privateKey);
  const one = (url: string) =>
    http(url, {
      batch: false,
      timeout: cfg.rpcTimeoutMs,
      ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
      ...(opts.retryCount !== undefined ? { retryCount: opts.retryCount } : {}),
    });
  // Primary first; on an error or timeout the next endpoint answers (viem `fallback`,
  // unranked: the order is the operator's).
  const urls = [cfg.rpcUrl, ...(cfg.rpcFallbackUrls ?? []).filter((u) => u !== cfg.rpcUrl)];
  const transport = urls.length > 1 ? fallback(urls.map(one), { rank: false, shouldThrow: fallbackShouldThrow }) : one(cfg.rpcUrl);
  return {
    pub: createPublicClient({ chain, transport, ...(cfg.rpcMulticall ? { batch: { multicall: { wait: 16 } } } : {}) }) as PublicClient,
    account,
    me: account.address,
    chainId: cfg.chainId,
  };
}

export async function balanceOf(c: Chain, token: Address, who: Address = c.me): Promise<bigint> {
  return c.pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });
}

/** `token.allowance(owner, spender)` for any owner. */
export async function allowanceFrom(c: Chain, token: Address, owner: Address, spender: Address): Promise<bigint> {
  return c.pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
}

/** `token.allowance(me, spender)`. */
export async function allowanceOf(c: Chain, token: Address, spender: Address): Promise<bigint> {
  return c.pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [c.me, spender] });
}

/** How long one send-gas-price answer is reused (Rootstock's minimum gas price moves at most 1 % per ~30 s block). */
export const GAS_PRICE_TTL_MS = 10_000;

/** Where a send gas price came from. */
export type GasPriceSource = "minimumGasPrice" | "eth_gasPrice";

export interface SendGasPrice {
  wei: bigint;
  source: GasPriceSource;
  /** The latest block's `minimumGasPrice`, when it had one. */
  minWei?: bigint;
}

/** A JSON-RPC quantity (hex string, decimal string, number or bigint) → bigint; undefined when absent / malformed. */
export function quantity(v: unknown): bigint | undefined {
  try {
    if (typeof v === "bigint") return v;
    if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
    if (typeof v === "string" && /^(0x[0-9a-fA-F]+|\d+)$/.test(v.trim())) return BigInt(v.trim());
  } catch {
    // fall through
  }
  return undefined;
}

/**
 * The gas price every tx is SENT at — and so the price every profit gate and the gas
 * budget are priced at: ⌈latestBlock.minimumGasPrice × multBps / 10000⌉.
 *
 * Rootstock has no fee market (verified 2026-10-07 against rskj master 53c040f,
 * paths under rskj-core/src/main/java/, and RSKj/9.0.3 on public-node.rsk.co):
 *
 *  • each block header carries a miner-voted `minimumGasPrice` (RSKIP-09,
 *    https://github.com/rsksmart/RSKIPs/blob/master/IPs/RSKIP09.md) that may move at
 *    most ±1 % from its parent's (co/rsk/mine/BlockGasPriceRange.java,
 *    VARIATION_PERCENTAGE_RANGE = 1, enforced by co/rsk/validators/PrevMinGasPriceRule;
 *    miners clamp their target to it, co/rsk/mine/MinimumGasPriceCalculator);
 *  • every tx in a block must pay ≥ THAT block's minimum (TxsMinGasPriceRule); a
 *    node's pool admits a tx at ≥ its best block's minimum, with no buffer
 *    (TxValidatorMinimuGasPriceValidator); a MINING node evicts a pending tx that a
 *    risen minimum leaves behind (BlockToMineBuilder → MinerUtils, removePendingTransactions);
 *  • `eth_gasPrice` answers bestBlock.min × `rpc.minGasPriceMultiplier` (1.1) unless
 *    blocks run ≥ 90 % full (GasPriceTracker; EthereumImpl.getGasPrice);
 *  • live: 23,696,000 wei, flat since ~March 2025 (201 samples over 20k blocks, 53
 *    weekly samples over a year: no change); its last move (Dec 2024 – Mar 2025,
 *    59.24 → 23.70 Mwei) went in exact 1 % steps, both ways.
 *
 * So min × 1.03 (config.ts DEFAULT_GAS_PRICE_MIN_MULT_BPS) is admitted
 * everywhere and stays includable through two consecutive maximal rises after the
 * block read; 1.02 through one. A tx stranded by a longer rise is not repriced:
 * re-broadcast keeps the signed bytes, and the 15-minute drop rule (guard.ts) frees
 * the nonce — note rskj needs a +40 % bump to REPLACE a same-nonce tx still pooled
 * (`transaction.gasPriceBump`). `eth_gasPrice` (+10 %) would pay ~7 % more on every
 * fill to cover a rise that has not happened for 19 months.
 *
 * Fallback: `eth_gasPrice` when the latest block has no `minimumGasPrice` (anvil
 * forks, non-Rootstock chains) or the block read fails. viem's `getBlock` passes
 * fields it does not know through untouched (a hex string here).
 */
export async function readSendGasPrice(pub: Pick<PublicClient, "getGasPrice"> & Partial<Pick<PublicClient, "getBlock">>, multBps: bigint): Promise<SendGasPrice> {
  let minWei: bigint | undefined;
  if (pub.getBlock) {
    try {
      const block = (await pub.getBlock({ blockTag: "latest" })) as { minimumGasPrice?: unknown } | null;
      minWei = quantity(block?.minimumGasPrice);
    } catch {
      minWei = undefined; // an RPC hiccup: eth_gasPrice below (~7 % dearer, never cheaper than the minimum)
    }
  }
  if (minWei !== undefined && minWei > 0n) return { wei: (minWei * multBps + 9_999n) / 10_000n, source: "minimumGasPrice", minWei };
  return { wei: await pub.getGasPrice(), source: "eth_gasPrice" };
}

export interface SendGasPriceOptions {
  /** ⌈min × multBps / 10000⌉ (config `GAS_PRICE_MIN_MULT_BPS`). */
  multBps: bigint;
  ttlMs?: number;
  now?: () => number;
  /** Told which source priced the sends: on the first read and whenever it changes. */
  log?: (m: string) => void;
}

/**
 * The same chain with `getGasPrice` answering THE SEND PRICE ({@link readSendGasPrice})
 * from a short-lived cache. Every strategy, the rebalancer and `estimateAndBroadcast`
 * read the price through `chain.pub.getGasPrice()`, so the profit gates, the gas
 * budget, the lens previews and the signed tx all use this one figure. Every order of
 * a sweep used to ask `eth_gasPrice` again (197 of the 809 calls a resting-book soak
 * window cost); a failed read is not cached.
 */
export function withSendGasPrice(c: Chain, o: SendGasPriceOptions): Chain {
  const ttlMs = o.ttlMs ?? GAS_PRICE_TTL_MS;
  const now = o.now ?? Date.now;
  const inner = c.pub;
  let hit: { at: number; price: Promise<bigint> } | undefined;
  let lastSource: GasPriceSource | undefined;
  const getGasPrice = (): Promise<bigint> => {
    const t = now();
    if (!hit || t - hit.at >= ttlMs || t < hit.at) {
      const price = readSendGasPrice(inner, o.multBps).then((r) => {
        if (r.source !== lastSource) {
          lastSource = r.source;
          o.log?.(
            r.source === "minimumGasPrice"
              ? `gas price: sending at latest block minimumGasPrice ${r.minWei} × ${o.multBps} bps = ${r.wei} wei`
              : `gas price: the latest block has no minimumGasPrice — sending at eth_gasPrice (${r.wei} wei)`,
          );
        }
        return r.wei;
      });
      const entry = { at: t, price };
      hit = entry;
      price.catch(() => {
        if (hit === entry) hit = undefined;
      });
    }
    return hit.price;
  };
  const pub = new Proxy(inner, {
    get: (target, key, receiver) => (key === "getGasPrice" ? getGasPrice : Reflect.get(target, key, receiver)),
  });
  return { ...c, pub };
}

/**
 * The `eth_call` gas price for a lens preview. A priority auction prices off
 * `tx.gasprice − basefee` and a gas-bump order off the basefee, so a preview quoted
 * at the default gas price (0) is the NO-BID tick, not the one the fill will see
 * (review 2026-10-05 §4). Pass the gas price the fill will be SENT with. viem's
 * `readContract` forwards it to `eth_call` at runtime but does not declare it, hence
 * the spread.
 */
function atGasPrice(gasPrice: bigint | undefined): object {
  return gasPrice === undefined ? {} : { gasPrice };
}

/** The latest block a preview is priced at: its number and timestamp (unix seconds). */
export interface Head {
  number: bigint;
  timestamp: bigint;
}

/**
 * The latest block's number and timestamp, or `undefined` when the node gives none
 * (no `getBlock`, a failed read, a field missing): the caller then falls back to the
 * wall clock. A lens preview read at "latest" is priced at THIS block's timestamp,
 * which on Rootstock runs up to one block (~30 s) behind the wall clock. Read BEFORE
 * the preview, it is the preview's block or an older one: a block mined in between
 * only makes a timestamp gate err towards "still decaying" (the live patch), which
 * pays the live owed and so can never overpay.
 */
export async function readHead(pub: Partial<Pick<PublicClient, "getBlock">>): Promise<Head | undefined> {
  if (!pub.getBlock) return undefined;
  try {
    const b = (await pub.getBlock({ blockTag: "latest" })) as { number?: unknown; timestamp?: unknown } | null;
    const number = quantity(b?.number);
    const timestamp = quantity(b?.timestamp);
    return number !== undefined && timestamp !== undefined && timestamp > 0n ? { number, timestamp } : undefined;
  } catch {
    return undefined;
  }
}

export async function previewFill(
  c: Chain,
  lens: Address,
  order: Order,
  fillAmount: bigint,
  /** Who Settlement will see as `msg.sender`: our EOA (inventory) or the solver contract (route). */
  filler: Address = c.me,
  /** The gas price the fill will be sent with — see {@link atGasPrice}. */
  gasPrice?: bigint,
): Promise<{ delta: bigint; received: readonly bigint[]; paid: readonly bigint[] }> {
  const [delta, received, paid] = (await c.pub.readContract({
    address: lens,
    abi: SETTLEMENT_LENS_ABI,
    functionName: "previewFill",
    args: [packOrder(order) as never, fillAmount, filler, "0x"],
    ...atGasPrice(gasPrice),
  })) as readonly [bigint, readonly bigint[], readonly bigint[]];
  return { delta, received, paid };
}

export async function previewBump(
  c: Chain,
  lens: Address,
  order: Order,
  filler: Address = c.me,
  /** The gas price the fill will be sent with — see {@link atGasPrice}. */
  gasPrice?: bigint,
): Promise<bigint> {
  return (await c.pub.readContract({
    address: lens,
    abi: SETTLEMENT_LENS_ABI,
    functionName: "previewBump",
    args: [packOrder(order) as never, filler, "0x"],
    ...atGasPrice(gasPrice),
  })) as bigint;
}

/** RIF out of the MoC for `qTP` USDRIF at the oracle price, before the MoC fee. */
export async function rifForUsdrif(c: Chain, cfg: Config, qTP: bigint): Promise<bigint> {
  const pACtp = await c.pub.readContract({
    address: cfg.moc.core,
    abi: MOC_CORE_ABI,
    functionName: "getPACtp",
    args: [cfg.tokens.usdrif],
  });
  if (pACtp === 0n) throw new Error("MoC getPACtp returned 0");
  return (qTP * 10n ** 18n) / pACtp;
}

/** MoC's oracle price: USDRIF (18 dec) per RIF, 1e18-scaled. */
export async function mocPACtp(c: Chain, cfg: Config): Promise<bigint> {
  const pACtp = await c.pub.readContract({ address: cfg.moc.core, abi: MOC_CORE_ABI, functionName: "getPACtp", args: [cfg.tokens.usdrif] });
  if (pACtp === 0n) throw new Error("MoC getPACtp returned 0");
  return pACtp;
}

/**
 * Whether MoC can redeem USDRIF for `rif` RIF now — the rail's replacement leg. Not
 * paused, not liquidated, and its reserve holds well over `rif` (×10: other redemptions
 * may queue ahead of ours). Redeeming TP only raises MoC's coverage, so coverage is no
 * limit on it (2026-10-14: 304.9M RIF available, coverage 10.97 vs threshold 2).
 */
export async function mocRedeemBlocker(c: Chain, cfg: Config, rif: bigint): Promise<string | undefined> {
  const read = (functionName: "paused" | "liquidated" | "getTotalACavailable") => c.pub.readContract({ address: cfg.moc.core, abi: MOC_CORE_ABI, functionName });
  const [paused, liquidated, available] = (await Promise.all([read("paused"), read("liquidated"), read("getTotalACavailable")])) as [boolean, boolean, bigint];
  if (paused) return "MoC is paused";
  if (liquidated) return "MoC is liquidated";
  if (available < rif * 10n) return `MoC holds ${available} RIF, too little to redeem ${rif} safely`;
  return undefined;
}

/** Why MoC cannot take a `mintTP` now (paused / liquidated), or `undefined`. */
export async function mocMintBlocker(c: Chain, cfg: Config): Promise<string | undefined> {
  const read = (functionName: "paused" | "liquidated") => c.pub.readContract({ address: cfg.moc.core, abi: MOC_CORE_ABI, functionName });
  const [paused, liquidated] = (await Promise.all([read("paused"), read("liquidated")])) as [boolean, boolean];
  if (paused) return "MoC is paused";
  if (liquidated) return "MoC is liquidated";
  return undefined;
}

/** USDRIF out of the 0.05 % USDRIF/USDT0 pool for `amountIn` USDT0 (the RIF rail's refill leg), quoted live. */
export async function quoteUsdt0ToUsdrif(c: Chain, cfg: Config, amountIn: bigint): Promise<bigint> {
  if (amountIn === 0n) return 0n;
  const { result } = await c.pub.simulateContract({
    address: cfg.uniswap.quoter,
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn: cfg.tokens.usdt0, tokenOut: cfg.tokens.usdrif, amountIn, fee: cfg.uniswap.usdrifUsdt0Fee, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}

/** USDT0 out of the 0.05 % pool for `amountIn` USDRIF (the rail's exit leg), quoted live. */
export async function quoteUsdrifToUsdt0(c: Chain, cfg: Config, amountIn: bigint): Promise<bigint> {
  if (amountIn === 0n) return 0n;
  const { result } = await c.pub.simulateContract({
    address: cfg.uniswap.quoter,
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn: cfg.tokens.usdrif, tokenOut: cfg.tokens.usdt0, amountIn, fee: cfg.uniswap.usdrifUsdt0Fee, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}

/**
 * The wallet's USDT0 / USDRIF / RIF and MoC's oracle, for the RIF band (policy.ts `rifBand`).
 * With the redeem strategy on (`REDEEM_SOLVER`, ./redeem.ts) the solver's RIF and USDT0 are
 * read too (`extRif` / `extUsdt0`): the redemptions deliver their RIF THERE, so a band that
 * saw only the EOA would buy RIF the operator already holds and never drain it (task 32 B.4).
 * They count in the band's value, never as the EOA's spendable float.
 */
/**
 * The RIF the redeem solver's QUEUED redemptions will deliver (their `qACmin`), as the redeem
 * strategy tracks them. v2 (task 34) pays a RIF buy out of this EOA and the refill lands on the
 * solver only when MoC executes: until then the RIF is the operator's but in no balance, and the
 * band would read a refill it does not need. The engine registers its redeem strategy here.
 */
let pendingSolverRif: (() => bigint) | undefined;
export function setPendingSolverRif(fn: (() => bigint) | undefined): void {
  pendingSolverRif = fn;
}

export async function walletMix(c: Chain, cfg: Config): Promise<WalletMix> {
  const solver = cfg.redeem?.solver;
  const [usdt0, usdrif, rif, pACtp, solverRif, extUsdt0, owedRif] = await Promise.all([
    balanceOf(c, cfg.tokens.usdt0),
    balanceOf(c, cfg.tokens.usdrif),
    balanceOf(c, cfg.tokens.rif),
    mocPACtp(c, cfg),
    solver ? balanceOf(c, cfg.tokens.rif, solver) : 0n,
    solver ? balanceOf(c, cfg.tokens.usdt0, solver) : 0n,
    solver ? (c.pub.readContract({ address: solver, abi: INVENTORY_SOLVER_ABI, functionName: "owedToFunder", args: [c.me, cfg.tokens.rif] }) as Promise<bigint>).catch(() => 0n) : 0n,
  ]);
  // RIF the EOA LENT the solver is still the operator's while its redemption waits in MoC's
  // queue (the solver holds 0 RIF then): without it a RIF buy looked like the band falling
  // below LOW and triggered a refill (2026-12-03: a 12.33 USDRIF redeem, ~$0.78, after the
  // first redemption-backed fill). Once the redemption lands, the solver's balance covers it.
  const pending = pendingSolverRif?.() ?? 0n;
  const extRif = (solverRif > owedRif ? solverRif : owedRif) + pending;
  return { usdt0, usdrif, rif, pACtp, ...(solver ? { extRif, extUsdt0 } : {}) };
}

/** USDT0 the 0.05 % pool wants for exactly `amountOut` USDRIF, quoted live. */
export async function quoteUsdt0ForUsdrif(c: Chain, cfg: Config, amountOut: bigint): Promise<bigint> {
  if (amountOut === 0n) return 0n;
  const { result } = await c.pub.simulateContract({
    address: cfg.uniswap.quoter,
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactOutputSingle",
    args: [{ tokenIn: cfg.tokens.usdt0, tokenOut: cfg.tokens.usdrif, amount: amountOut, fee: cfg.uniswap.usdrifUsdt0Fee, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}

/** Exact-output quote on ONE pool (`fee` tier, the default venue's QuoterV2): the `tokenIn` needed for `amountOut`. */
export async function quoteSingleOut(c: Chain, cfg: Config, tokenIn: Address, tokenOut: Address, fee: number, amountOut: bigint): Promise<bigint> {
  if (amountOut === 0n) return 0n;
  const { result } = await c.pub.simulateContract({
    address: cfg.uniswap.quoter,
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactOutputSingle",
    args: [{ tokenIn, tokenOut, amount: amountOut, fee, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}

/** Exact-input quote on ONE pool (`fee` tier, the default venue's QuoterV2) — the spot rebalancer's swap. */
export async function quoteSingle(c: Chain, cfg: Config, tokenIn: Address, tokenOut: Address, fee: number, amountIn: bigint): Promise<bigint> {
  if (amountIn === 0n) return 0n;
  const { result } = await c.pub.simulateContract({
    address: cfg.uniswap.quoter,
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}

/** USDT0 out of the RIF/USDT0 pool for `amountIn` RIF, quoted live. */
export async function quoteRifToUsdt0(c: Chain, cfg: Config, amountIn: bigint): Promise<bigint> {
  if (amountIn === 0n) return 0n;
  const { result } = await c.pub.simulateContract({
    address: cfg.uniswap.quoter,
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactInputSingle",
    args: [
      {
        tokenIn: cfg.tokens.rif,
        tokenOut: cfg.tokens.usdt0,
        amountIn,
        fee: cfg.uniswap.rifUsdt0Fee,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });
  return result[0];
}

/** USDT0 out for `amountIn` WRBTC on the WRBTC/USDT0 pool (fee `fee`), quoted live. */
export async function quoteWrbtcToUsdt0(c: Chain, cfg: Config, amountIn: bigint, fee = 3000): Promise<bigint> {
  if (amountIn === 0n) return 0n;
  const { result } = await c.pub.simulateContract({
    address: cfg.uniswap.quoter,
    abi: QUOTER_V2_ABI,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn: cfg.wrbtc, tokenOut: cfg.tokens.usdt0, amountIn, fee, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}

/**
 * Spenders the operator EOA approves for the MAXIMUM, once, instead of per action
 * (2026-10-19). Each pulls ONLY from its own caller, inside a transaction that caller
 * sends — so an approval of ours is spendable by our own transactions alone — and each
 * is immutable (no proxy: verified on chain 30, the EIP-1967 implementation slot is
 * empty and the runtime is the contract itself):
 *   • Settlement — `_deliverOutputs` pulls output legs from `ctx.filler == msg.sender`;
 *   • SwapRouter02 — the payer of every swap is `msg.sender`;
 *   • Money on Chain's core — `redeemTP` / `mintTP` pull from (and pay) `msg.sender`.
 *     It is an UPGRADEABLE proxy (its governance can change the code); the operator
 *     accepts that trust (2026-10-19: "we can consider Money on Chain safe") — the rail
 *     already depends on it for every redemption.
 * The per-action approvals they replace churned: a refill approved 239.29 → reset →
 * 239.81 → reset → 240.06 USD₮0 (USD₮0 refuses non-zero → non-zero) before its one swap,
 * ~170k gas (2026-10-14). The AggregatorFillSolver contract approves nothing at all
 * (it pays pools in their callbacks; aggregator routes run in its sandbox).
 */
export function maxApprovalSpender(cfg: Pick<Config, "settlement" | "uniswap" | "moc">, spender: Address): boolean {
  const s = spender.toLowerCase();
  return s === cfg.settlement.toLowerCase() || s === cfg.uniswap.router.toLowerCase() || s === cfg.moc.core.toLowerCase();
}

/**
 * The approval tx (if any) that lets `spender` pull at least `needed` of `token`
 * from us: a bounded `target`, or the maximum for a {@link maxApprovalSpender}
 * (`unlimited`; any other spender is refused an unlimited amount). A token that
 * refuses a non-zero → non-zero change is first reset to 0 — as its OWN tx (`reset`),
 * so the caller sends one transaction per tick and comes back for the second.
 */
export async function allowanceCall(
  c: Chain,
  token: Address,
  spender: Address,
  needed: bigint,
  target: bigint,
  /** The allowance already read by the caller (saves the read). */
  known?: bigint,
  /** Approve the maximum: only for a {@link maxApprovalSpender}. */
  unlimited = false,
): Promise<{ data: Hex; amount: bigint; reset: boolean } | undefined> {
  const current = known ?? (await allowanceOf(c, token, spender));
  if (current >= needed) return undefined;
  const amount = unlimited ? maxUint256 : target > needed ? target : needed;
  if (amount === maxUint256 && !unlimited) throw new Error("refusing an unlimited approval");
  if (current > 0n) return { data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, 0n] }), amount: 0n, reset: true };
  return { data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }), amount, reset: false };
}
