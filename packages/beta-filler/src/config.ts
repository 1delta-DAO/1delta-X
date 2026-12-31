import { MAX_POOL_HOPS, nativeBalanceOf } from "@1delta-x/sdk";
import { DEFAULT_TOTAL_FILL_CAP_USD } from "./totalCap";
import { getAddress, isAddress, type Address, type Hex } from "viem";

import { NORDSTERN_EXECUTOR_ROOTSTOCK, NORDSTERN_GUARD_ROOTSTOCK, type NordsternConfig } from "./nordstern";
import { SUSHI_RED_SNWAPPER_ROOTSTOCK, SUSHI_SNWAP_EXECUTOR_ROOTSTOCK, type SushiConfig } from "./sushi";
import { SWAPTOX_EXECUTOR_ROOTSTOCK, SWAPTOX_MAX_LARGE_TIMEOUT_MS, SWAPTOX_MAX_TIMEOUT_MS, SWAPTOX_ROUTER_ROOTSTOCK, type SwaptoxConfig } from "./swaptox";
import type { IndexerConfig } from "./poolIndexers";

/** Rootstock mainnet addresses (chain 30). Verified on-chain — see the repo's MoC notes. */
export const ROOTSTOCK = {
  chainId: 30,
  rpcUrl: "https://public-node.rsk.co",
  usdrif: "0x3A15461d8aE0F0Fb5Fa2629e9DA7D66A794a6e37",
  usdt0: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736",
  rif: "0x2AcC95758f8b5F583470ba265EB685a8F45fC9D5",
  mocCore: "0xA27024Ed70035E46dba712609fc2Afa1c97aA36A",
  mocQueue: "0x47f5014115d3bb29B20b5168Ee75050D6f8c3Bf1",
  /** Oku Uniswap v3 SwapRouter02 — `ExactInputSingleParams` has NO deadline field. */
  swapRouter: "0x0B14ff67f0014046b4b99057Aec4509640b3947A",
  quoterV2: "0xb51727c996C68E60F598A923a5006853cd2fEB31",
  /**
   * SushiSwap v3 QuoterV2 (factory 0x46B3…202e = the solver's pool venue 1). Found via
   * Blockscout (created by the factory's deployer 0x69ae…6327, 2024-05-21) and verified
   * by eth_call 2026-10-12: `factory()` = 0x46B3…202e; quoteExactInputSingle(WRBTC →
   * USD₮0, 0.001, fee 3000) = 82.965332 USD₮0 on pool 0x6d77…Fd71.
   */
  sushiV3Quoter: "0xE43ca1deE3f0fC1e2df73A0745674545f11A59f5",
  /** RIF/USDT0 0.3% pool fee tier. */
  rifUsdt0Fee: 3000,
  /** USDRIF/USDT0 0.05% pool fee tier (0xd845…19d6) — the RIF rail's refill leg. */
  usdrifUsdt0Fee: 500,
  wrbtc: "0x542fDA317318eBF1d3DEAf76E0b632741A7e677d",
  weth: "0x2F6F07CDcf3588944Bf4C42aC74ff24bF56e7590",
  /** USDT 0xaf36… (ERC-2612) — pools vs WRBTC and RIF (2026-10-12). */
  usdt: "0xAf368c91793CB22739386DFCbBb2F1A9e4bCBeBf",
  /** USDC.e (Stargate, ERC-2612) — a 0.01 % pool vs USD₮0 (2026-10-12). */
  usdce: "0x74c9f2b00581F1B11AA7ff05aa9F608B7389De67",
  /** RIFPro (Money on Chain) — pools vs RIF on both venues (2026-10-12). */
  rifp: "0xf4d27c56595Ed59B66cC7F03CFF5193e4bd74a61",
  /** Money on Chain's DOC — a hub with live USD₮0 pools on both venues (verified 2026-10-12). */
  doc: "0xe700691dA7b9851F2F35f8b8182c69c53CcaD9Db",
  /** Money on Chain's MOC — pools vs WRBTC and DOC on Oku (app markets since 2026-12-04). */
  moc: "0x9AC7fE28967B30E3A4e6e03286d715b42B453D10",
  /**
   * NativeUnwrapModule (task 28, deployed 2026-10-14, verified): the MAKE item that turns
   * an order's WRBTC output leg into raw RBTC for the maker, inside the fill.
   */
  nativeUnwrap: "0xB6107a1DEa7Ae04129aBc27ce607249049f3C735",
  /** Multicall3 (canonical address; code verified on chain 30 2026-10-12). */
  multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
} as const satisfies Record<string, string | number>;

/** Venue indices of the solver's pool allowlist as `DeployAggregatorFill.s.sol` deploys it on Rootstock (SDK `ROOTSTOCK_POOL_VENUES`). */
export const VENUE_OKU = 0;
export const VENUE_SUSHI_V3 = 1;

/**
 * The pools the route strategy quotes locally and swaps on DIRECTLY (a pool plan,
 * `RoutePlan.router = POOL_ROUTE`: the solver pays the pool in its swap callback — no
 * sandbox, no router). Venue 0 = the Uniswap v3 (Oku) pools of the app's Rootstock
 * markets (packages/app/src/config/markets.ts); venue 1 = SushiSwap v3's WRBTC/USD₮0
 * pool, quoted only while SUSHI_V3_QUOTER is set. Sushi's aggregated liquidity is
 * reached through the Sushi API source instead (`SUSHI_ENABLED`, pull orders only).
 */
export const ROOTSTOCK_POOLS: readonly RoutePool[] = [
  { market: "rsk-30-wrbtc-usd0", tokenA: ROOTSTOCK.wrbtc, tokenB: ROOTSTOCK.usdt0, fee: 3000, venue: VENUE_OKU, pool: "0xaef6fabf3b0c9e5f9d6d5170afc703a633479bbd" },
  { market: "rsk-30-weth-wrbtc", tokenA: ROOTSTOCK.weth, tokenB: ROOTSTOCK.wrbtc, fee: 3000, venue: VENUE_OKU, pool: "0x7717364fa619fc22a8f8eae124e79a1b9a2cf3e6" },
  { market: "rsk-30-usdrif-usd0", tokenA: ROOTSTOCK.usdrif, tokenB: ROOTSTOCK.usdt0, fee: 500, venue: VENUE_OKU, pool: "0xd845702af381f0405661747a6a20bde0401a19d6" },
  { tokenA: ROOTSTOCK.wrbtc, tokenB: ROOTSTOCK.usdt0, fee: 3000, venue: VENUE_SUSHI_V3, pool: "0x6d778c369cb386d50f4ee676c5c264374c52fd71" },
  // RIF markets (2026-10-12; getPool on both factories, the deepest tier each — ~$85k
  // Oku RIF/USD₮0 0.3 %, ~$35k Oku + ~$58k Sushi RIF/WRBTC 0.3 %).
  { market: "rsk-30-rif-usd0", tokenA: ROOTSTOCK.rif, tokenB: ROOTSTOCK.usdt0, fee: 3000, venue: VENUE_OKU, pool: "0x57079b2d3071eb06cce6dbafb9b0306bcc49b020" },
  { market: "rsk-30-rif-wrbtc", tokenA: ROOTSTOCK.rif, tokenB: ROOTSTOCK.wrbtc, fee: 3000, venue: VENUE_OKU, pool: "0xfba1ca3f3f5eafa65c2a535a54fe11f1c3a5f416" },
  { tokenA: ROOTSTOCK.rif, tokenB: ROOTSTOCK.wrbtc, fee: 3000, venue: VENUE_SUSHI_V3, pool: "0x7a110977b642b64ddde6c6d2d4d370ad48993a74" },
  // Money on Chain markets (2026-12-04; token0/token1/fee/factory read back, QuoterV2 at
  // $10/$1k/$5k each way — DOC/USD₮0 ~1 bps, MOC pools ~80–110 bps at $1k).
  { market: "rsk-30-doc-usd0", tokenA: ROOTSTOCK.doc, tokenB: ROOTSTOCK.usdt0, fee: 3000, venue: VENUE_OKU, pool: "0x92f29ba3ef9f2ee02d4b3d0efa25f16972963bfa" },
  { tokenA: ROOTSTOCK.doc, tokenB: ROOTSTOCK.usdt0, fee: 3000, venue: VENUE_SUSHI_V3, pool: "0x2d934b965dacbc92e50e806699ecf54d3eb5132c" },
  { market: "rsk-30-moc-wrbtc", tokenA: ROOTSTOCK.moc, tokenB: ROOTSTOCK.wrbtc, fee: 3000, venue: VENUE_OKU, pool: "0xbe092d38045ef7f9cdc5014278a4239e896bf5ca" },
  { market: "rsk-30-moc-doc", tokenA: ROOTSTOCK.moc, tokenB: ROOTSTOCK.doc, fee: 3000, venue: VENUE_OKU, pool: "0x7cea64466aedf4d3471b13306c9cad457073713b" },
];

/**
 * SYNTHETIC app markets (docs/synthetic-pairs.md): pairs with no pool of their own,
 * quoted and filled as multi-hop routes. Listed only so `POST /quote` knows their
 * `marketId`; the route itself comes from ROOTSTOCK_PATHS / discovery.
 */
export const ROOTSTOCK_SYNTHETIC_MARKETS: readonly { market: string; base: Address; quote: Address }[] = [
  { market: "rsk-30-wrbtc-usdrif", base: ROOTSTOCK.wrbtc, quote: ROOTSTOCK.usdrif },
];

/**
 * Default multi-hop paths (swap order; each is usable in either direction).
 * USDRIF → USDT0 → WRBTC is what prices gas for a USDRIF-output fill; it also lets
 * the route strategy take a USDRIF↔WRBTC order should one appear.
 */
export const ROOTSTOCK_PATHS = `${ROOTSTOCK.usdrif}>500>${ROOTSTOCK.usdt0}>3000>${ROOTSTOCK.wrbtc}`;

/** One Uniswap-v3-style pool, by its two tokens, fee tier (hundredths of a bip) and venue. */
export interface RoutePool {
  market?: string;
  tokenA: Address | string;
  tokenB: Address | string;
  fee: number;
  /**
   * Index into the solver's pool-venue allowlist (`poolVenue(i)`): 0 = Uniswap v3
   * (Oku), 1 = SushiSwap v3 on Rootstock. Unset = 0. The pool is quoted on that
   * venue's QuoterV2 and swapped on the pool the solver derives for it.
   */
  venue?: number;
  pool?: string;
}

/**
 * A multi-hop path in swap order: `tokens[0] →fees[0]→ tokens[1] → …`. Each hop
 * swaps on its OWN venue (`venues[i]`, the solver encodes one per hop); a path whose
 * hops share one venue may instead (or also) carry `venue` — the pre-2026-10-12 shape.
 * Read it through `pathVenues` (./poolGraph.ts).
 */
export interface RoutePath {
  tokens: Address[];
  fees: number[];
  /** The venue every hop swaps on (see {@link RoutePool.venue}); unset = 0. Ignored when `venues` is set. */
  venue?: number;
  /** One venue per hop (mixed-venue paths). */
  venues?: number[];
}

/**
 * Automatic pool routing (./poolGraph.ts): discover the pools between the route
 * tokens and the hubs on every routable venue, enumerate multi-hop / mixed-venue
 * paths, and quote the best few.
 */
export interface DiscoveryConfig {
  /** `ROUTE_DISCOVERY` (default on). Off = only ROUTE_POOLS / ROUTE_PATHS, as before. */
  enabled: boolean;
  /** `ROUTE_FEE_TIERS` (default 100,500,3000,10000). */
  feeTiers: number[];
  /** `ROUTE_MIN_LIQUIDITY`: a pool's in-range `liquidity()` must reach this (default 1 = nonzero). */
  minLiquidity: bigint;
  /** `ROUTE_DISCOVERY_SECONDS` × 1000: re-read the graph this often (default 3600 s). */
  refreshMs: number;
  /**
   * `ROUTE_HUB_TOKENS`: the only tokens a path may pass THROUGH (never an order's
   * endpoints — those stay ROUTE_TOKENS). Rootstock default: WRBTC, USD₮0, RIF, DOC —
   * the tokens with liquid pools to more than one other token (2026-10-12).
   */
  hubTokens: Address[];
  /** `MULTICALL3` (Rootstock default: the canonical 0xcA11…CA11; "" = none: one `eth_call` per read). */
  multicall?: Address;
  /**
   * `ROUTE_DISCOVERY_SOURCE`: `rpc` (factory.getPool probe, the default) or `indexers`
   * (Oku API + Sushi subgraph, ./poolIndexers.ts — TVL-filtered, CREATE2-verified, and
   * the RPC probe as the fallback when an indexer fails).
   */
  source: "rpc" | "indexers";
  indexers: IndexerConfig;
}

/** The "route" strategy: fills through `AggregatorFillSolver.executeFill` from the operator EOA. */
export interface RouteConfig {
  /** The deployed, operator-gated AggregatorFillSolver (msg.sender to Settlement). */
  solver: Address;
  /**
   * `AGGREGATOR_SOLVER_LEGACY` (comma list, default none): earlier solver instances this
   * filler still operates. Each gets its own route strategy that takes ONLY orders naming
   * it as `exclusiveFiller` — a DIRECT order signed for it, or a pull order inside its
   * window — so orders signed before a solver migration keep filling until they expire,
   * while everything else goes to `solver`. See {@link legacyRouteConfig}.
   */
  legacySolvers: Address[];
  /** Set only on a {@link legacyRouteConfig}: take only orders whose `exclusiveFiller` is `solver`. */
  onlyNamed?: boolean;
  pools: RoutePool[];
  paths: RoutePath[];
  /**
   * The QuoterV2 of each pool venue, by venue index: `[0]` = QUOTER_V2 (Oku), `[1]` =
   * SUSHI_V3_QUOTER (unset = venue-1 pools and paths are never quoted, so never
   * routed). Start-up checks each quoter's `factory()` against the solver's
   * `poolVenue(i)` — a quote must price the very pool the plan swaps on.
   */
  venueQuoters: (Address | undefined)[];
  /** Haircut on the live quote before the profitability test, bps. */
  slippageBps: bigint;
  /**
   * The haircut for a stable pair (both tokens in {@link usdTokens}). The quote is
   * read on the block we simulate on and the plan's on-chain floor bounds the
   * output, so the haircut only buys protection against a move before inclusion —
   * which a $1/$1 pool barely has. A miss costs a revert's gas, never principal.
   */
  stableSlippageBps: bigint;
  /**
   * `eth_estimateGas` units assumed for an executeFill through the SANDBOX (an API
   * route) before the simulation's own estimate — the floor of the estimate the plan
   * is priced at: the sent plan is priced at max(this, simulated) × r (the learned
   * receipt ratio, gasRatio.ts) and sent with gas limit max(that, simulated × 1.25).
   * A pool plan assumes this − `SANDBOX_ROUTE_OVERHEAD_GAS` (route.ts `planGasEstimate`).
   */
  gasEstimate: bigint;
  /** Refuse any route fill whose priced gas limit exceeds this (gas units). */
  maxGas: bigint;
  /**
   * Route candidates must have BOTH tokens in this allowlist — with Sushi on, any
   * pair would otherwise pass classification (and cost an API call each sweep).
   */
  routeTokens: Address[];
  /** Extra profit required on top of gas, in RBTC wei (converted like the gas). */
  minProfitWei: bigint;
  /** Fallback RBTC price (USD, 18-dec fixed) when no pool path prices RBTC in the output token. */
  rbtcUsd?: bigint;
  /** Pool discovery and multi-hop enumeration (./poolGraph.ts). */
  discovery: DiscoveryConfig;
  /** `ROUTE_MAX_HOPS`: longest enumerated pool path (default 3, ≤ the solver's MAX_POOL_HOPS = 4). */
  maxHops: number;
  /** `ROUTE_MAX_CANDIDATES`: pool paths quoted per fill / quote, best estimated first (default 5). */
  maxCandidates: number;
  /** Tokens worth $1: the {@link rbtcUsd} fallback, and the pairs {@link stableSlippageBps} applies to. */
  usdTokens: Address[];
  /** RoutePlan.profitRecipient; zero = the operator EOA. */
  profitRecipient: Address;
  /** Rolling one-hour cap on the number of route fills (gas is capped by {@link Config.gas}). */
  hourlyFills: bigint;
  /** The Sushi API route source (pull orders only). */
  sushi: SushiConfig;
  /** The Nordstern API route source (pull orders only; ./nordstern.ts). */
  nordstern: NordsternConfig;
  /** The SwaptoX API route source (pull orders only; ./swaptox.ts). */
  swaptox: SwaptoxConfig;
  /**
   * Whether the local pool plans (Oku and the other venues, `ROUTE_OKU_PULL`) compete
   * on PULL orders (default on). Off = API-only pull fills; the pools still price gas,
   * and DIRECT orders always use a pool plan (the only exact-output source).
   */
  okuPull: boolean;
  /**
   * `ROUTE_AUTO_PULL_USD` (default 500): an `auto` quote (the app's market tickets) worth at
   * least this many USD also prices the route on PULL delivery — the only delivery the API
   * sources (Sushi, Nordstern, SwaptoX) fill — and answers whichever nets more. Smaller
   * tickets stay direct-only: an API route did not beat the pools under ~$1k (2026-11-24
   * probe), and the API wait would only slow the quote down.
   */
  autoPullUsd: number;
  /**
   * The NativeUnwrapModule orders may name to receive raw RBTC (`NATIVE_UNWRAP_MODULE`,
   * default the Rootstock deployment; "" = refuse such orders). The route fills exactly one
   * shape with it (policy.ts `nativeOutShape`): the WRBTC leg to the module + one MAKE item.
   */
  nativeUnwrap?: Address;
  /**
   * NATIVE DELIVERY (task 30): the `NativeBalance` view a DIRECT order names as its output
   * token to receive raw RBTC (`NATIVE_BALANCE`; unset = the SDK's per-chain constant, ""
   * = off). The route treats such a leg as WRBTC — the pool plan's last hop pays the
   * SOLVER, which unwraps and sends the coin (solver v3) — and start-up turns it off
   * unless the solver's `nativeDelivery()` is (this address, WRBTC).
   */
  nativeBalance?: Address;
  /**
   * `NATIVE_DIRECT_GAS` (default 30 000): what a native fill costs over a plain direct one —
   * the solver's `WRBTC.withdraw`, the native send and the typed callback. Measured on a
   * Rootstock fork with the real filler (e2e/native-direct-fork.sh, 2026-10-15): receipt
   * gas +29.7k over a WRBTC fill to a maker already holding WRBTC, +12.7k over one to a
   * maker holding none. Charged to the pre-simulation estimate and to quotes until the
   * `+native` shape has receipts of its own.
   */
  nativeDirectGas: bigint;
  /**
   * ITEM FILLS (task 31): item-bearing PULL orders routed through
   * `AggregatorFillSolver.executeItemFill` (a one-order `matchSettle`), scheduled by the
   * SDK's `classifyItemFill`. Unset = off (`ITEM_FILLS`, default off: items refused).
   */
  itemFills?: {
    /**
     * `NETTED_DELIVERY_FUNDED_ITEMS` (default false = the LIVE Rootstock Settlement, whose
     * `matchSettle` admits only pull MAKE and TAKE): the target Settlement also runs
     * pre-funded MAKE, leg-reference TAKE_FOR and SETTLE items on the netted path.
     */
    nettedDeliveryFundedItems: boolean;
    /** `ITEM_FILL_GAS` (default 120 000): the `matchSettle` overhead + the items, over a pull route fill. */
    gas: bigint;
  };
}

export const USDRIF_DECIMALS = 18;
export const USDT0_DECIMALS = 6;
/** MoC charges 0.2% of the redeemed/minted amount (tpRedeemFees / tpMintFees = 2e15). */
export const MOC_FEE_BPS = 20n;

export interface Policy {
  /** Fill orders where a maker SELLS USDRIF for USDT0 (we pay USDT0, receive USDRIF). */
  buyUsdrif: boolean;
  /** Highest USDT0 we pay per USDRIF, 1e18-scaled. */
  maxBuyPrice: bigint;
  /**
   * Required edge (bps) of the live exit value — USDRIF redeemed at the MoC oracle
   * price, minus the MoC fee, then sold for USDT0 on the RIF pool — over what we pay.
   */
  minExitEdgeBps: bigint;
  /** Fill orders where a maker BUYS USDRIF with USDT0 (we deliver USDRIF from inventory). */
  sellUsdrif: boolean;
  /** Lowest USDT0 we accept per USDRIF delivered, 1e18-scaled. */
  minSellPrice: bigint;
  /** Largest single fill, in USDT0 units (6 dec) of notional. */
  maxFillUsdt0: bigint;
  /** Smallest fill worth the gas, in USDT0 units. */
  minFillUsdt0: bigint;
  /** `eth_estimateGas` units assumed for one inventory fill before it is estimated (priced × r, re-checked with the real estimate × r). */
  inventoryGasEstimate: bigint;
  /**
   * Gas units of the rebalance a fill eventually causes (redeem + RIF sale), charged
   * to each fill pro rata to its size over REDEEM_MIN_USDRIF (capped at the whole).
   */
  rebalanceGas: bigint;
  /** Absolute profit floor per inventory fill, USDT0 units, on top of gas. */
  minProfitUsdt0: bigint;
  /** Optional RBTC price (USD, 18 dec) — gas is priced at max(pool quote, this). */
  rbtcUsd?: bigint;
  /** Rolling one-hour outflow caps — the hot wallet's blast radius per hour. */
  hourlyUsdt0: bigint;
  hourlyUsdrif: bigint;
  /** Keep this much USDRIF (for sell-side fills); redeem everything above it. */
  usdrifReserve: bigint;
  /** Do not bother redeeming less than this. */
  redeemMin: bigint;
  /** qACmin tolerance below the oracle-implied RIF amount (bps, on top of the MoC fee). */
  redeemSlippageBps: bigint;
  /** Sell RIF once the wallet holds at least this much. */
  rifSellMin: bigint;
  /** Max discount of the pool quote vs. the MoC oracle value of the RIF (bps). Refuse worse. */
  rifSellMaxDiscountBps: bigint;
  /** Slippage tolerance on the quoted RIF→USDT0 swap (bps). */
  rifSellSlippageBps: bigint;
  /**
   * THE RIF RAIL (2026-10-14): fill orders where a maker BUYS RIF with USDT0 — we
   * deliver RIF from the wallet's float and price it at what replacing it costs
   * through MoC: USDT0 → USDRIF on the 0.05 % pool, then `redeemTP` at the oracle
   * (− the MoC fee). That beats the RIF pools on buys from ~$100 (rail probe).
   */
  sellRif: boolean;
  /**
   * …and orders where a maker SELLS RIF for USDT0: we pay USDT0 and keep the RIF. Valued
   * at its replacement cost while the wallet is below RIF_SHARE_TARGET_BPS (it saves a
   * refill), else at its MoC exit (mintTP at the oracle, USDRIF → USDT0 on the pool).
   */
  buyRif: boolean;
  /** Rolling one-hour RIF outflow cap (18 dec). */
  hourlyRif: bigint;
  /** Charged on the rail's MoC conversions (bps): the oracle can move while an async MoC op waits in the queue. */
  rifRailHaircutBps: bigint;
  /**
   * The RIF BAND, as a share of the wallet's value (USDT0 + USDRIF at $1 + RIF at the
   * MoC oracle; RBTC is gas, not counted), bps. RIF is volatile: the wallet holds a
   * minority of it. Below `low` the rebalancer buys RIF back to `target` (USDT0 →
   * USDRIF → redeemTP); above `high` it sells down to `target` (mintTP → USDRIF → USDT0);
   * between, user flow on both sides moves it. Buys from makers that would push the
   * share above `high` are refused.
   */
  rifShareLowBps: bigint;
  rifShareTargetBps: bigint;
  rifShareHighBps: bigint;
  /**
   * `RAIL_AUTO_REFILL` (default off): the regular rebalancer step buys RIF back to target
   * on its own once the band drops below `low` (USDT0 → USDRIF, then `redeemTP`), and
   * redeems collected USDRIF below target. The SELL direction (mint, USDRIF → USDT0) stays
   * an operator action. On, the wallet accumulates the RIF the redeem solver lends from.
   */
  railAutoRefill: boolean;
  /** USDT0 never spent by the rail (refills, RIF buys) — kept for the USDRIF buy side, 6 dec. */
  usdt0Reserve: bigint;
  /**
   * USDRIF the band collects before it acts on it (18 dec): a MoC op costs ~$2.4 (exec fee +
   * gas), so the USDRIF that USDRIF → RIF fills bring in is redeemed (below target) or
   * swapped out (above) in batches of at least this — or at once when RIF is below LOW.
   */
  railUsdrifBatch: bigint;
  /** Slippage tolerance on the rail's USDT0 ⇄ USDRIF pool swaps (bps). */
  railSwapSlippageBps: bigint;
  /** Refuse a rail swap whose pool price is more than this away from $1 per USDRIF (bps) — the peg guard. */
  usdrifPegToleranceBps: bigint;
  /** SPOT reserves (INVENTORY-POLICY §9): small reserves the wallet fills small tickets from. */
  spot: SpotPolicy;
  /** `TOTAL_FILL_CAP_USD` (default 25,000, USD₮0 units): stop filling and quoting once the total filled reaches it (./totalCap.ts); 0 = no cap. */
  totalFillCapUsd6: bigint;
}

/** One spot reserve: a token held around a USD target, rebalanced against USD₮0 on one pool. */
export interface SpotReserve {
  token: Address;
  /** Target value, USD₮0 units (6 dec). */
  targetUsd6: bigint;
  /** Fee tier of the token/USD₮0 pool the rebalancer swaps on. */
  fee: number;
  /** This reserve's own band (bps, 4th field), else SPOT_BAND_BPS — e.g. a stablecoin's wider. */
  bandBps?: bigint;
}

/** A reserve's band, bps: its own, else the default. */
export function spotBand(r: SpotReserve, sp: Pick<SpotPolicy, "bandBps">): bigint {
  return r.bandBps ?? sp.bandBps;
}

/**
 * SPOT (2026-10-19, INVENTORY-POLICY §9): tickets of `minFill`..`maxTicketUsd6` between any
 * two of {USD₮0, the reserves}, not claimed by another inventory direction, are filled from
 * the wallet (`fillUpTo`, ~92k gas) instead of routed (222k–409k), valued at the live pool
 * quote for swapping the received token back, and QUOTED at the pool's pre-fee rate less
 * the kept part of its fee (`feeShareBps`) and about a direct swap's gas (`chargeGas`) —
 * the gas gap is the margin, the fee share beats the DEX. Reserves are kept in a ±`bandBps` band around their target.
 */
export interface SpotPolicy {
  /** `SPOT_RESERVES` = `token:targetUsd:fee,…`; empty = spot off. */
  reserves: SpotReserve[];
  /** `SPOT_BAND_BPS` (default 5000): rebalance below target × (1 − band) / above × (1 + band). */
  bandBps: bigint;
  /** `SPOT_MAX_TICKET_USD` (default 100), USD₮0 units. */
  maxTicketUsd6: bigint;
  /**
   * `SPOT_CHARGE_GAS` (default 150000): the gas a spot QUOTE charges — about a direct DEX
   * swap's (86–132k), above the fill's real ~92k; the gap is the margin.
   */
  chargeGas: bigint;
  /**
   * `SPOT_FEE_SHARE_BPS` (default 5000): the share of the pool fee handed to the maker. A
   * spot fill swaps nothing, so the ticket is priced at the pool's PRE-FEE rate less the
   * rest of the fee: 5000 = half the fee back (0.15 % better than the DEX on a 0.3 % pool),
   * half kept as spread toward the operator's eventual re-centring swap. 0 = the DEX price.
   */
  feeShareBps: bigint;
  /** `SPOT_FILL_GAS` (default 150000): the pre-simulation estimate of a spot fill (measured ~92k). */
  fillGas: bigint;
  /**
   * `SPOT_PERMIT_GAS` (default 100000; 92k measured on the fork): a GASLESS maker's ERC-2612 permit, relayed by the
   * wallet in its own tx before the spot fill (an EOA fill cannot carry it). Charged to the
   * quote and the gate on top of the fill's gas; a learned estimate replaces it when higher.
   */
  permitGas: bigint;
  /**
   * `SPOT_REBALANCE_GAS` (default 0): a rebalance swap's gas, charged pro rata to fills.
   * 0 because reserves are rebalanced only by the operator, never on their own.
   */
  rebalanceGas: bigint;
  /** `SPOT_HOURLY_USD` (default 1000): rolling one-hour spot outflow cap, USD₮0 units. */
  hourlyUsd6: bigint;
  /** `SPOT_SLIPPAGE_BPS` (default 50): the rebalance swap's floor under its quote. */
  slippageBps: bigint;
  /**
   * RBTC OUT (task 32 Part 2): the NativeUnwrapModule a spot ticket may name to receive raw
   * RBTC in the fill — the app's PULL shape (the WRBTC leg to the module + one MAKE item that
   * unwraps it to the maker, policy.ts `nativeOutShape`). The wallet pays the WRBTC leg out of
   * its reserve exactly as for a WRBTC ticket (`fillUpTo` runs the item after the delivery,
   * fork-proven against the live Settlement and module: e2e/spot-fork.sh NATIVE_OUT=1). Same
   * knob as the route's: `NATIVE_UNWRAP_MODULE` (unset = the Rootstock deployment, "" = off).
   */
  nativeUnwrap?: Address;
  /**
   * `SPOT_NATIVE_GAS` (default 35000): what the unwrap item adds to a spot fill — the module
   * call, `WRBTC.withdraw` and the native send. Measured on a Rootstock fork against the live
   * Settlement and module (e2e/spot-fork.sh, 2026-11-25, 20 USD₮0 → WRBTC to a fresh maker):
   * estimate 203,729 vs 171,191 for the WRBTC fill (+32.5k), receipt 169,657 vs 157,019
   * (+12.6k). Charged on top of SPOT_CHARGE_GAS (quote) and SPOT_FILL_GAS (pre-simulation
   * gate) until the `+native` spot shape has receipts of its own.
   */
  nativeGas: bigint;
}

/** `SPOT_RESERVES`: `token:targetUsd:fee[:bandBps]` entries (fee = the token/USD₮0 pool tier). */
export function parseSpotReserves(raw: string | undefined): SpotReserve[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const [t, usd, fee, band] = x.split(":");
      if (!t || !isAddress(t, { strict: false })) throw new Error(`SPOT_RESERVES: not an address: ${t}`);
      if (!usd || !/^\d+(\.\d{1,6})?$/.test(usd)) throw new Error(`SPOT_RESERVES: bad USD target for ${t}: ${usd}`);
      let bandBps: bigint | undefined;
      if (band !== undefined) {
        if (!/^\d{1,5}$/.test(band) || BigInt(band) > 10_000n) throw new Error(`SPOT_RESERVES: band for ${t} must be 0..10000 bps: ${band}`);
        bandBps = BigInt(band);
      }
      return { token: getAddress(t), targetUsd6: parseFixed(usd, 6), fee: parseFee(fee ?? "", "SPOT_RESERVES"), ...(bandBps !== undefined ? { bandBps } : {}) };
    });
}

export interface Config {
  chainId: number;
  rpcUrl: string;
  /** Per-request RPC timeout, ms (`RPC_TIMEOUT_MS`, default viem's 10 s; a lazily-forked anvil needs more). */
  rpcTimeoutMs: number;
  /**
   * Further RPC endpoints tried IN ORDER when the primary errors or times out
   * (`RPC_FALLBACK_URLS`, comma-separated; 2026-10-12: public-node.rsk.co went dark and
   * every quote waited 10–30 s for a 422).
   */
  rpcFallbackUrls: string[];
  /**
   * Merge concurrent `eth_call` reads into one Multicall3 `aggregate3` call (viem client
   * batching; `RPC_MULTICALL=1`). Reads with a sender (simulations, previews as the solver)
   * are never merged. Off in code (tests answer per-call), on in production.
   */
  rpcMulticall: boolean;
  /** Send-gas-price cache, ms (`GAS_PRICE_TTL_MS`, default 10 s; production ~one 30 s block). */
  gasPriceTtlMs: number;
  /** Where {@link rpcUrl} came from: the `RPC_URL_SECRET` secret wins over `RPC_URL`. */
  rpcSource: "RPC_URL_SECRET" | "RPC_URL" | "default";
  privateKey: Hex;
  settlement: Address;
  permit3: Address;
  lens: Address;
  orderbookUrl: string;
  tokens: { usdrif: Address; usdt0: Address; rif: Address };
  moc: { core: Address; queue: Address };
  uniswap: { router: Address; quoter: Address; rifUsdt0Fee: number; usdrifUsdt0Fee: number };
  /** Wrapped RBTC — the native-price anchor for gas costing. */
  wrbtc: Address;
  policy: Policy;
  /** Per-strategy switches. For an order both could fill, inventory goes first. */
  strategies: { inventory: boolean; route: boolean };
  /** Set when the route strategy is configured (AGGREGATOR_SOLVER). */
  route?: RouteConfig;
  /**
   * The REDEEM strategy (task 32 Part 1, ./redeem.ts): USDRIF → USD₮0 maker orders filled
   * by `RootstockInventorySolver.executeFillAndRedeem` — the payout from the solver's USD₮0
   * float and MoC's `redeemTP` of the received USDRIF in ONE tx. Set when `REDEEM_SOLVER`
   * names the deployed solver; unset (the default) = the strategy is off and nothing else
   * changes.
   */
  redeem?: RedeemConfig;
  /** When true (the default) nothing is broadcast: every decision is simulated and logged. */
  dryRun: boolean;
  /** Re-scan cadence for the book and the rebalancer, ms. */
  pollMs: number;
  /** Rolling-budget, gas and per-order backoff state survives restarts here. */
  stateFile: string;
  /** Gas policy shared by BOTH strategies (one hourly RBTC budget, one price ceiling). */
  gas: GasPolicy;
  /** How the engine walks the book (what it re-quotes, and when). */
  sweep: SweepPolicy;
  /** The public indicative quote endpoint (`POST /quote` on the Worker, ./quote.ts). */
  quote: QuotePolicy;
  /**
   * Gasless makers (`PERMIT_FILLS_ENABLED`, default on): a book order may carry the
   * maker's ERC-2612 permit (`erc2612Permit`, spender = Settlement) instead of an
   * on-chain approval. The route strategy passes it into `executeFill`'s `permits`, so
   * the solver runs `permit` and the fill in ONE tx (./permit.ts); the inventory
   * strategy (EOA `fillUpTo`) cannot carry it. Off: such orders wait until something
   * else funds them.
   */
  permitFills: boolean;
}

/**
 * The REDEEM strategy's knobs (./redeem.ts). Every one has a code default, so the Worker
 * needs no new `[vars]` line (wrangler.toml sits at Cloudflare's 128-binding cap): the
 * switch is `REDEEM_SOLVER` alone (a dashboard variable or secret; the worker passes every
 * string binding to {@link loadConfig}).
 */
export interface RedeemConfig {
  /** The deployed `RootstockInventorySolver` (`REDEEM_SOLVER`); this EOA must be its operator. */
  solver: Address;
  /**
   * The TOTAL subsidy budget, USD₮0 units (`REDEMPTION_SUBSIDY_USD`, default 250): what the
   * strategy may spend, over its whole life, on fills it makes at a loss to keep them
   * redemption-backed — the per-fill exec fee + gas net of the 0.2 % MoC fee's margin.
   * Spent ⇒ the strategy steps aside (every later order falls back, "not redemption-backed").
   */
  subsidyUsd6: bigint;
  /** The smallest USD₮0 payout worth fusing (`REDEEM_MIN_FILL_USD`, default 5: a $20 raffle ticket counts). */
  minFillUsd6: bigint;
  /**
   * The fill's gas before any receipt of the shape is learned (`REDEEM_GAS_ESTIMATE`,
   * default 470k): the live-fork suite measured 414–425k EXECUTION gas
   * (RootstockInventorySolverLive.fork.t.sol), + 21k intrinsic + ~9k calldata, rounded up.
   */
  gasEstimate: bigint;
  /** Slippage on `qACmin` beyond the 0.2 % MoC fee: `REDEEM_SLIPPAGE_BPS`, shared with the rebalancer. */
  slippageBps: bigint;
  /**
   * USDRIF → X sells paid by a SWAP-FUNDED fill (`executeSwapFillAndRedeem`): the solver
   * buys exactly the payout with USD₮0 on one Oku pool (`fee`) in the fill tx. Each X needs
   * its Settlement grant on the solver (the deploy script sets WRBTC and RIF).
   * `REDEEM_SWAP_OUT` = `token:fee,…`; default WRBTC:3000,RIF:3000; empty = off.
   */
  swapOut: Array<{ token: Address; fee: number }>;
  /**
   * RIF BUYS paid out of the solver's RIF float, refilled in the same tx
   * (`executeFillSwapAndRedeem`): the maker's USDRIF — or USD₮0 swapped to USDRIF on the
   * 0.05 % pool — is redeemed for at least the RIF paid. `REDEEM_RIF_FILL=0` = off.
   */
  rifFill: boolean;
  /**
   * Gas of a swap-funded / RIF-float fill before receipts are learned
   * (`REDEEM_SWAP_GAS_ESTIMATE` 640k, `REDEEM_RIF_GAS_ESTIMATE` 560k): the live fork
   * measured 541–586k / 397–525k EXECUTION gas, + intrinsic + calldata, rounded up.
   */
  swapGasEstimate: bigint;
  rifGasEstimate: bigint;
  /**
   * `REDEEM_RIF_SLIPPAGE_BPS` (default 20): the haircut of a RIF-float fill — on the
   * USD₮0 → USDRIF swap's minimum and on `qACmin` — and of a swap-funded fill's
   * `amountInMaximum`. Small on purpose: on the RIF path the payout must stay under
   * `qACmin`, so every bps here is the maker's; a redemption that misses it only fails
   * and refunds the USDRIF to the solver.
   */
  rifSlippageBps: bigint;
  /**
   * MINT-BACKED fills (`REDEEM_MINT_FILL`, default on), the mirror of the two above: a RIF
   * SELL paid in USD₮0 (`executeFillAndMint`) or in a `REDEEM_SWAP_OUT` token bought with
   * USD₮0 (`executeSwapFillAndMint`), the maker's RIF minted to USDRIF in the fill tx; and a
   * USDRIF BUY paid out of the solver's USDRIF float, refilled by minting the maker's RIF —
   * or USD₮0 swapped to RIF on the RIF/USD₮0 pool — in the same tx (`executeFillSwapAndMint`).
   */
  mintFill: boolean;
  /**
   * Gas of a mint-backed fill with no swap before receipts are learned
   * (`REDEEM_MINT_GAS_ESTIMATE`, default 500k): the live fork measured 400–442k EXECUTION
   * gas; the swap variants use REDEEM_SWAP_GAS_ESTIMATE (537–580k measured).
   */
  mintGasEstimate: bigint;
  /**
   * RIF-TARGET MODE (`REDEEM_RIF_TARGET`, RIF; default 0 = off): the solver's RIF float is
   * the standing inventory and the USDRIF sells only BUILD it. A fill that turns USD₮0 into
   * RIF (USDRIF → USD₮0 / X) is sized to the room left under the target and refused at it,
   * so no RIF piles up that would have to be sold; the float-neutral fills (→ RIF, the
   * mints) are untouched. The operator may override it at run time
   * (`POST /solver-rif-target`, kept in the strategy's state).
   */
  rifTarget: bigint;
  /**
   * The same mode with the target as a SHARE (`REDEEM_RIF_SHARE_BPS`, default 0 = unset) of
   * the solver's float value (USD₮0 + its own RIF at MoC's price): 5000 holds it 50:50, and
   * the RIF target follows every top-up and the RIF price. Wins over `rifTarget`.
   */
  rifShareBps: bigint;
  /**
   * `REDEEM_OVER_INVENTORY` (default ON, 2026-12-03): quotes prefer a redemption-backed fill
   * over our own wallet inventory (spot, the RIF rail) whenever the redemption beats the DEX
   * routes; the maker then gets up to the inventory's price within the subsidy room. Off =
   * the redemption must also match the inventory's price.
   */
  overInventory: boolean;
  /**
   * `REDEEM_SOLVER_VERSION` (default 1): 2 = `REDEEM_SOLVER` is the redeem solver v2
   * (`RootstockRedeemSolver`, task 34): one `fill` entry, every payout drawn from this EOA
   * and swept back, the maker's permit inside the fill, the exec fee sent with the tx, and
   * a RIF buy paid in USD₮0 redeeming this EOA's USDRIF (no swap) while it holds enough.
   */
  v2: boolean;
}

/** `REDEEM_SWAP_OUT`: `token:fee` pairs (fee = the USD₮0/token Oku pool tier). */
function parseSwapOut(raw: string): Array<{ token: Address; fee: number }> {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((e) => {
      const [t, fee] = e.split(":");
      if (!t || !isAddress(t, { strict: false })) throw new Error(`REDEEM_SWAP_OUT: not an address: ${t}`);
      return { token: getAddress(t), fee: parseFee(fee ?? "", "REDEEM_SWAP_OUT") };
    });
}

/** `REDEEM_SOLVER` set ⇒ the redeem strategy; `REDEEM_ENABLED=0` keeps it configured but off. */
function loadRedeem(env: Env): RedeemConfig | undefined {
  const raw = env.REDEEM_SOLVER?.trim();
  if (!raw || !flag(env, "REDEEM_ENABLED", true)) return undefined;
  return {
    solver: addr(env, "REDEEM_SOLVER"),
    subsidyUsd6: fixed(env, "REDEMPTION_SUBSIDY_USD", "250", USDT0_DECIMALS),
    minFillUsd6: fixed(env, "REDEEM_MIN_FILL_USD", "5", USDT0_DECIMALS),
    gasEstimate: posInt(env, "REDEEM_GAS_ESTIMATE", 470_000),
    slippageBps: bps(env, "REDEEM_SLIPPAGE_BPS", 50),
    swapOut: parseSwapOut(env.REDEEM_SWAP_OUT ?? `${ROOTSTOCK.wrbtc}:3000,${ROOTSTOCK.rif}:3000`),
    rifFill: flag(env, "REDEEM_RIF_FILL", true),
    swapGasEstimate: posInt(env, "REDEEM_SWAP_GAS_ESTIMATE", 640_000),
    rifGasEstimate: posInt(env, "REDEEM_RIF_GAS_ESTIMATE", 560_000),
    rifSlippageBps: bps(env, "REDEEM_RIF_SLIPPAGE_BPS", 20),
    mintFill: flag(env, "REDEEM_MINT_FILL", true),
    mintGasEstimate: posInt(env, "REDEEM_MINT_GAS_ESTIMATE", 500_000),
    rifTarget: fixed(env, "REDEEM_RIF_TARGET", "0", 18),
    rifShareBps: bps(env, "REDEEM_RIF_SHARE_BPS", 0),
    overInventory: flag(env, "REDEEM_OVER_INVENTORY", true),
    v2: rangeNum(env, "REDEEM_SOLVER_VERSION", 1, 1, 2) === 2,
  };
}

/**
 * Indicative quotes (./quote.ts, 2026-10-07): what the filler would pay for a market
 * ticket NOW — the best route (or inventory) output for the ticket's input, minus the
 * fill's gas, minus a margin on that gas. The app signs a short Dutch order that STARTS
 * at the quote and decays to the maker's own slippage floor.
 */
export interface QuotePolicy {
  /** Serve `POST /quote` at all (`QUOTE_ENABLED`, default on). */
  enabled: boolean;
  /** Margin on the fill's gas cost, bps of that cost (`QUOTE_GAS_MARGIN_BPS`, default 1000 = +10 %). */
  gasMarginBps: bigint;
  /** Optional extra price tolerance taken off the quoted output, bps of it (`QUOTE_TOLERANCE_BPS`, default 0). */
  toleranceBps: bigint;
  /** How long a quote is valid, seconds (`QUOTE_TTL_SECONDS`, default 30 = one Rootstock block). */
  ttlSeconds: number;
  /**
   * How long after `validUntil` an order may still be MATCHED to the quote it was
   * signed from (`QUOTE_MATCH_GRACE_SECONDS`, default 120): the wallet prompt and the
   * book post take time. A matched order is gated without the quote haircut.
   */
  matchGraceSeconds: number;
  /**
   * `eth_estimateGas` units a quote assumes for one fill before the filler has learned
   * an estimate for the shape (direct / pull route fills; the inventory path uses
   * INVENTORY_GAS_ESTIMATE). Then: the max of the learned estimates (gasRatio.ts).
   * Defaults = the top of the production e2e range (2026-10-07: direct 363k–385k,
   * pull 386k–404k), as the app's FILLER_FILL_GAS_ESTIMATE.
   */
  gasEstimateDirect: bigint;
  gasEstimatePull: bigint;
  /** Identical requests within this many ms reuse the priced result (fresh quote id). */
  cacheMs: number;
}

export interface SweepPolicy {
  /**
   * An order every strategy passed on (unprofitable, out of price, below minimum, a
   * shape no strategy takes) — or one we just FILLED — is not re-quoted for this long
   * unless the book reports a different `fillableAmount` for it. Each re-quote costs
   * a preview, quotes and gas reads: a book of 31 resting orders used to cost ~67 RPC
   * calls per tick. An order whose price moves with time (a decaying leg) is held at
   * most {@link AUCTION_RECHECK_MS} — and, within that, until the moment a strategy
   * predicts its gate passes (./recheck.ts), or the auction's floor.
   */
  restingRecheckMs: number;
  /** Orders expiring within this many seconds are skipped: a tx cannot land in time on ~30 s blocks. */
  expiryMarginS: number;
}

/**
 * Hold cap for an order whose price moves with time (any leg `end != 0`, a curve, a
 * gas bump or a priority auction).
 *
 * 30 s = one Rootstock block, i.e. about one re-quote per block — the meaningful
 * cadence, since every preview is an `eth_call` at `latest` and returns the same
 * answer until the next block lands. Considered and NOT done (2026-10-06): tying the
 * re-quote to block ARRIVAL instead. It would cut the phase lag (a hold placed late
 * in block N expires late in N+1 rather than at N+1's first tick), but it costs an
 * `eth_blockNumber` on every 5 s tick against the public node's rate limit, where a
 * held order costs zero RPC today, and the lag it saves is bounded by one block,
 * which the app's 300 s life and the e2e's `floor + hold + tick + landing` bound
 * already absorb. The step that DOES matter on a block clock — the end of an
 * exclusivity window — gets its own cap ({@link windowEndMs} in the engine).
 *
 * This is a CAP: an unprofitable decaying order is re-quoted sooner, at the second
 * its gate is predicted to pass from its own pricing ({@link profitableAt}, 2026-10-07).
 */
export const AUCTION_RECHECK_MS = 30_000;

export interface GasPolicy {
  /** Rolling one-hour cap on RBTC spent on fill gas, wei — inventory and route together. */
  hourlyWei: bigint;
  /** Never send a fill above this gas price, wei. */
  maxGasPriceWei: bigint;
  /** How long to wait for a receipt before treating the tx as pending, ms. */
  receiptTimeoutMs: number;
  /**
   * Every tx is sent (and every fill priced) at ⌈latestBlock.minimumGasPrice × this /
   * 10000⌉ (`GAS_PRICE_MIN_MULT_BPS`, ≥ 10000, default {@link DEFAULT_GAS_PRICE_MIN_MULT_BPS});
   * `eth_gasPrice` only when the block has no `minimumGasPrice` (see chain.ts `readSendGasPrice`).
   */
  minGasPriceMultBps: bigint;
  /**
   * receipt/estimate gas ratio, ppm, priced before any receipt of a fill shape
   * (`DEFAULT_GAS_RECEIPT_RATIO`, a decimal in [0.6, 1.0], default 0.88 — see gasRatio.ts).
   */
  defaultReceiptRatioPpm: bigint;
}

/**
 * Rootstock has no fee market: a block carries a miner-voted `minimumGasPrice`, and
 * `eth_gasPrice` answers min × 1.1 (rskj's default `rpc.minGasPriceMultiplier`). The
 * minimum may move at most ±1 % per block (RSKIP-09), so a tx at min × 1.03 stays
 * includable through TWO consecutive maximal rises after the block we read
 * (1.01² = 1.0201 < 1.03 < 1.01³) — enough when our read is a block stale (it is
 * cached ≤ 10 s; blocks are ~25–30 s) and the tx misses one block. 1.02 would hold
 * for exactly one rise (1.0201 > 1.02). Sources and the eviction behaviour: chain.ts
 * `readSendGasPrice`. The extra 1 % costs ~1 % of a ~$0.30 fill's gas.
 */
export const DEFAULT_GAS_PRICE_MIN_MULT_BPS = 10_300;

type Env = Record<string, string | undefined>;

function req(env: Env, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`missing env ${key}`);
  return v;
}

function addr(env: Env, key: string, fallback?: string): Address {
  const v = env[key] ?? fallback;
  if (!v || !isAddress(v, { strict: false })) throw new Error(`env ${key} is not an address: ${v ?? "(unset)"}`);
  return getAddress(v);
}

/** Parse a decimal string ("0.995") into a fixed-point bigint with `decimals` places. */
export function parseFixed(value: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m) throw new Error(`not a non-negative decimal: ${value}`);
  const frac = (m[2] ?? "").padEnd(decimals, "0");
  if (frac.length > decimals) throw new Error(`too many decimals in ${value} (max ${decimals})`);
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(frac || "0");
}

function fixed(env: Env, key: string, fallback: string, decimals: number): bigint {
  return parseFixed(env[key] ?? fallback, decimals);
}

/** A non-negative integer env value (decimal digits only — "", "1.5", "0x10", "abc" are refused). */
function uint(env: Env, key: string, fallback: bigint | number): bigint {
  const raw = env[key];
  if (raw === undefined) return BigInt(fallback);
  const v = raw.trim();
  if (!/^\d+$/.test(v)) throw new Error(`env ${key} must be a non-negative integer: ${JSON.stringify(raw)}`);
  return BigInt(v);
}

/** A strictly positive integer env value. Fail closed: NaN, 0, negative and non-integers throw. */
function posInt(env: Env, key: string, fallback: bigint | number): bigint {
  const v = uint(env, key, fallback);
  if (v <= 0n) throw new Error(`env ${key} must be > 0`);
  return v;
}

/** {@link posInt} as a JS number (must stay a safe integer). */
function posNum(env: Env, key: string, fallback: number): number {
  const v = posInt(env, key, fallback);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`env ${key} is too large`);
  return Number(v);
}

/** A Uniswap v3 fee tier: an integer in (0, 2^24). */
export function parseFee(raw: string, what: string): number {
  const v = raw.trim();
  const f = /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(f) || f <= 0 || f >= 1 << 24) throw new Error(`${what}: bad fee ${JSON.stringify(raw)}`);
  return f;
}

/** `NATIVE_UNWRAP_MODULE`: unset = the Rootstock deployment, "" = none. */
function nativeUnwrapOf(env: Env): Address | undefined {
  const raw = env.NATIVE_UNWRAP_MODULE;
  if (raw === undefined) return getAddress(ROOTSTOCK.nativeUnwrap);
  if (raw.trim() === "") return undefined;
  if (!isAddress(raw.trim(), { strict: false })) throw new Error("env NATIVE_UNWRAP_MODULE: not an address");
  return getAddress(raw.trim());
}

/** `NATIVE_BALANCE`: unset = the SDK's constant for CHAIN_ID (undefined until deployed), "" = off. */
function nativeBalanceEnv(env: Env): Address | undefined {
  const raw = env.NATIVE_BALANCE;
  if (raw === undefined) {
    const sdk = nativeBalanceOf(posNum(env, "CHAIN_ID", ROOTSTOCK.chainId));
    return sdk ? getAddress(sdk) : undefined;
  }
  if (raw.trim() === "") return undefined;
  if (!isAddress(raw.trim(), { strict: false })) throw new Error("env NATIVE_BALANCE: not an address");
  return getAddress(raw.trim());
}

function bps(env: Env, key: string, fallback: number): bigint {
  const v = uint(env, key, fallback);
  if (v > 10_000n) throw new Error(`env ${key} must be 0..10000 bps`);
  return v;
}

function addrList(env: Env, key: string, fallback: readonly string[]): Address[] {
  const raw = env[key];
  const items = raw === undefined ? [...fallback] : raw.split(",").map((t) => t.trim()).filter(Boolean);
  return items.map((t) => {
    if (!isAddress(t, { strict: false })) throw new Error(`env ${key}: not an address: ${t}`);
    return getAddress(t);
  });
}

function flag(env: Env, key: string, fallback: boolean): boolean {
  const v = env[key];
  if (v === undefined || v === "") return fallback;
  return v === "1" || v.toLowerCase() === "true";
}

/** A pool venue index (position in the solver's allowlist): an integer 0..255. */
export function parseVenue(raw: string, what: string): number {
  const v = raw.trim();
  const n = /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error(`${what}: bad venue ${JSON.stringify(raw)} (want 0..255)`);
  return n;
}

/**
 * `ROUTE_PATHS`: `;`-separated paths, each `token>fee>token[>fee>token…]` in swap
 * order with an optional `@venue` suffix (every hop; default 0 = Oku), and/or a
 * per-hop `fee:venue` (mixed venues), e.g. `0xUSDRIF>500>0xUSDT0>3000>0xWRBTC`,
 * `0xWRBTC>3000>0xUSDT0@1` or `0xUSDRIF>500:0>0xUSDT0>3000:1>0xWRBTC`. Empty = none.
 */
export function parsePaths(raw: string): RoutePath[] {
  return raw
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.lastIndexOf("@");
      const p = at === -1 ? entry : entry.slice(0, at);
      const venue = at === -1 ? 0 : parseVenue(entry.slice(at + 1), "ROUTE_PATHS");
      const parts = p.split(">").map((x) => x.trim());
      if (parts.length < 3 || parts.length % 2 === 0) throw new Error(`ROUTE_PATHS: bad path ${p}`);
      if ((parts.length - 1) / 2 > MAX_POOL_HOPS) throw new Error(`ROUTE_PATHS: ${p} has more than ${MAX_POOL_HOPS} hops (the solver's pool-plan limit)`);
      const tokens: Address[] = [];
      const fees: number[] = [];
      const venues: number[] = [];
      parts.forEach((x, i) => {
        if (i % 2 === 0) {
          if (!isAddress(x, { strict: false })) throw new Error(`ROUTE_PATHS: not an address: ${x}`);
          tokens.push(getAddress(x));
        } else {
          const [f, v] = x.split(":");
          if (v !== undefined && at !== -1) throw new Error(`ROUTE_PATHS: ${p} mixes a per-hop venue with an @venue suffix`);
          fees.push(parseFee(f!, "ROUTE_PATHS"));
          venues.push(v === undefined ? venue : parseVenue(v, "ROUTE_PATHS"));
        }
      });
      const single = venues.every((v) => v === venues[0]);
      return single ? { tokens, fees, venue: venues[0]! } : { tokens, fees, venues };
    });
}

/**
 * `ROUTE_POOLS`: `;`-separated `tokenA/tokenB/fee[/venue]` entries (venue default 0 =
 * Oku, 1 = SushiSwap v3). Unset = {@link ROOTSTOCK_POOLS}.
 */
export function parsePools(raw: string): RoutePool[] {
  return raw
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const parts = p.split("/").map((x) => x.trim());
      const [a, b, f, v] = parts;
      if (parts.length > 4 || !a || !b || !f || !isAddress(a, { strict: false }) || !isAddress(b, { strict: false })) {
        throw new Error(`ROUTE_POOLS: bad pool ${p} (want tokenA/tokenB/fee[/venue])`);
      }
      return { tokenA: getAddress(a), tokenB: getAddress(b), fee: parseFee(f, "ROUTE_POOLS"), venue: v === undefined ? 0 : parseVenue(v, "ROUTE_POOLS") };
    });
}

/** An optional address env value: unset → `fallback`, `""` → none. */
function optAddr(env: Env, key: string, fallback: string | undefined): Address | undefined {
  const raw = env[key];
  if (raw === undefined) return fallback === undefined ? undefined : getAddress(fallback);
  if (raw.trim() === "") return undefined;
  return addr(env, key);
}

function loadRoute(env: Env): RouteConfig | undefined {
  if (!env.AGGREGATOR_SOLVER) return undefined;
  const rbtcUsd = env.RBTC_PRICE_USD ? parseFixed(env.RBTC_PRICE_USD, 18) : undefined;
  if (rbtcUsd === 0n) throw new Error("env RBTC_PRICE_USD must be > 0");
  const gasEstimate = posInt(env, "ROUTE_GAS_ESTIMATE", 320_000);
  const onRootstock = posNum(env, "CHAIN_ID", ROOTSTOCK.chainId) === ROOTSTOCK.chainId;
  const maxGas = posInt(env, "MAX_ROUTE_GAS", 1_200_000);
  if (gasEstimate > maxGas) throw new Error(`ROUTE_GAS_ESTIMATE ${gasEstimate} exceeds MAX_ROUTE_GAS ${maxGas}`);
  return {
    solver: addr(env, "AGGREGATOR_SOLVER"),
    legacySolvers: addrList(env, "AGGREGATOR_SOLVER_LEGACY", []),
    pools: env.ROUTE_POOLS !== undefined ? parsePools(env.ROUTE_POOLS) : [...ROOTSTOCK_POOLS],
    paths: parsePaths(env.ROUTE_PATHS ?? ROOTSTOCK_PATHS),
    // Venue 0's quoter is the same QUOTER_V2 the rebalancer uses; venue 1 (SushiSwap v3)
    // defaults to Rootstock's Sushi QuoterV2 there and to none elsewhere.
    venueQuoters: [addr(env, "QUOTER_V2", ROOTSTOCK.quoterV2), optAddr(env, "SUSHI_V3_QUOTER", onRootstock ? ROOTSTOCK.sushiV3Quoter : undefined)],
    slippageBps: bps(env, "ROUTE_SLIPPAGE_BPS", 10),
    stableSlippageBps: bps(env, "ROUTE_STABLE_SLIPPAGE_BPS", 5),
    gasEstimate,
    maxGas,
    routeTokens: addrList(env, "ROUTE_TOKENS", [ROOTSTOCK.wrbtc, ROOTSTOCK.usdt0, ROOTSTOCK.weth, ROOTSTOCK.usdrif, ROOTSTOCK.rif, ROOTSTOCK.usdt, ROOTSTOCK.usdce, ROOTSTOCK.rifp, ROOTSTOCK.doc, ROOTSTOCK.moc]),
    minProfitWei: fixed(env, "MIN_PROFIT_RBTC", "0", 18),
    rbtcUsd,
    discovery: loadDiscovery(env, onRootstock),
    maxHops: rangeNum(env, "ROUTE_MAX_HOPS", 3, 1, MAX_POOL_HOPS),
    maxCandidates: rangeNum(env, "ROUTE_MAX_CANDIDATES", 5, 1, 32),
    usdTokens: (env.USD_TOKENS ? env.USD_TOKENS.split(",") : [ROOTSTOCK.usdt0, ROOTSTOCK.usdrif]).map((t) => getAddress(t.trim())),
    profitRecipient: addr(env, "ROUTE_PROFIT_RECIPIENT", "0x0000000000000000000000000000000000000000"),
    hourlyFills: uint(env, "ROUTE_HOURLY_FILLS", 60),
    okuPull: flag(env, "ROUTE_OKU_PULL", true),
    autoPullUsd: rangeNum(env, "ROUTE_AUTO_PULL_USD", 500, 0, 1_000_000_000),
    ...(nativeUnwrapOf(env) ? { nativeUnwrap: nativeUnwrapOf(env)! } : {}),
    ...(nativeBalanceEnv(env) ? { nativeBalance: nativeBalanceEnv(env)! } : {}),
    nativeDirectGas: uint(env, "NATIVE_DIRECT_GAS", 30_000),
    ...(flag(env, "ITEM_FILLS", false)
      ? { itemFills: { nettedDeliveryFundedItems: flag(env, "NETTED_DELIVERY_FUNDED_ITEMS", false), gas: uint(env, "ITEM_FILL_GAS", 120_000) } }
      : {}),
    sushi: {
      enabled: flag(env, "SUSHI_ENABLED", true),
      baseUrl: env.SUSHI_API_URL ?? "https://api.sushi.com",
      router: addr(env, "SUSHI_ROUTER", SUSHI_RED_SNWAPPER_ROOTSTOCK),
      timeoutMs: posNum(env, "SUSHI_TIMEOUT_MS", 4_000),
      // Pinned by default on Rootstock (the executor every swap/v7 route named,
      // 2026-10); SUSHI_EXECUTORS = "" explicitly unpins (warned at start-up).
      executors: addrList(env, "SUSHI_EXECUTORS", onRootstock ? [SUSHI_SNWAP_EXECUTOR_ROOTSTOCK] : []),
      maxPerSweep: posNum(env, "SUSHI_MAX_PER_SWEEP", 10),
    },
    nordstern: {
      // OFF by default in code; the Worker's wrangler.toml turns it on for the beta.
      enabled: flag(env, "NORDSTERN_ENABLED", false),
      baseUrl: env.NORDSTERN_API_URL ?? "https://api.nordstern.finance",
      router: addr(env, "NORDSTERN_ROUTER", NORDSTERN_GUARD_ROOTSTOCK),
      // STRICT pin: an empty list accepts no route (the executor's source is unverified).
      executors: addrList(env, "NORDSTERN_EXECUTORS", onRootstock ? [NORDSTERN_EXECUTOR_ROOTSTOCK] : []),
      referer: env.NORDSTERN_REFERER || "https://1delta-x.pages.dev",
      timeoutMs: posNum(env, "NORDSTERN_TIMEOUT_MS", 3_000),
      maxPerSweep: posNum(env, "NORDSTERN_MAX_PER_SWEEP", 10),
      haircutBps: nordsternHaircut(env),
      gasMultPct: BigInt(rangeNum(env, "NORDSTERN_GAS_MULT_PCT", 200, 100, 1_000)),
    },
    swaptox: {
      // ON by default once SWAPTOX_API_KEY (a secret) is set, on Rootstock: the key is the
      // switch, so the Worker needs no extra var (wrangler.toml sits at the binding cap).
      enabled: flag(env, "SWAPTOX_ENABLED", onRootstock && !!env.SWAPTOX_API_KEY),
      baseUrl: env.SWAPTOX_API_URL ?? "https://api-v2.swaptox.com",
      ...(env.SWAPTOX_API_KEY ? { apiKey: env.SWAPTOX_API_KEY } : {}),
      router: addr(env, "SWAPTOX_ROUTER", SWAPTOX_ROUTER_ROOTSTOCK),
      executor: addr(env, "SWAPTOX_EXECUTOR", SWAPTOX_EXECUTOR_ROOTSTOCK),
      version: BigInt(rangeNum(env, "SWAPTOX_VERSION", 1, 0, 1_000_000)),
      referral: addr(env, "SWAPTOX_REFERRAL", "0x0000000000000000000000000000000000000000"),
      // Capped at 3 s below SWAPTOX_LARGE_USD: a slow API never holds a small ticket up longer.
      timeoutMs: rangeNum(env, "SWAPTOX_TIMEOUT_MS", SWAPTOX_MAX_TIMEOUT_MS, 1, SWAPTOX_MAX_TIMEOUT_MS),
      quoteTimeoutMs: rangeNum(env, "SWAPTOX_QUOTE_TIMEOUT_MS", 2_500, 1, SWAPTOX_MAX_TIMEOUT_MS),
      largeUsd: rangeNum(env, "SWAPTOX_LARGE_USD", 500, 0, 1_000_000_000),
      largeTimeoutMs: rangeNum(env, "SWAPTOX_LARGE_TIMEOUT_MS", 5_500, 1, SWAPTOX_MAX_LARGE_TIMEOUT_MS),
      maxPerSweep: posNum(env, "SWAPTOX_MAX_PER_SWEEP", 10),
      gasMultPct: BigInt(rangeNum(env, "SWAPTOX_GAS_MULT_PCT", 150, 100, 1_000)),
    },
  };
}

/** An integer env value in [min, max] (fail closed). */
function rangeNum(env: Env, key: string, fallback: number, min: number, max: number): number {
  const v = Number(uint(env, key, fallback));
  if (v < min || v > max) throw new Error(`env ${key} must be ${min}..${max}`);
  return v;
}

function loadDiscovery(env: Env, onRootstock: boolean): DiscoveryConfig {
  const fees = (env.ROUTE_FEE_TIERS ?? "100,500,3000,10000").split(",").map((x) => x.trim()).filter(Boolean).map((x) => parseFee(x, "ROUTE_FEE_TIERS"));
  if (fees.length === 0) throw new Error("env ROUTE_FEE_TIERS must name at least one fee tier");
  const hubDefault = onRootstock ? [ROOTSTOCK.wrbtc, ROOTSTOCK.usdt0, ROOTSTOCK.rif, ROOTSTOCK.doc] : [];
  return {
    enabled: flag(env, "ROUTE_DISCOVERY", true),
    feeTiers: [...new Set(fees)],
    minLiquidity: uint(env, "ROUTE_MIN_LIQUIDITY", 1),
    refreshMs: 1000 * posNum(env, "ROUTE_DISCOVERY_SECONDS", 3600),
    hubTokens: addrList(env, "ROUTE_HUB_TOKENS", hubDefault),
    multicall: optAddr(env, "MULTICALL3", onRootstock ? ROOTSTOCK.multicall3 : undefined),
    source: env.ROUTE_DISCOVERY_SOURCE === "indexers" ? "indexers" : "rpc",
    indexers: {
      okuBase: env.OKU_API_BASE ?? "https://cush.lat.gfx.town",
      okuChain: env.OKU_CHAIN ?? (onRootstock ? "rootstock" : ""),
      sushiSubgraph:
        env.SUSHI_V3_SUBGRAPH ?? (onRootstock ? "https://api.goldsky.com/api/public/project_clslspm3c0knv01wvgfb2fqyq/subgraphs/sushiswap/v3-rootstock-3/gn" : ""),
      minTvlUsd: Number(env.ROUTE_MIN_TVL_USD ?? "1000"),
      timeoutMs: posNum(env, "INDEXER_TIMEOUT_MS", 6000),
    },
  };
}

/** NORDSTERN_HAIRCUT_BPS: 0..1000 (default 2) — a haircut above 10 % is a typo, not a policy. */
function nordsternHaircut(env: Env): bigint {
  const v = bps(env, "NORDSTERN_HAIRCUT_BPS", 2);
  if (v > 1_000n) throw new Error("env NORDSTERN_HAIRCUT_BPS must be 0..1000");
  return v;
}

function loadQuote(env: Env): QuotePolicy {
  const gasMarginBps = uint(env, "QUOTE_GAS_MARGIN_BPS", 1_000);
  // 0..100000 bps: up to +1000 % on the gas (a 10× cushion is a typo-sized ceiling).
  if (gasMarginBps > 100_000n) throw new Error("env QUOTE_GAS_MARGIN_BPS must be 0..100000");
  const ttlSeconds = posNum(env, "QUOTE_TTL_SECONDS", 30);
  if (ttlSeconds > 600) throw new Error("env QUOTE_TTL_SECONDS must be 1..600");
  return {
    enabled: flag(env, "QUOTE_ENABLED", true),
    gasMarginBps,
    toleranceBps: bps(env, "QUOTE_TOLERANCE_BPS", 0),
    ttlSeconds,
    matchGraceSeconds: Number(uint(env, "QUOTE_MATCH_GRACE_SECONDS", 120)),
    gasEstimateDirect: posInt(env, "QUOTE_GAS_ESTIMATE_DIRECT", 360_000),
    gasEstimatePull: posInt(env, "QUOTE_GAS_ESTIMATE_PULL", 380_000),
    cacheMs: Number(uint(env, "QUOTE_CACHE_MS", 5_000)),
  };
}

function loadGas(env: Env): GasPolicy {
  // HOURLY_GAS_RBTC covers both strategies; ROUTE_HOURLY_GAS_RBTC is its pre-2026-10 name.
  const hourly = env.HOURLY_GAS_RBTC ?? env.ROUTE_HOURLY_GAS_RBTC ?? "0.002";
  const maxGasPriceWei = fixed(env, "MAX_GAS_PRICE_GWEI", "0.1", 9);
  if (maxGasPriceWei === 0n) throw new Error("env MAX_GAS_PRICE_GWEI must be > 0");
  const minGasPriceMultBps = uint(env, "GAS_PRICE_MIN_MULT_BPS", DEFAULT_GAS_PRICE_MIN_MULT_BPS);
  // Below 10000 the tx would be under the block minimum (never mined); above 2× it is a typo.
  if (minGasPriceMultBps < 10_000n || minGasPriceMultBps > 20_000n) throw new Error("env GAS_PRICE_MIN_MULT_BPS must be 10000..20000");
  const defaultReceiptRatioPpm = fixed(env, "DEFAULT_GAS_RECEIPT_RATIO", "0.88", 6);
  if (defaultReceiptRatioPpm < 600_000n || defaultReceiptRatioPpm > 1_000_000n) throw new Error("env DEFAULT_GAS_RECEIPT_RATIO must be 0.6..1.0");
  return {
    hourlyWei: parseFixed(hourly, 18),
    maxGasPriceWei,
    receiptTimeoutMs: posNum(env, "RECEIPT_TIMEOUT_MS", 120_000),
    minGasPriceMultBps,
    defaultReceiptRatioPpm,
  };
}

/** Whether an enabled strategy pays out of the WALLET's USD₮0 (so running low on it is worth an alert). */
export function spendsWalletUsdt0(cfg: Pick<Config, "strategies" | "policy" | "redeem">): boolean {
  const p = cfg.policy;
  return cfg.redeem?.v2 === true || (cfg.strategies.inventory && (p.buyUsdrif || p.buyRif || p.railAutoRefill || p.spot.reserves.length > 0));
}

/**
 * The route config for a LEGACY solver instance (`AGGREGATOR_SOLVER_LEGACY`): the primary's,
 * pointed at `legacy` and restricted to orders that name it. Retain mode follows the solver
 * (a primary `ROUTE_PROFIT_RECIPIENT` equal to the primary solver becomes the legacy solver,
 * so each instance keeps its own spread); any other recipient is kept. Native delivery and
 * item fills stay with the primary: a legacy instance predates them.
 */
export function legacyRouteConfig(rc: RouteConfig, legacy: Address): RouteConfig {
  const { nativeBalance: _nb, nativeUnwrap: _nu, itemFills: _if, ...rest } = rc;
  return {
    ...rest,
    solver: legacy,
    legacySolvers: [],
    onlyNamed: true,
    profitRecipient: rc.profitRecipient.toLowerCase() === rc.solver.toLowerCase() ? legacy : rc.profitRecipient,
  };
}

export function loadConfig(env: Env): Config {
  const privateKey = req(env, "PRIVATE_KEY");
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error("PRIVATE_KEY must be a 0x-prefixed 32-byte hex key");
  const policy: Policy = {
    buyUsdrif: flag(env, "BUY_USDRIF", true),
    maxBuyPrice: fixed(env, "MAX_BUY_PRICE", "0.995", 18),
    minExitEdgeBps: bps(env, "MIN_EXIT_EDGE_BPS", 30),
    sellUsdrif: flag(env, "SELL_USDRIF", false),
    minSellPrice: fixed(env, "MIN_SELL_PRICE", "1.003", 18),
    maxFillUsdt0: fixed(env, "MAX_FILL_USDT0", "500", USDT0_DECIMALS),
    minFillUsdt0: fixed(env, "MIN_FILL_USDT0", "5", USDT0_DECIMALS),
    inventoryGasEstimate: posInt(env, "INVENTORY_GAS_ESTIMATE", 260_000),
    rebalanceGas: posInt(env, "REBALANCE_GAS", 450_000),
    minProfitUsdt0: fixed(env, "INVENTORY_MIN_PROFIT_USDT0", "0.02", USDT0_DECIMALS),
    ...(env.RBTC_PRICE_USD ? { rbtcUsd: parseFixed(env.RBTC_PRICE_USD, 18) } : {}),
    hourlyUsdt0: fixed(env, "HOURLY_USDT0", "2000", USDT0_DECIMALS),
    hourlyUsdrif: fixed(env, "HOURLY_USDRIF", "2000", USDRIF_DECIMALS),
    usdrifReserve: fixed(env, "USDRIF_RESERVE", "0", USDRIF_DECIMALS),
    redeemMin: fixed(env, "REDEEM_MIN_USDRIF", "1000", USDRIF_DECIMALS),
    redeemSlippageBps: bps(env, "REDEEM_SLIPPAGE_BPS", 50),
    rifSellMin: fixed(env, "RIF_SELL_MIN", "200", 18),
    rifSellMaxDiscountBps: bps(env, "RIF_SELL_MAX_DISCOUNT_BPS", 150),
    rifSellSlippageBps: bps(env, "RIF_SELL_SLIPPAGE_BPS", 50),
    sellRif: flag(env, "SELL_RIF", false),
    hourlyRif: fixed(env, "HOURLY_RIF", "20000", 18),
    rifRailHaircutBps: bps(env, "RIF_RAIL_HAIRCUT_BPS", 20),
    buyRif: flag(env, "BUY_RIF", false),
    rifShareLowBps: bps(env, "RIF_SHARE_LOW_BPS", 1500),
    rifShareTargetBps: bps(env, "RIF_SHARE_TARGET_BPS", 2000),
    rifShareHighBps: bps(env, "RIF_SHARE_HIGH_BPS", 2500),
    railAutoRefill: flag(env, "RAIL_AUTO_REFILL", false),
    usdt0Reserve: fixed(env, "USDT0_RESERVE", "0", USDT0_DECIMALS),
    railSwapSlippageBps: bps(env, "RAIL_SWAP_SLIPPAGE_BPS", 30),
    railUsdrifBatch: fixed(env, "RAIL_USDRIF_BATCH", "100", USDRIF_DECIMALS),
    usdrifPegToleranceBps: bps(env, "USDRIF_PEG_TOLERANCE_BPS", 50),
    totalFillCapUsd6: fixed(env, "TOTAL_FILL_CAP_USD", String(DEFAULT_TOTAL_FILL_CAP_USD), USDT0_DECIMALS),
    spot: {
      reserves: parseSpotReserves(env.SPOT_RESERVES),
      bandBps: bps(env, "SPOT_BAND_BPS", 5000),
      maxTicketUsd6: fixed(env, "SPOT_MAX_TICKET_USD", "100", USDT0_DECIMALS),
      chargeGas: posInt(env, "SPOT_CHARGE_GAS", 150_000),
      feeShareBps: bps(env, "SPOT_FEE_SHARE_BPS", 5000),
      fillGas: posInt(env, "SPOT_FILL_GAS", 150_000),
      permitGas: posInt(env, "SPOT_PERMIT_GAS", 100_000),
      rebalanceGas: uint(env, "SPOT_REBALANCE_GAS", 0),
      hourlyUsd6: fixed(env, "SPOT_HOURLY_USD", "1000", USDT0_DECIMALS),
      slippageBps: bps(env, "SPOT_SLIPPAGE_BPS", 50),
      ...(nativeUnwrapOf(env) ? { nativeUnwrap: nativeUnwrapOf(env)! } : {}),
      nativeGas: uint(env, "SPOT_NATIVE_GAS", 35_000),
    },
  };
  if (!(policy.rifShareLowBps <= policy.rifShareTargetBps && policy.rifShareTargetBps <= policy.rifShareHighBps && policy.rifShareHighBps <= 10_000n)) {
    throw new Error("RIF_SHARE_LOW_BPS ≤ RIF_SHARE_TARGET_BPS ≤ RIF_SHARE_HIGH_BPS ≤ 10000");
  }
  if (policy.buyUsdrif && policy.maxBuyPrice >= 10n ** 18n) {
    throw new Error("MAX_BUY_PRICE must be below 1.0: redemption returns $1 of RIF minus the MoC fee");
  }
  const route = loadRoute(env);
  const strategies = {
    inventory: flag(env, "INVENTORY_ENABLED", true),
    route: flag(env, "ROUTE_ENABLED", route !== undefined),
  };
  if (strategies.route && !route) throw new Error("ROUTE_ENABLED=1 needs AGGREGATOR_SOLVER");
  if (route?.legacySolvers.some((l) => l.toLowerCase() === route.solver.toLowerCase())) {
    throw new Error("AGGREGATOR_SOLVER_LEGACY must not list AGGREGATOR_SOLVER itself");
  }
  if (!strategies.inventory && !strategies.route) throw new Error("both strategies are disabled");
  // A keyed RPC goes in the RPC_URL_SECRET secret (the Worker: a var and a secret
  // cannot share a name, so the public-node RPC_URL var line can stay).
  const rpcSecret = env.RPC_URL_SECRET?.trim();
  const rpcVar = env.RPC_URL?.trim();
  return {
    chainId: posNum(env, "CHAIN_ID", ROOTSTOCK.chainId),
    rpcUrl: rpcSecret || rpcVar || ROOTSTOCK.rpcUrl,
    rpcTimeoutMs: posNum(env, "RPC_TIMEOUT_MS", 10_000),
    rpcMulticall: (env.RPC_MULTICALL ?? "") === "1",
    gasPriceTtlMs: posNum(env, "GAS_PRICE_TTL_MS", 10_000),
    // RPC_FALLBACK_URLS_SECRET (a keyed endpoint, never in a committed file) goes first.
    rpcFallbackUrls: [env.RPC_FALLBACK_URLS_SECRET ?? "", env.RPC_FALLBACK_URLS ?? ""]
      .join(",")
      .split(",")
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//.test(u)),
    rpcSource: rpcSecret ? "RPC_URL_SECRET" : rpcVar ? "RPC_URL" : "default",
    privateKey: privateKey as Hex,
    settlement: addr(env, "SETTLEMENT"),
    permit3: addr(env, "PERMIT3"),
    lens: addr(env, "LENS"),
    orderbookUrl: req(env, "ORDERBOOK_URL").replace(/\/$/, ""),
    tokens: {
      usdrif: addr(env, "USDRIF", ROOTSTOCK.usdrif),
      usdt0: addr(env, "USDT0", ROOTSTOCK.usdt0),
      rif: addr(env, "RIF", ROOTSTOCK.rif),
    },
    moc: { core: addr(env, "MOC_CORE", ROOTSTOCK.mocCore), queue: addr(env, "MOC_QUEUE", ROOTSTOCK.mocQueue) },
    uniswap: {
      router: addr(env, "SWAP_ROUTER", ROOTSTOCK.swapRouter),
      quoter: addr(env, "QUOTER_V2", ROOTSTOCK.quoterV2),
      rifUsdt0Fee: parseFee(env.RIF_USDT0_FEE ?? String(ROOTSTOCK.rifUsdt0Fee), "RIF_USDT0_FEE"),
      usdrifUsdt0Fee: parseFee(env.USDRIF_USDT0_FEE ?? String(ROOTSTOCK.usdrifUsdt0Fee), "USDRIF_USDT0_FEE"),
    },
    wrbtc: addr(env, "WRBTC", ROOTSTOCK.wrbtc),
    policy,
    strategies,
    route,
    ...(loadRedeem(env) ? { redeem: loadRedeem(env)! } : {}),
    // Fail safe: only an explicit DRY_RUN=0 broadcasts.
    dryRun: !(env.DRY_RUN === "0" || env.DRY_RUN?.toLowerCase() === "false"),
    pollMs: posNum(env, "POLL_MS", 15_000),
    stateFile: env.STATE_FILE || ".beta-filler-state.json",
    gas: loadGas(env),
    quote: loadQuote(env),
    sweep: {
      restingRecheckMs: 1000 * Number(uint(env, "RESTING_RECHECK_SECONDS", 300)),
      expiryMarginS: Number(uint(env, "EXPIRY_MARGIN_SECONDS", 90)),
    },
    permitFills: flag(env, "PERMIT_FILLS_ENABLED", true),
  };
}
