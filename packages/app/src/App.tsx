import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import { buildSoftCancel, capUsdPer, encodeCancelOrders, nativeBalanceOf, signOrder, signSoftCancel } from "@1delta-x/sdk";
import { createPublicClient, createWalletClient, custom, formatUnits, zeroAddress, type Address } from "viem";

import { BOOK_IS_REMOTE, orderbook } from "./backend/book";
import type { SignedOrder } from "./backend/api";
import { Dashboard } from "./components/Dashboard";
import { SolverAdmin } from "./components/SolverAdmin";
import { useSolverAdmin } from "./hooks/useSolverAdmin";
import { Header, type AppView } from "./components/Header";
import { OrderBook, type BookMarker } from "./components/OrderBook";
import { OrderForm, type AllowanceView, type Gate, type Receipt } from "./components/OrderForm";
import { Orders } from "./components/Orders";
import { PreAuditGate, PreAuditStrip, useAcknowledgement } from "./components/PreAudit";
import { OnrampLink } from "./components/Onramp";
import { RaffleNotice } from "./components/Raffle";
import { promotionRunsOn } from "./config/promotion";
import { TermsLink } from "./components/TermsLink";
import { chainById, chainLabel } from "./config/chains";
import { deploymentFor, exclusivityForMarket, nativeOutFor, quotedNativeUnwrap, signedDelivery, solverForMarket, type NativeOutShape } from "./config/deployments";
import { marketById, pairsWith, pinnedToken, symbolsOn, wrappedNativeSymbol } from "./config/markets";
import { BETA_TOTAL_FILL_CAP_USD, betaCapFor, capCheck, capLimitsNote, openUsd } from "./lib/betaCap";
import { useChainPools } from "./hooks/useChainPools";
import { useMarketFloorInputs } from "./hooks/useMarketFloor";
import { useUsdPrices } from "./hooks/useUsdPrices";
import { usdPrice } from "./lib/usdPrices";
import { FLOOR_PROFILES, fillGasFor } from "./lib/marketFloor";
import { quoteUrl, useMarketQuote } from "./hooks/useMarketQuote";
import { useFills, useRestingOrders } from "./hooks/useOrderbook";
import { usePoolBook } from "./hooks/usePoolBook";
import { useTheme } from "./hooks/useTheme";
import { t, tr, useLang } from "./i18n";
import { useTicket, type TicketDeps } from "./hooks/useTicket";
import { useTokenIndex } from "./hooks/useTokenIndex";
import { fmtAmt, fmtPrice } from "./lib/format";
import { depth, mergeLadder, quote as quoteOrder, restingLabel } from "./lib/ladder";
import { readFillState, readMinValidNonce, readNonceWord, userTxGas, type Reader } from "./lib/chain";
import { appNonces, fillOnceFor, openOrderNonces } from "./lib/nonces";
import { orderPhase, phaseLine, type PhaseLine } from "./lib/orderLifecycle";
import { IDLE, inFlight, runTx, txReducer } from "./lib/txFlow";
import { afterFunding, fundThenSign, type FundingGate } from "./lib/fundingFlow";
import { fmtWei, fundingButtonLabel, fundingButtonParts, hasLeftover, planFunding, planGasless, unwrapCall, WRAP_GAS_RESERVE_WEI } from "./lib/funding";
import { detectPermitDomain, gaslessDomain, signGaslessPermit } from "./lib/permit";
import { buildOrder, inputWei } from "./lib/order";
import { exceedsBalance, marketFigures, maxSpendableWei, sourceName, wrappableWei, wrapSpendableWei } from "./lib/ticketView";
import {
  defaultSlippageBps,
  quoteDelivery,
  quotedTerms,
  quotesSupported,
  quoteView,
  slippageBpsFor,
  autoSlippageBps,
  NATIVE_NO_API_ROUTES,
  type FillerQuote,
  type QuoteRequest,
  type SlippageSetting,
} from "./lib/quote";
import { MARKET_SLIPPAGE_BPS, expiryLabel, planTicket, requiredInputWei, sliceCap, type TicketPlan } from "./lib/plan";
import type { RestingOrder, Side, SliceSpec } from "./lib/types";
import { useAllowance } from "./wallet/useAllowance";
import { useBalances } from "./wallet/useBalances";
import { readClientFor } from "./wallet/readClient";
import { useSigner } from "./wallet/useSigner";
import { useWallet } from "./wallet/useWallet";


/** Where market tickets ask the filler for an indicative quote (lib/quote.ts); null = never (mock book). */
const QUOTE_URL = quoteUrl(import.meta.env.VITE_QUOTE_URL, BOOK_IS_REMOTE);

/** Past this the pool ladder is old enough to say so rather than imply it is live. */
const STALE_MS = 30_000;

/** How long a signed MARKET order waits for funding that did not complete before it is dropped: ~3 blocks (its quote goes stale). */
const HOLD_MARKET_MS = 90_000;

const EMPTY_DEPS: TicketDeps = { bids: [], asks: [], tick: 4, balances: {} };

/** The page a URL hash names: `#dashboard`, `#solver` (the operator page), else the trading deck. */
function viewOfHash(hash: string): AppView {
  return hash === "#dashboard" ? "dashboard" : hash === "#solver" ? "solver" : "trade";
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message.split("\n")[0]! : String(e);
}

export default function App() {
  const [theme, toggleTheme] = useTheme();
  // Subscribes the whole page to the language in the URL (i18n): a switch re-renders it in place.
  useLang();
  const wallet = useWallet();

  // The ticket sizes its automatic limit price against the merged ladder and its
  // default amount against wallet balances — both of which are fetched for
  // whatever the ticket currently points at. Feeding them back through state
  // breaks the cycle: the ticket reads them one render behind.
  const [deps, setDeps] = useState<TicketDeps>(EMPTY_DEPS);
  const ticket = useTicket(deps);
  const chainId = ticket.chainId;

  const pools = useChainPools(chainId);
  const tokens = useTokenIndex(chainId);
  const pool = usePoolBook(ticket.market, pools.metas[ticket.marketId]);

  const onChain = wallet.chainId === chainId;
  const rawBalances = useBalances({
    provider: wallet.provider,
    address: wallet.address,
    chainId,
    onChain,
    tokens: tokens.tokens,
  });

  const signer = useSigner(wallet.provider, wallet.address, chainId, onChain);
  const deployment = deploymentFor(chainId);

  const balances = useMemo(() => {
    const out: Record<string, number | undefined> = {};
    for (const symbol of symbolsOn(chainId)) {
      const address = tokens.view(symbol).address;
      out[symbol] = address ? rawBalances.human[address.toLowerCase()] : undefined;
    }
    return out;
  }, [chainId, tokens, rawBalances]);

  /**
   * The pay menu's balances: WRBTC as what a ticket selling it can spend (WRBTC plus the
   * RBTC above the gas reserve, auto-wrapped), the figure the pay line shows. A wallet
   * holding only RBTC sees it there too.
   */
  const payMenuBalances = useMemo(() => {
    const wrapped = wrappedNativeSymbol(chainId);
    const held = wrapped ? balances[wrapped] : undefined;
    if (!wrapped || held === undefined) return balances;
    return { ...balances, [wrapped]: held + Number(formatUnits(wrappableWei(rawBalances.native), 18)) };
  }, [balances, chainId, rawBalances.native]);

  /** The exact on-chain balance, in wei, of a pinned token — what "max" and every input cap use. */
  const balanceWei = useCallback(
    (symbol: string): bigint | undefined => {
      const address = tokens.view(symbol).address;
      return address ? rawBalances.raw[address.toLowerCase()] : undefined;
    },
    [tokens, rawBalances],
  );

  // AUTO-WRAP (Rootstock): a ticket that sells WRBTC may be funded from RBTC — the
  // funding plan wraps exactly the shortfall first (lib/funding.ts), keeping
  // WRAP_GAS_RESERVE_WEI of RBTC back for gas. Only the WRBTC-pay direction.
  const wrappedSymbol = wrappedNativeSymbol(chainId);
  const nativeSymbol = chainById(chainId)?.chain.nativeCurrency.symbol ?? "native";
  /** What a ticket paying `symbol` can spend, wei: the token, plus wrappable native coin for WRBTC. */
  const spendableWei = useCallback(
    (symbol: string): bigint | undefined =>
      symbol === wrappedSymbol ? wrapSpendableWei(balanceWei(symbol), rawBalances.native) : balanceWei(symbol),
    [balanceWei, wrappedSymbol, rawBalances.native],
  );

  // A page reload must not forget the maker's resting orders and fills: once a
  // wallet is connected, ask the real book what it holds for this account.
  useEffect(() => {
    if (wallet.address) void orderbook.restore?.(wallet.address).catch(() => {});
  }, [wallet.address]);

  // When an order leaves the book without a reported fill, the book checks
  // `Settlement.filled(hash)` (and a fill-once order's nonce bit) — through the wallet's provider while it is on
  // `chainId`, else the chain's public RPC (wallet/readClient.ts), only for orders signed on `chainId`.
  useEffect(() => {
    const client = readClientFor(chainId, wallet.provider, onChain);
    if (!client) {
      orderbook.setFillReader?.(null);
      return;
    }
    const reader = client as unknown as Reader;
    orderbook.setFillReader?.(async (signed) =>
      signed.deployed && signed.deployment.chainId === chainId
        ? readFillState(reader, signed.deployment.settlement, signed.order, signed.hash)
        : null,
    );
    return () => orderbook.setFillReader?.(null);
  }, [wallet.provider, onChain, chainId]);

  const resting = useRestingOrders(ticket.marketId);
  // NATIVE-OUT: receiving the wrapped native coin, the maker may ask for the raw coin
  // instead. With a NativeBalance view deployed (task 30) on a DIRECT market the order
  // signs the view as its output token and the solver unwraps and sends the coin (+~25k
  // gas, no item, no extra approval); otherwise the NativeUnwrapModule shape (task 28,
  // pull). A quoted market ticket signs whichever the filler priced (task 32: its WRBTC
  // reserve fills the module shape). Market and limit tickets; a TWAP's later slices sign WRBTC.
  const [nativeOutChosen, setNativeOutChosen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("x.nativeOut") === "1";
    } catch {
      return false;
    }
  });
  const chooseNativeOut = useCallback((on: boolean) => {
    setNativeOutChosen(on);
    try {
      window.localStorage.setItem("x.nativeOut", on ? "1" : "0");
    } catch {
      /* a private window: the choice lasts this session */
    }
  }, []);
  const nativeOutShape: NativeOutShape | undefined = useMemo(() => nativeOutFor(deployment, ticket.marketId), [deployment, ticket.marketId]);
  const nativeOutDirect = !!nativeOutShape && "nativeBalance" in nativeOutShape;
  /** The NativeUnwrapModule an RBTC ticket signs when the filler's quote priced that shape (its WRBTC reserve). */
  const unwrapModule = quotedNativeUnwrap(deployment);
  // Offered as its own entry in the RECEIVE dropdown wherever WRBTC could be received
  // (the shape is decided by the WRBTC market once it is picked); ACTIVE only when that
  // market has a shape — else the form honestly shows WRBTC.
  const nativeOutAvailable =
    (!!deployment?.nativeBalance || !!deployment?.nativeUnwrap) &&
    !!wrappedSymbol &&
    ticket.mode !== "twap" &&
    (ticket.recvToken === wrappedSymbol || pairsWith(chainId, ticket.payToken).includes(wrappedSymbol));
  const nativeOutActive = nativeOutAvailable && !!nativeOutShape && nativeOutChosen && ticket.recvToken === wrappedSymbol;
  // Who may fill this market's orders, as they will be signed (shown on the form).
  const marketDelivery = useMemo(() => {
    // The module shape is pull with no window; the NativeBalance shape is the market's DIRECT one.
    if (nativeOutActive && !nativeOutDirect) return { direct: false, windowSeconds: 0, overrideBps: 0 };
    const solver = solverForMarket(deployment, ticket.marketId);
    const win = exclusivityForMarket(deployment, ticket.marketId);
    return { direct: !!solver && solver !== zeroAddress, windowSeconds: win?.seconds ?? 0, overrideBps: win?.overrideBps ?? 0 };
  }, [deployment, ticket.marketId, nativeOutActive, nativeOutDirect]);
  const fills = useFills();
  // FILL TRACKING: a fill of one of this wallet's orders moves its balances — the RAW
  // native coin for a native-out order (Settlement verified the maker's native balance,
  // not a token's) — so re-read them (native included) at once, not on the next poll.
  const refreshBalances = rawBalances.refresh;
  const myFillKey = fills.filter((f) => f.mine && !f.simulated && f.size > 0).map((f) => f.id).join(",");
  useEffect(() => {
    if (myFillKey) refreshBalances();
  }, [myFillKey, refreshBalances]);
  const allOrders = useRestingOrders();

  // The ladder on screen draws every maker's resting orders. The one the ticket walks
  // (quote, auto limit price) leaves out OTHER makers' real-book orders: the filler
  // fills each order against the pools and never crosses two users' orders, so their
  // size is not depth this ticket can take.
  const merged = useMemo(
    () => (pool.book ? mergeLadder(pool.book, resting) : { bids: [], asks: [] }),
    [pool.book, resting],
  );
  const walkable = useMemo(() => {
    const own = resting.filter((o) => o.mine || o.book !== "remote");
    if (own.length === resting.length) return merged;
    return pool.book ? mergeLadder(pool.book, own) : { bids: [], asks: [] };
  }, [pool.book, resting, merged]);
  const tick = pool.book?.tick ?? 4;

  useEffect(() => {
    setDeps({ bids: walkable.bids, asks: walkable.asks, tick, balances });
  }, [walkable, tick, balances]);

  // Your activity spans every market, so the grid each one prices on has to
  // outlive the ladder currently on screen — otherwise an order on another
  // market renders at the precision of whatever you happen to be looking at.
  const [ticks, setTicks] = useState<Record<string, number>>({});

  // Feed the live mid back into the book: resting orders fill as the real market
  // moves through their price, rather than drifting on a timer of their own.
  useEffect(() => {
    const book = pool.book;
    if (!book) return;
    setTicks((t) => (t[ticket.marketId] === book.tick ? t : { ...t, [ticket.marketId]: book.tick }));
    orderbook.observe({
      marketId: ticket.marketId,
      mid: book.mid,
      tick: book.tick,
      step: book.step,
      depth: depth(book.bids).total,
    });
  }, [pool.book, ticket.marketId]);

  const ready = merged.bids.length > 0 && merged.asks.length > 0;

  const q = useMemo(() => {
    if (!ready || ticket.amount <= 0) return null;
    return quoteOrder({
      bids: walkable.bids,
      asks: walkable.asks,
      side: ticket.side,
      amountIn: ticket.amount,
      limit: ticket.mode === "market" ? null : ticket.limit,
      slippageBps: MARKET_SLIPPAGE_BPS,
    });
  }, [ready, walkable, ticket.side, ticket.amount, ticket.mode, ticket.limit]);

  const payMeta = tokens.view(ticket.payToken);

  // A market ticket's floor is sized for the filler's gas: live gas price (wallet
  // provider), RBTC priced off the WRBTC/USD0 mid, haircut + fill gas mirroring the
  // filler (lib/marketFloor.ts). Small tickets carry a higher floor, shown before signing.
  const floorInputs = useMarketFloorInputs({
    provider: wallet.provider,
    chainId,
    onChain,
    marketId: ticket.marketId,
    side: ticket.side,
    deployment,
    mid: pool.book?.mid ?? null,
  });

  // USD reference prices (display only): Sushi's price API, else the heuristic.
  const usdPrices = useUsdPrices(chainId);
  const bookMid = pool.book?.mid ?? null;
  const usdOf = useCallback(
    (symbol: string) =>
      usdPrice(
        usdPrices.table,
        {
          chainId,
          addressOf: (s) => pinnedToken(chainId, s)?.address,
          market: { base: ticket.market.base, quote: ticket.market.quote, mid: bookMid },
        },
        symbol,
      ),
    [usdPrices.table, chainId, ticket.market.base, ticket.market.quote, bookMid],
  );


  // TOO SMALL TO FILL: a ticket worth less than one fill's network gas can never be
  // filled at a positive price — refuse it up front instead of quoting a loss or
  // waiting for a quote that comes back 422 (2026-10-12: 0.000000022 WRBTC).
  const nativeSym = wrappedNativeSymbol(chainId);
  const nativeUsd = nativeSym ? usdOf(nativeSym) : undefined;
  const fillGasUnits = fillGasFor(deployment, ticket.marketId);
  const profile = FLOOR_PROFILES[chainId];
  const gasPriceForMin = floorInputs?.gasPriceWei ?? (profile ? profile.minGasPriceWei : undefined);
  const fillGasUsd =
    nativeUsd !== undefined && gasPriceForMin !== undefined ? (fillGasUnits * Number(gasPriceForMin) * nativeUsd) / 1e18 : undefined;
  const payPx = usdOf(ticket.payToken);
  const ticketUsd = payPx !== undefined && ticket.amount > 0 ? (ticket.amount / (ticket.mode === "twap" ? Math.max(1, ticket.slices) : 1)) * payPx : undefined;
  const tooSmall = ticketUsd !== undefined && fillGasUsd !== undefined && ticketUsd < fillGasUsd ? { ticketUsd, gasUsd: fillGasUsd } : null;

  // PRE-AUDIT CAPS (lib/betaCap.ts): no single order (a TWAP's whole size) worth more than
  // the cap, and the wallet's open orders plus this one not either.
  const capUsd = betaCapFor(chainId);
  const capOpenUsd = useMemo(() => {
    if (!wallet.address || capUsd === undefined) return 0;
    const safe = (m: string) => {
      try {
        return marketById(m);
      } catch {
        return undefined;
      }
    };
    return openUsd({
      account: wallet.address,
      chainId,
      orders: allOrders,
      prices: usdPrices.table,
      nativeBalance: nativeBalanceOf(chainId),
      chainOf: (m) => safe(m)?.chainId ?? -1,
    });
  }, [wallet.address, capUsd, chainId, allOrders, usdPrices.table]);
  // The pay token at the BOOK's price for the caps (stables at $1), not the market figure
  // the ticket shows; the heuristic only when the price API has none.
  const payAddress = pinnedToken(chainId, ticket.payToken)?.address;
  const capPx = (payAddress ? capUsdPer(payAddress, { chainId, prices: usdPrices.table }) : undefined) ?? payPx;
  const ticketTotalUsd = capPx !== undefined && ticket.amount > 0 ? ticket.amount * capPx : undefined;
  const betaCap =
    capUsd !== undefined
      ? { ...capCheck(capUsd, ticketTotalUsd, capOpenUsd), note: capLimitsNote(capUsd, BETA_TOTAL_FILL_CAP_USD[chainId]) }
      : null;

  // MARKET tickets are priced by the FILLER's indicative quote (lib/quote.ts): the order
  // starts at what the filler would deliver now (route output − gas − its gas margin)
  // and decays to the maker's slippage protection. No quote (mock book, no filler on the
  // chain, endpoint down) → the gas-sized floor above, unchanged.
  const [slippage, setSlippage] = useState<SlippageSetting>({ mode: "auto" });
  const payPinned = pinnedToken(chainId, ticket.payToken);
  const recvPinned = pinnedToken(chainId, ticket.recvToken);
  // Gasless funding adds the permit's gas to the fill, so the quote must know about it.
  // `gaslessActive` is derived further down (from the funding plan, which follows the
  // quote), so it reaches the quote request one render later through this state.
  const [quoteWithPermit, setQuoteWithPermit] = useState(false);
  const quoteReq: QuoteRequest | null = useMemo(() => {
    if (ticket.mode !== "market" || !deployment || !quotesSupported(chainId) || ticket.amount <= 0 || !payPinned || !recvPinned || tooSmall) return null;
    // The exact input the order will commit: the typed amount, capped at the balance —
    // unless the typed amount is over it: then quote what was typed (the form shows
    // "insufficient" and will not sign) rather than silently pricing a smaller ticket.
    const bal = spendableWei(ticket.payToken);
    const amountIn = inputWei(ticket.amount, payPinned.decimals, exceedsBalance(ticket.amountStr, payPinned.decimals, bal) ? undefined : bal);
    if (amountIn === 0n) return null;
    return {
      chainId,
      marketId: ticket.marketId,
      side: ticket.side,
      tokenIn: payPinned.address,
      tokenOut: recvPinned.address,
      amountIn,
      // A native-out order (task 32): `auto` where both RBTC shapes can be signed, so the
      // filler prices the NativeBalance view (DIRECT, its pool routes) AND the NativeUnwrapModule
      // item (PULL, its WRBTC reserve) and names the one it priced (`nativeShape`); else the
      // one shape there is: DIRECT for the view, PULL for the module.
      delivery: nativeOutActive
        ? nativeOutDirect && unwrapModule
          ? ("auto" as const)
          : nativeOutDirect
            ? ("direct" as const)
            : ("pull" as const)
        : quoteDelivery(deployment, ticket.marketId),
      ...(wallet.address ? { maker: wallet.address } : {}),
      ...(quoteWithPermit ? { funding: "permit" as const } : {}),
      ...(nativeOutActive ? { nativeOut: true } : {}),
    };
  }, [ticket.mode, ticket.amount, ticket.amountStr, ticket.marketId, ticket.side, ticket.payToken, deployment, chainId, payPinned, recvPinned, spendableWei, wallet.address, quoteWithPermit, tooSmall !== null, nativeOutActive, nativeOutDirect, unwrapModule]);
  const marketQuote = useMarketQuote(QUOTE_URL, quoteReq);
  // Defence in depth: a quote is only THE price for the request it answers (same pay
  // amount and tokens) — never one left over from a previous amount or pair (it priced,
  // and would have SIGNED, a 9 USD0 ticket at 99 USD0's 1,783 RIFP, 2026-10-12).
  const fitQuote =
    marketQuote.quote &&
    quoteReq &&
    marketQuote.quote.amountIn === quoteReq.amountIn &&
    marketQuote.quote.tokenIn.toLowerCase() === quoteReq.tokenIn.toLowerCase() &&
    marketQuote.quote.tokenOut.toLowerCase() === quoteReq.tokenOut.toLowerCase()
      ? marketQuote.quote
      : null;
  // Auto slippage = the pair's band + headroom for the gas estimate, scaled by gas's
  // share of THIS ticket (lib/quote autoSlippageBps): small tickets need more.
  const autoSlippage = autoSlippageBps(defaultSlippageBps(chainId, ticket.market.base, ticket.market.quote), fitQuote);
  const slippageBps = slippageBpsFor(slippage, autoSlippage);
  const termsOf = useCallback(
    (fq: FillerQuote | null) =>
      fq && payPinned && recvPinned ? quotedTerms(fq, { payDecimals: payPinned.decimals, recvDecimals: recvPinned.decimals, slippageBps }) : undefined,
    [payPinned, recvPinned, slippageBps],
  );
  const terms = useMemo(() => termsOf(fitQuote), [termsOf, fitQuote]);

  const planWith = useCallback(
    (quoted: ReturnType<typeof termsOf>) =>
      q && pool.book
        ? planTicket({
            q,
            mid: pool.book.mid,
            mode: ticket.mode,
            side: ticket.side,
            amount: ticket.amount,
            limit: ticket.limit,
            slices: ticket.slices,
            everyMin: ticket.everyMin,
            floor: floorInputs,
            quoted,
            expiry: ticket.expiry,
          })
        : null,
    [q, pool.book, ticket.amount, ticket.everyMin, ticket.limit, ticket.mode, ticket.side, ticket.slices, ticket.expiry, floorInputs],
  );
  const plan: TicketPlan | null = useMemo(() => planWith(terms), [planWith, terms]);
  const rfq = plan?.kind === "market" && plan.quoted && fitQuote && recvPinned ? quoteView(fitQuote, plan.quoted, recvPinned.decimals) : null;
  const quoteStatus: "quoted" | "loading" | "fallback" | "off" = !quoteReq ? "off" : rfq ? "quoted" : marketQuote.loading ? "loading" : "fallback";

  /** The pay token itself, wei (WRBTC for a WRBTC ticket — what the wrap tops up). */
  const payTokenWei = balanceWei(ticket.payToken);
  const autoWrap = ticket.payToken === wrappedSymbol;
  /** What the ticket can spend, wei: the token, plus RBTC above the gas reserve when auto-wrapping. */
  const payWei = spendableWei(ticket.payToken);

  // PRE-AUDIT POLICY: fund exactly this ticket and nothing more — both legs,
  // the ERC-20 approval to Permit3 and the Permit3 book grant to Settlement
  // (A-IMMUT-1), each set to exactly what the ticket signs. Capped at the raw
  // balance so "max" never commits more than the wallet holds (G-TS_SIGN-7).
  const requiredWei = useMemo(
    () => (plan && payMeta.decimals !== undefined ? requiredInputWei(plan, payMeta.decimals, payWei) : 0n),
    [plan, payMeta.decimals, payWei],
  );

  // Exact comparison in wei — a float compare of a number with itself could
  // never see a "max" that rounded above the balance.
  const overBalance =
    (payWei !== undefined && requiredWei > payWei) || exceedsBalance(ticket.amountStr, payMeta.decimals, payWei);
  // Pinned pay tokens are ERC-20s (WRBTC, not RBTC), so "Max" is the whole spendable
  // balance — for WRBTC that already holds the RBTC gas reserve back (wrapSpendableWei).
  const maxAmount = (() => {
    if (payWei === undefined || payMeta.decimals === undefined) return undefined;
    const all = formatUnits(maxSpendableWei(payWei, false), payMeta.decimals);
    // "Max" never goes past the per-order pre-audit cap (floored to 6 decimals).
    if (!betaCap || capPx === undefined || !(capPx > 0)) return all;
    const room = Math.floor((Math.min(betaCap.capUsd, betaCap.leftUsd) / capPx) * 1e6) / 1e6;
    return room < Number(all) ? String(room) : all;
  })();
  // 25 % / 50 % of the same spendable figure, exact in wei (floored).
  const quickAmounts = useMemo(() => {
    if (payWei === undefined || payMeta.decimals === undefined) return undefined;
    const spend = maxSpendableWei(payWei, false);
    if (spend <= 0n) return undefined;
    const at = (pct: bigint) => formatUnits((spend * pct) / 100n, payMeta.decimals!);
    return { 25: at(25n), 50: at(50n) };
  }, [payWei, payMeta.decimals]);

  // MARKET figures: the filler's quote when there is one — every number on the form
  // and the book's quote line come from it; the ladder walk only without a quote.
  const figures = useMemo(
    () =>
      // While a quote for THIS ticket is on its way there is no price to show: the
      // ladder walk is a different (and for small / multi-hop tickets far-off)
      // number, and flashing it before the quote replaced it read as a wrong quote.
      // The form shows a loader instead; the ladder is only the fallback once the
      // quote has failed.
      ticket.mode !== "market" || ticket.amount <= 0 || quoteStatus === "loading" || tooSmall
        ? null
        : marketFigures({
            side: ticket.side,
            rfq,
            ladder: q,
            fallbackMinOut: plan?.kind === "market" && !plan.quoted ? plan.minOut : null,
            fallbackGas: plan?.kind === "market" && !plan.quoted && plan.floor ? plan.floor.gasCostOut : null,
            mid: pool.book?.mid ?? null,
          }),
    [ticket.mode, ticket.amount, ticket.side, rfq, q, plan, pool.book?.mid, quoteStatus, tooSmall],
  );
  const bookMarker: BookMarker | null = figures
    ? {
        side: ticket.side === "sell" ? "bid" : "ask",
        price: figures.price,
        minPrice: figures.minPrice,
        label: figures.basis === "quote" ? t("Your quote") : t("Book estimate"),
        via: figures.basis === "quote" ? t("via {source}", { source: sourceName(figures.source) }) : t("no filler quote"),
        amount: `≈ ${fmtAmt(figures.receive)} ${ticket.recvToken}`,
      }
    : null;
  const nativeBalance = rawBalances.native !== undefined ? Number(formatUnits(rawBalances.native, 18)) : undefined;

  const allowanceState = useAllowance({
    provider: wallet.provider,
    owner: wallet.address,
    chainId,
    onChain,
    token: payMeta.address ?? null,
    deployment: deployment ? { permit3: deployment.permit3, settlement: deployment.settlement } : null,
    autoWrap: autoWrap ? { nativeSymbol } : null,
    onBalancesChanged: rawBalances.refresh,
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const funding = allowanceState.funding;
  const wrapSource =
    autoWrap && payTokenWei !== undefined && rawBalances.native !== undefined
      ? { tokenBalance: payTokenWei, nativeBalance: rawBalances.native, nativeSymbol }
      : undefined;
  const fundingPlan =
    funding && plan && (!autoWrap || wrapSource) ? planFunding(funding, requiredWei, plan.fundingTtlSeconds, nowSec, wrapSource) : undefined;
  const requiredHuman = payMeta.decimals !== undefined ? Number(formatUnits(requiredWei, payMeta.decimals)) : 0;

  // GASLESS funding (lib/permit.ts): for a pay token with an EIP-2612 permit, a
  // signature next to the order replaces the approve + grant transactions — the
  // filler relays it. On by default where offered; "use approvals instead" opts out.
  const [gaslessChosen, setGaslessChosen] = useState(true);
  // ANY ERC-2612 token, not only the pinned ones: the domain is reconstructed and
  // proven against the token's own DOMAIN_SEPARATOR (lib/permit detectPermitDomain).
  const [permitDomainOf, setPermitDomainOf] = useState<Record<string, boolean>>({});
  const permitKey = payMeta.address ? `${chainId}:${payMeta.address.toLowerCase()}` : "";
  useEffect(() => {
    if (!permitKey || !payMeta.address || permitDomainOf[permitKey] !== undefined) return;
    if (gaslessDomain(chainId, payMeta.address)) {
      setPermitDomainOf((m) => ({ ...m, [permitKey]: true }));
      return;
    }
    const config = chainById(chainId);
    if (!wallet.provider || !config || !onChain) return;
    const reader = createPublicClient({ chain: config.chain, transport: custom(wallet.provider) }) as unknown as Reader;
    let alive = true;
    void detectPermitDomain(reader, chainId, payMeta.address).then((d) => {
      if (alive) setPermitDomainOf((m) => ({ ...m, [permitKey]: d !== undefined }));
    });
    return () => {
      alive = false;
    };
  }, [permitKey, payMeta.address, chainId, wallet.provider, onChain, permitDomainOf]);
  const gasless = planGasless(funding, {
    permitSupported: deployment !== null && permitDomainOf[permitKey] === true,
    needsWrap: fundingPlan?.steps.some((st) => st.kind === "wrap") ?? false,
    multiOrder: plan?.kind === "twap",
    covered: fundingPlan?.covered ?? false,
  });
  const gaslessActive = gasless.available && gaslessChosen;
  useEffect(() => setQuoteWithPermit(gaslessActive), [gaslessActive]);

  const allowance: AllowanceView = {
    spender: deployment ? deployment.permit3 : null,
    required: requiredHuman,
    current:
      funding !== undefined && payMeta.decimals !== undefined
        ? // The surface this maker's plan uses: the direct approval to Settlement, or
          // the approval to Permit3 for a strict-mode maker (lib/funding).
          Number(formatUnits(funding.strict ? funding.erc20Allowance : (funding.directAllowance ?? 0n), payMeta.decimals))
        : undefined,
    covered: (fundingPlan?.covered ?? false) || gaslessActive,
    gasless:
      gasless.available || gasless.reason
        ? { available: gasless.available, selected: gaslessActive, reason: gasless.reason, select: setGaslessChosen }
        : null,
    trims: fundingPlan?.trims ?? false,
    buttonLabel: fundingButtonLabel(fundingPlan ?? { steps: [], trims: false }, {
      amount: fmtAmt(requiredHuman),
      token: ticket.payToken,
      nativeSymbol,
    }),
    buttonParts: fundingButtonParts(fundingPlan ?? { steps: [], trims: false }, {
      amount: fmtAmt(requiredHuman),
      token: ticket.payToken,
      nativeSymbol,
    }),
    remaining: fundingPlan?.steps.length ?? 0,
    wrap:
      fundingPlan?.steps[0]?.kind === "wrap"
        ? { amount: fmtWei(fundingPlan.steps[0].amount), reserve: fmtWei(WRAP_GAS_RESERVE_WEI), nativeSymbol }
        : null,
    blocked: fundingPlan?.blocked ?? null,
    leftover: funding !== undefined && hasLeftover(funding, nowSec),
    mismatch: allowanceState.mismatch,
    approving: allowanceState.busy,
    error: allowanceState.error,
    approve: () => plan && void allowanceState.fund(requiredWei, plan.fundingTtlSeconds),
    tx: allowanceState.tx,
    revoke: () => void allowanceState.revoke(),
  };

  const [signing, setSigning] = useState(false);
  /** The order card's in-flight phase, before the book has a row for it. */
  const [signPhase, setSignPhase] = useState<"signing" | "funding" | "held" | "posting" | null>(null);
  // SIGN WHILE FUNDING MINES (task 32): a ticket that still needs funding transactions is
  // signed as soon as they are broadcast, and posted when the last receipt lands (the book
  // refuses an order with nothing fillable yet). If the funding does not complete (a
  // rejected or failed step), the signed order is HELD: the form offers only the missing
  // step, and the order posts as soon as the funding covers it, with no new signature.
  const heldRef = useRef<((ok: boolean) => void) | null>(null);
  const [held, setHeld] = useState(false);
  const releaseHeld = useCallback((ok: boolean) => {
    const resolve = heldRef.current;
    heldRef.current = null;
    setHeld(false);
    resolve?.(ok);
  }, []);
  const fundingCovered = fundingPlan?.covered ?? false;
  useEffect(() => {
    if (held && fundingCovered) releaseHeld(true);
  }, [held, fundingCovered, releaseHeld]);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [signError, setSignError] = useState<string | null>(null);
  const [connectRequest, setConnectRequest] = useState(0);
  // CHAIN SWITCH ON SIGN (2026-10-21): nothing in the app needs the wallet on Rootstock
  // until the user signs or sends something (reads go over the public RPC). Every such
  // action, clicked while the wallet is elsewhere, asks the wallet to switch instead.
  const switchFirst = wallet.address && !onChain ? () => void wallet.switchChain(chainId) : null;
  // The page on screen, kept in the URL hash (#dashboard, #solver) so it can be linked and survives a reload.
  const [view, setView] = useState<AppView>(() => (typeof location !== "undefined" ? viewOfHash(location.hash) : "trade"));
  const showView = useCallback((v: AppView) => {
    setView(v);
    history.replaceState(null, "", v === "trade" ? `${location.pathname}${location.search}` : `#${v}`);
  }, []);
  // The operator page's roles and balances: read only for a connected wallet; the tab shows only with a role.
  const solverAdmin = useSolverAdmin(chainId, wallet.address, wallet.provider, onChain);
  useEffect(() => {
    const onHash = () => setView(viewOfHash(location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const [riskOpen, setRiskOpen] = useState(false);
  const { acknowledged, accept } = useAcknowledgement();

  // A receipt describes one ticket; switching market, side or type makes it stale (and a
  // held order with it: it was signed for the ticket that is gone).
  useEffect(() => {
    setReceipt(null);
    setSignError(null);
    releaseHeld(false);
  }, [ticket.marketId, ticket.side, ticket.mode, releaseHeld]);

  /**
   * Build the EIP-712 order for one spec on one market, and have the wallet sign it.
   *
   * Token addresses and decimals come from the PINNED config for that market,
   * never from an indexer or a token list (G-TS_SIGN-1). The domain is the
   * deployment's — chain id plus the Settlement address — so the signature is
   * bound to one deployment. With nothing deployed the zero address stands in:
   * the wallet still signs, the order still hashes to the value the contract
   * would compute, and the receipt says plainly that no filler can use it.
   */
  const signDraft = useCallback(
    async (
      spec: SliceSpec & {
        marketId: string;
        side: Side;
        orders?: number;
        signedSlices?: number;
        kind: "market" | "limit" | "twap";
        /** Sign PULL delivery whatever the market's default: the filler's `auto` quote came back pull. */
        pull?: boolean;
        /** The quote's strategy: a `route` pull quote signs the solver's soft window, an `inventory` one plain pull (config/deploymentConfig.ts `signedDelivery`). */
        quoteStrategy?: string;
        /** Receive the raw native coin: the NativeBalance view (direct) or the NativeUnwrapModule shape (pull). */
        nativeOut?: NativeOutShape | undefined;
        /**
         * Signed while its funding mines: what the wallet WILL hold of the pay token once it
         * lands (the funded input). The input cap reads at least this, never the pre-wrap
         * balance (which would shrink the order and scale its outputs).
         */
        fundedWei?: bigint;
      },
    ): Promise<SignedOrder> => {
      if (!signer || !wallet.address) throw new Error(t("wallet not connected"));
      const market = marketById(spec.marketId);
      const paySymbol = spec.side === "sell" ? market.base : market.quote;
      const recvSymbol = spec.side === "sell" ? market.quote : market.base;
      const pay = pinnedToken(market.chainId, paySymbol);
      const recv = pinnedToken(market.chainId, recvSymbol);
      if (!pay || !recv) throw new Error(`no pinned token for ${paySymbol}/${recvSymbol}`);

      // WORD-PACKED NONCE (lib/nonces.ts): the lowest bit of the maker's current
      // bitmap word that is clear on-chain, on none of their open orders, and not
      // handed out before — read and reserved right here, just before the wallet
      // prompt. At or above `minValidNonce` (a nonce below the watermark is dead on
      // arrival, G-TS_SIGN-3) and below 2^255. No wallet / a failed bitmap read: the
      // uniform random draw above the watermark, as before.
      const maker = wallet.address;
      const config = chainById(chainId);
      const reader =
        deployment && wallet.provider && config
          ? (createPublicClient({ chain: config.chain, transport: custom(wallet.provider) }) as unknown as Reader)
          : null;
      const { nonces, minValidNonce } = await appNonces.allocate({
        chainId,
        settlement: deployment?.settlement ?? zeroAddress,
        maker,
        count: 1,
        chain:
          reader && deployment
            ? {
                minValidNonce: () => readMinValidNonce(reader, deployment.settlement, maker),
                word: (w) => readNonceWord(reader, deployment.settlement, maker, w),
              }
            : null,
        open: openOrderNonces(orderbook.orders(), maker),
      });
      const held0 = balanceWei(paySymbol);
      const raw = spec.fundedWei !== undefined && (held0 === undefined || held0 < spec.fundedWei) ? spec.fundedWei : held0;

      // The module shape is pull (no solver, no window); the NativeBalance shape keeps the
      // market's DIRECT solver — the one that unwraps and sends the coin. Pull markets: the
      // solver's soft window, then open to all (B13). A quote that came back PULL: plain
      // pull for the inventory, the quoting solver's window for the route (task 32).
      const delivery = signedDelivery(deployment, spec.marketId, { pull: spec.pull, quoteStrategy: spec.quoteStrategy, nativeOut: spec.nativeOut });
      const draft = buildOrder({
        maker: wallet.address,
        side: spec.side,
        pay,
        recv,
        solver: delivery.solver,
        exclusivity: delivery.exclusivity,
        ...(spec.nativeOut ? { nativeOut: spec.nativeOut } : {}),
        amountIn: spec.amountIn,
        targetOut: spec.targetOut,
        minOut: spec.minOut,
        ttlSeconds: spec.ttlSeconds,
        decaySeconds: spec.decaySeconds,
        // Split the LIVE balance over the orders still to be signed, not the
        // ticket's total: slices that already filled have left the wallet.
        // buildOrder scales the outputs if this cap binds (G-TS_SIGN-7).
        maxIn: sliceCap(raw, spec.orders ?? 1, spec.signedSlices ?? 0),
        minValidNonce,
        nonce: nonces[0],
        // FILL-ONCE for market tickets only (lib/nonces.ts `fillOnceFor`): all-or-nothing,
        // and its fill flips a bit in the packed nonce word instead of a fresh slot.
        fillOnce: fillOnceFor(spec.kind),
      });

      const domain = deployment ?? { chainId, settlement: zeroAddress, permit3: zeroAddress };
      const sig = await signOrder(signer, draft.order, domain);
      return { order: draft.order, sig, hash: draft.hash, deployment: domain, deployed: deployment !== null };
    },
    [balanceWei, chainId, deployment, signer, wallet.address, wallet.provider],
  );

  const planNow = plan;
  /**
   * Sign the ticket and post it. `funding` (fund-and-sign, task 32): the order is signed
   * while its funding transactions mine; `signed()` tells the funding flow the signature is
   * done (it may re-prompt a missing step only then), and the order is posted once `done`
   * says the funding completed, else held until it does.
   */
  const signTicket = useCallback(async (funding?: FundingGate) => {
    if (!q || !planNow) {
      funding?.signed();
      return;
    }
    // Wait for the funding (the signature is done), holding the signed order when it does
    // not complete: a market ticket for ~3 blocks (its quote goes stale), anything else until
    // a minute before it expires. False = not posted.
    const funded = (expiry: bigint, market: boolean): Promise<boolean> =>
      afterFunding(
        funding,
        () =>
          new Promise<boolean>((resolve) => {
            heldRef.current = resolve;
            setHeld(true);
            const untilExpiry = Number(expiry) * 1000 - Date.now() - 60_000;
            const ms = Math.max(0, market ? Math.min(HOLD_MARKET_MS, untilExpiry) : untilExpiry);
            setTimeout(() => {
              if (heldRef.current === resolve) releaseHeld(false);
            }, ms);
          }),
        setSignPhase,
      );
    setSigning(true);
    setSignPhase("signing");
    setReceipt(null);
    setSignError(null);
    try {
      const { marketId, side, payToken, recvToken, amount } = ticket;
      // A quoted market ticket re-quotes right before the wallet prompt, so the order
      // starts at a price at most one request old; a failed re-quote signs the
      // gas-floor fallback rather than a stale quote.
      let plan = planNow;
      let quoted = false;
      // The delivery the quote was priced for: an `auto` request may come back PULL (the
      // filler's inventory beat its route), and the order must then be signed as pull.
      let pull = false;
      // …and which strategy priced it: a ROUTE pull quote signs the solver's window.
      let quoteStrategy: string | undefined;
      let nativeOut = nativeOutActive ? nativeOutShape : undefined;
      if (plan.kind === "market" && quoteReq) {
        const fresh = await marketQuote.refresh();
        plan = planWith(termsOf(fresh)) ?? plan;
        quoted = !!plan.quoted;
        pull = quoted && quoteReq.delivery === "auto" && fresh?.delivery === "pull";
        if (pull) quoteStrategy = fresh?.strategy;
        // RBTC out: the shape the quote priced (the filler's reserve fills the unwrap item,
        // its routes the NativeBalance view). Unquoted, the market's own shape.
        if (quoted && nativeOutActive && fresh?.nativeShape === "unwrap") {
          if (!unwrapModule) throw new Error(t("quote: priced RBTC through the unwrap module, which this deployment does not name"));
          nativeOut = { module: unwrapModule };
        }
      }
      const undeployed = deployment === null ? t(" · domain not deployed") : "";
      const spec: SliceSpec = {
        amountIn: plan.amountIn,
        targetOut: plan.targetOut,
        minOut: plan.minOut,
        ttlSeconds: plan.ttlSeconds,
        decaySeconds: plan.decaySeconds,
      };

      if (plan.kind === "twap") {
        // A TWAP is N independent orders on a schedule, so only the slice that
        // is due can be signed now. Each later slice is signed — by the maker,
        // from the Open orders row — when it comes due, and only a signed
        // slice can fill.
        const signed = await signDraft({ ...spec, marketId, side, orders: plan.orders, kind: "twap", ...(funding ? { fundedWei: funding.fundedWei } : {}) });
        if (!(await funded(signed.order.expiry, false))) throw new Error(t("The funding did not complete, so the signed order was not posted. Sign it again"));
        setSignPhase("posting");
        const order = await orderbook.place({
          marketId,
          side,
          type: "twap",
          size: plan.restingBase,
          price: plan.price,
          ttlMs: ticket.slices * ticket.everyMin * 60_000 + 60_000,
          slices: { total: ticket.slices, everyMin: ticket.everyMin },
          sliceSpec: spec,
          signed,
        });
        setReceipt({
          hash: order.id,
          headline: t("{amount} {token} in {slices} slices, {every} min apart", {
            amount: fmtAmt(amount),
            token: payToken,
            slices: ticket.slices,
            every: ticket.everyMin,
          }),
          detail: t("slice 1 signed at {price} {pair}; sign each later slice from Open orders when it comes due", {
            price: fmtPrice(plan.price, tick),
            pair: `${ticket.market.quote}/${ticket.market.base}`,
          }),
          note: `${
            BOOK_IS_REMOTE
              ? t("slice 1 of {slices} signed · posted to the orderbook", { slices: ticket.slices })
              : t("slice 1 of {slices} signed · simulated book", { slices: ticket.slices })
          }${undeployed}`,
        });
        ticket.clearAmount();
        allowanceState.refresh();
        rawBalances.refresh();
        return;
      }

      // Sign FIRST. Nothing is recorded — no fill, no row — until there is a
      // signature behind it, so a declined or failed signature leaves no
      // phantom trade in the history (G-TS_SIGN-3, G-TS_SIGN-15).
      let signed = await signDraft({ ...spec, marketId, side, kind: plan.kind, pull, quoteStrategy, nativeOut, ...(funding ? { fundedWei: funding.fundedWei } : {}) });
      // Gasless funding: a second prompt, the ERC-2612 permit for exactly this order's
      // input, valid until the order's own expiry. It rides with the order to the book.
      if (gaslessActive && deployment && wallet.address && signer && wallet.provider && payMeta.address) {
        const config = chainById(chainId);
        if (!config) throw new Error(`no chain config for ${chainId}`);
        const reader = createPublicClient({ chain: config.chain, transport: custom(wallet.provider) }) as unknown as Reader;
        const erc2612Permit = await signGaslessPermit(signer, reader, {
          chainId,
          token: payMeta.address,
          owner: wallet.address,
          settlement: deployment.settlement,
          order: signed.order,
        });
        signed = { ...signed, erc2612Permit };
      }
      if (!(await funded(signed.order.expiry, plan.kind === "market"))) throw new Error(t("The funding did not complete, so the signed order was not posted. Sign it again"));
      let hash: string = signed.hash;
      setSignPhase("posting");

      if (plan.kind === "limit" && ticket.limit) {
        const order = await orderbook.place({
          marketId,
          side,
          type: "limit",
          size: plan.crossedBase + plan.restingBase,
          filled: plan.crossedBase,
          price: ticket.limit,
          // The chosen expiry (lib/plan EXPIRY_OPTIONS) — the order's own `expiry` is the same value.
          ttlMs: plan.ttlSeconds * 1000,
          signed,
        });
        hash = order.id;
      } else if (BOOK_IS_REMOTE) {
        // On a REAL book a market order is only a market order if a filler can
        // see it: post it like any other signed order (a short dutch auction).
        // It shows as a row until a filler takes it or it expires.
        const order = await orderbook.place({
          marketId,
          side,
          // Shown as "Market" — a short Dutch auction from the quote, not a resting limit.
          type: "market",
          size: plan.crossedBase,
          price: q.avg > 0 ? q.avg : plan.price,
          ttlMs: plan.ttlSeconds * 1000,
          signed,
        });
        hash = order.id;
      }
      // The crossing part of the SIGNED order, as the simulated book fills it.
      // (A real book ignores this: it fills when a real filler fills it.)
      if (plan.crossedBase > 0) {
        orderbook.recordTake({ marketId, side, size: plan.crossedBase, price: q.avg, bySource: q.bySource });
      }

      const postedAt = Date.now();
      setReceipt({
        hash,
        ...(BOOK_IS_REMOTE && plan.kind !== "limit"
          ? { market: { createdAt: postedAt, expiresAt: postedAt + plan.ttlSeconds * 1000, decaySeconds: plan.decaySeconds } }
          : {}),
        headline: quoted
          ? t("{pay} → ≈ {target} {token} (at least {min})", {
              pay: `${fmtAmt(plan.amountIn)} ${payToken}`,
              target: fmtAmt(plan.targetOut),
              token: recvToken,
              min: fmtAmt(plan.minOut),
            })
          : t("{pay} → at least {min} {token}", { pay: `${fmtAmt(plan.amountIn)} ${payToken}`, min: fmtAmt(plan.minOut), token: recvToken }),
        detail: q.resting
          ? t("{what} at {price}", { what: restingLabel(q.resting).toLowerCase(), price: fmtPrice(q.resting.price, tick) })
          : undefined,
        note: `${
          BOOK_IS_REMOTE
            ? quoted
              ? t("signed at the filler's quote · posted to the orderbook. It fills at the quote within a block or two, down to your minimum if the price moves; not filled after ~2 blocks? cancel and re-quote")
              : plan.kind === "limit"
                ? t("signed · posted to the orderbook at your limit; fills whenever the market, net of the filler's network fee, reaches it (lives {expiry})", {
                    expiry: expiryLabel(ticket.expiry),
                  })
                : t("signed · posted to the orderbook · awaiting a filler; fills appear when they settle on-chain")
            : plan.kind === "limit"
              ? t("signed · resting in the simulated book")
              : t("signed · settlement simulated, nothing was broadcast")
        }${undeployed}`,
      });
      ticket.clearAmount();
      allowanceState.refresh();
      rawBalances.refresh();
    } catch (e) {
      // A rejected signature is a normal outcome, not a crash — say what
      // happened and leave the ticket exactly as it was.
      setReceipt(null);
      setSignError(errorText(e));
    } finally {
      // A signature that failed or was rejected releases the funding flow too.
      funding?.signed();
      setSigning(false);
      setSignPhase(null);
    }
  }, [allowanceState, deployment, planNow, q, signDraft, tick, ticket, quoteReq, marketQuote, planWith, termsOf, rawBalances, gaslessActive, wallet.address, wallet.provider, signer, payMeta.address, chainId, nativeOutActive, nativeOutShape, unwrapModule, releaseHeld]);
  const sign = useCallback(() => void signTicket(), [signTicket]);

  /**
   * FUND, AND SIGN WHILE IT MINES (task 32): send every missing funding transaction back to
   * back (one prompt where the wallet batches), ask for the order signature as soon as they
   * are broadcast, and post the order when the last receipt lands. One click, and the maker's
   * part ends with the signature; the wait is shown as "funding, then posting".
   */
  const fundAndSign = useCallback(async () => {
    if (!plan || requiredWei <= 0n) return;
    const ttl = plan.fundingTtlSeconds;
    await fundThenSign({ fund: (opts) => allowanceState.fund(requiredWei, ttl, opts), signAndPost: signTicket, fundedWei: requiredWei });
  }, [plan, requiredWei, allowanceState, signTicket]);

  const [orderError, setOrderError] = useState<string | null>(null);

  /**
   * SOFT cancel: a signed EIP-712 retraction, free and instant, and ADVISORY —
   * books that honour it stop distributing the order, but the signature stays
   * valid on-chain until expiry, so anyone already holding it can still fill
   * it. Without a signer (wallet disconnected or on another chain) nothing is
   * done: an unsigned eviction would only hide the order from its own maker
   * (G-TS_SIGN-4). The row stays, marked, until expiry or a hard cancel.
   */
  const cancel = useCallback(
    async (o: RestingOrder) => {
      setOrderError(null);
      const domain = o.signed?.deployment ?? deployment;
      if (wallet.address && !onChain) return void wallet.switchChain(chainId);
      if (!signer || !wallet.address || !domain) {
        setOrderError(t("Connect a wallet on {chain} to sign a cancel", { chain: chainLabel(marketById(o.marketId).chainId) }));
        return;
      }
      try {
        const hashes = (o.signedOrders ?? (o.signed ? [o.signed] : [])).map((x) => x.hash);
        const message = buildSoftCancel(wallet.address, hashes.length ? hashes : [o.id as `0x${string}`]);
        const sig = await signSoftCancel(signer, message, domain);
        await orderbook.cancel(o.id, { cancel: message, sig });
      } catch (e) {
        // Declining the cancel signature leaves the order where it was.
        setOrderError(errorText(e));
      }
    },
    [deployment, signer, wallet, onChain, chainId],
  );

  /**
   * UNWRAP: `WRBTC.withdraw(balance)` — the whole wrapped balance back to RBTC, one
   * transaction, behind a confirm. WRBTC that a resting order sells is not held
   * back: unwrapping it leaves that order unfillable, which the prompt says.
   */
  const [unwrapTx, dispatchUnwrap] = useReducer(txReducer, IDLE);
  const unwrapping = inFlight(unwrapTx);
  const wrappedWei = wrappedSymbol ? balanceWei(wrappedSymbol) : undefined;
  const unwrap = useCallback(async () => {
    const address = wrappedSymbol ? pinnedToken(chainId, wrappedSymbol)?.address : undefined;
    const config = chainById(chainId);
    if (wallet.address && !onChain) return void wallet.switchChain(chainId);
    if (!wallet.provider || !wallet.address || !onChain || !address || !config || !wrappedWei || wrappedWei <= 0n) return;
    const amount = fmtWei(wrappedWei);
    const ok = window.confirm(
      t("Unwrap {amount} {wrapped} to {native}?\n\nOne transaction (WRBTC.withdraw). Orders that sell {wrapped} cannot fill without it.", {
        amount,
        wrapped: wrappedSymbol ?? "",
        native: nativeSymbol,
      }),
    );
    if (!ok) return;
    const account = wallet.address;
    const provider = wallet.provider;
    try {
      const call = unwrapCall(address as Address, wrappedWei);
      const client = createWalletClient({ account, chain: config.chain, transport: custom(provider) });
      const reader = createPublicClient({ chain: config.chain, transport: custom(provider) });
      // wallet → submitted → confirming → confirmed / failed, shown under the wallet strip.
      await runTx(dispatchUnwrap, { label: t("Unwrap {amount} {wrapped}", { amount, wrapped: wrappedSymbol ?? "" }), step: 1, of: 1 }, {
        send: async () => client.sendTransaction({ to: call.to, data: call.data, chain: config.chain, account, ...(await userTxGas(reader, config.chain.id)) }),
        wait: (hash) => reader.waitForTransactionReceipt({ hash }),
        blockNumber: () => reader.getBlockNumber(),
      });
    } catch {
      // the status line says what happened
    } finally {
      rawBalances.refresh();
      allowanceState.refresh();
    }
  }, [wrappedSymbol, chainId, wallet, onChain, wrappedWei, nativeSymbol, rawBalances, allowanceState]);

  /**
   * HARD cancel: `Settlement.cancelOrders(nonces)` for every signed order
   * behind the row — one transaction, after which no filler can settle them.
   */
  const [cancelTx, dispatchCancel] = useReducer(txReducer, IDLE);
  const [cancelling, setCancelling] = useState<RestingOrder | null>(null);
  const hardCancel = useCallback(
    async (o: RestingOrder) => {
      if (inFlight(cancelTx)) return;
      setOrderError(null);
      setCancelling(o);
      const signedOrders = o.signedOrders ?? (o.signed ? [o.signed] : []);
      const settlement = signedOrders[0]?.deployment.settlement;
      if (wallet.address && !onChain) {
        setCancelling(null);
        return void wallet.switchChain(chainId);
      }
      if (!wallet.provider || !wallet.address || !onChain || !settlement || !signedOrders[0]?.deployed) {
        setOrderError(t("On-chain cancel needs a deployed Settlement and a wallet on its chain"));
        return;
      }
      const config = chainById(signedOrders[0].deployment.chainId);
      if (!config) return;
      const account = wallet.address;
      try {
        const client = createWalletClient({ account, chain: config.chain, transport: custom(wallet.provider) });
        const reader = createPublicClient({ chain: config.chain, transport: custom(wallet.provider) });
        await runTx(dispatchCancel, { label: t("Cancel on-chain {id}…", { id: o.id.slice(0, 10) }), step: 1, of: 1 }, {
          send: async () => {
            const tx = await client.sendTransaction({
              to: settlement as Address,
              data: encodeCancelOrders(signedOrders.map((x) => x.order.nonce)),
              chain: config.chain,
              account,
              ...(await userTxGas(reader, config.chain.id)),
            });
            // Broadcast: from here a consumed nonce of these orders is OUR cancel,
            // not a fill-once fill (lib/orderLifecycle.ts `chainFillOutcome`).
            orderbook.markHardCancelSent?.(o.id);
            return tx;
          },
          wait: (hash) => reader.waitForTransactionReceipt({ hash }),
          blockNumber: () => reader.getBlockNumber(),
        });
        orderbook.confirmHardCancel(o.id);
      } catch {
        // the status line (cancelTx) says what happened
      }
    },
    [onChain, wallet, chainId, cancelTx],
  );

  /** Sign a TWAP's next due slice — the same order as slice 1, on a fresh nonce. */
  const signSlice = useCallback(
    async (o: RestingOrder) => {
      setOrderError(null);
      if (wallet.address && !onChain) return void wallet.switchChain(chainId);
      if (!o.sliceSpec || !o.slices) return;
      try {
        const signedSlices = o.signedOrders?.length ?? (o.signed ? 1 : 0);
        const signed = await signDraft({
          ...o.sliceSpec,
          marketId: o.marketId,
          side: o.side,
          orders: o.slices.total,
          signedSlices,
          kind: "twap",
        });
        await orderbook.addSlice(o.id, signed);
      } catch (e) {
        setOrderError(errorText(e));
      }
    },
    [signDraft, wallet, onChain, chainId],
  );

  // The order card's one status line: the in-flight phase until the book holds the
  // order, then whatever the book / chain says about it (lib/orderLifecycle).
  const deliveryShown =
    nativeOutActive && fitQuote?.nativeShape === "unwrap" ? { direct: false, windowSeconds: 0, overrideBps: 0 } : marketDelivery;
  const orderLine: PhaseLine | null = signPhase
    ? phaseLine({ kind: signPhase })
    : receipt
      ? phaseLine(orderPhase(receipt.hash, allOrders, fills))
      : null;

  // A market order's live track (Posted → Matching → Fill sent → Filled + ETA): the
  // book row's own times when it still has one, else what the ticket recorded.
  const marketTrackArgs = (() => {
    if (!receipt?.market) return null;
    const h = receipt.hash.toLowerCase();
    const row = allOrders.find((o) => o.id.toLowerCase() === h);
    return {
      phase: orderPhase(receipt.hash, allOrders, fills),
      createdAt: row?.createdAt ?? receipt.market.createdAt,
      expiresAt: row?.expiresAt ?? receipt.market.expiresAt,
      decaySeconds: receipt.market.decaySeconds,
      ...(row?.pendingFill?.sentAt ? { sentAt: row.pendingFill.sentAt } : {}),
    };
  })();

  const tickOf = useCallback((marketId: string) => ticks[marketId] ?? 4, [ticks]);

  // Signing is gated on the wallet being connected and on the right chain — the
  // order is chain-bound, so a signature from the wrong one is not a near miss.
  const gate: Gate | null = !wallet.address
    ? { label: t("Connect wallet"), action: () => setConnectRequest((n) => n + 1) }
    : !onChain
      ? { label: t("Switch to {chain}", { chain: chainLabel(chainId) }), action: () => void wallet.switchChain(chainId) }
      : null;

  // `partial` is its own state: the book on screen is real, but one venue has
  // not reported yet — which is not the same as stale data or a dead feed.
  const live: "live" | "stale" | "down" = pool.error
    ? "down"
    : pool.partial || (pool.age !== null && pool.age > STALE_MS)
      ? "stale"
      : "live";

  return (
    <>
      <PreAuditStrip onDetails={() => setRiskOpen(true)} />

      <Header
        chainId={chainId}
        onChainChange={ticket.setChain}
        wallet={wallet}
        block={pool.book?.block ?? null}
        live={live}
        theme={theme}
        onToggleTheme={toggleTheme}
        requestConnect={connectRequest}
        view={view}
        onView={showView}
        solverTab={solverAdmin.access}
      />

      {view === "dashboard" ? (
        <main>
          <Dashboard chainId={chainId} usdOf={usdOf} />
        </main>
      ) : view === "solver" ? (
        <main>
          <SolverAdmin chainId={chainId} wallet={wallet} admin={solverAdmin} onChain={onChain} />
        </main>
      ) : (
      <main>
        {promotionRunsOn(chainId) ? (
          <RaffleNotice
            chainId={chainId}
            address={wallet.address}
            signer={signer}
            onConnect={() => setConnectRequest((n) => n + 1)}
            {...(switchFirst ? { onSwitch: switchFirst } : {})}
          />
        ) : (
          chainId === 30 && <OnrampLink />
        )}


        <div className="deck">
          <OrderForm
            usdOf={usdOf}
            tooSmall={tooSmall}
            betaCap={betaCap}
            {...(fillGasUsd !== undefined ? { fillGasUsd } : {})}
            ticket={ticket}
            quote={q}
            tokens={tokens}
            balances={balances}
            payBalances={payMenuBalances}
            tick={tick}
            mid={pool.book?.mid ?? null}
            ready={ready}
            signing={signing}
            receipt={receipt}
            marketTrack={marketTrackArgs}
            orderLine={orderLine}
            chainId={chainId}
            gate={gate}
            allowance={allowance}
            maxAmount={maxAmount}
            {...(quickAmounts ? { quickAmounts } : {})}
            overBalance={overBalance}
            floor={plan?.kind === "market" && plan.floor ? { ...plan.floor, minOut: plan.minOut, targetOut: plan.targetOut } : null}
            figures={figures}
            quoteStatus={quoteStatus}
            quoteError={marketQuote.error}
            slippage={{ setting: slippage, bps: slippageBps, autoBps: autoSlippage, set: setSlippage }}
            recvAddress={tokens.view(ticket.recvToken).address ?? null}
            signError={signError}
            domain={{
              settlement: deployment?.settlement ?? zeroAddress,
              chainLabel: chainLabel(chainId),
              deployed: deployment !== null,
            }}
            delivery={deliveryShown}
            wallet={{ connected: !!wallet.address, onChain, native: { symbol: nativeSymbol, balance: nativeBalance } }}
            autoWrap={
              autoWrap
                ? { symbol: nativeSymbol, value: Number(formatUnits(wrappableWei(rawBalances.native), 18)) }
                : null
            }
            nativeOut={nativeOutAvailable && wrappedSymbol ? { native: nativeSymbol, wrapped: wrappedSymbol, on: nativeOutActive, set: chooseNativeOut } : null}
            unwrap={
              wrappedSymbol && wrappedWei !== undefined && wrappedWei > 0n
                ? { symbol: wrappedSymbol, busy: unwrapping, error: null, tx: unwrapTx, action: () => void unwrap() }
                : null
            }
            onConnect={() => setConnectRequest((n) => n + 1)}
            onSign={sign}
            // Fund, then sign while it mines; while a signed order is held, the button only funds.
            onFundAndSign={held ? undefined : () => void fundAndSign()}
            nativeNote={nativeOutActive && fitQuote?.nativeNote === NATIVE_NO_API_ROUTES ? t("RBTC is priced on the pools: the API routes deliver WRBTC only") : null}
          />
          <OrderBook
            bids={merged.bids}
            asks={merged.asks}
            base={ticket.market.base}
            quote={ticket.market.quote}
            tick={tick}
            side={ticket.side}
            preview={q?.resting ?? null}
            onPickPrice={ticket.takePriceFromLadder}
            loading={pool.loading || pools.loading}
            error={pool.error}
            block={pool.book?.block ?? null}
            venues={pool.book?.venues ?? []}
            status={pool.venues}
            onRetry={pool.refresh}
            marker={bookMarker}
            {...(pool.book?.via ? { via: pool.book.via } : {})}
          />
        </div>

        <Orders
          orders={allOrders}
          fills={fills}
          tickOf={tickOf}
          tokens={tokens}
          onCancel={cancel}
          onHardCancel={hardCancel}
          onSignSlice={signSlice}
          error={orderError}
          cancelTx={cancelTx}
          onRetryCancel={cancelling ? () => void hardCancel(cancelling) : undefined}
          cancelChainId={cancelling ? marketById(cancelling.marketId).chainId : chainId}
          account={wallet.address ?? undefined}
        />
      </main>
      )}

      <footer>
        <p>{t("1delta X · reference interface for UniversalSettlement")}</p>
        <p>
          {tr(
            "Pool rungs are built from live Uniswap v3 tick liquidity via the <oku>Oku API</oku>; token metadata and icons come from <lists>1delta-DAO/token-lists</lists>.",
            {
              oku: (c) => (
                <a href="https://oku.trade/api" target="_blank" rel="noreferrer">
                  {c}
                </a>
              ),
              lists: (c) => (
                <a href="https://github.com/1delta-DAO/token-lists" target="_blank" rel="noreferrer">
                  {c}
                </a>
              ),
            },
          )}{" "}
          {BOOK_IS_REMOTE
            ? t("Signed orders and soft cancels are posted to a live orderbook server; any filler can fill them on-chain, and a fill is shown only once the server reports it from the chain.")
            : t("Order distribution runs against an in-browser mock of the orderbook backend: signatures are real, but resting, fills and soft cancels are simulated locally, nothing is broadcast, and no fill shown here happened on-chain.")}
        </p>
        <p>
          <TermsLink>{t("Prize draw Terms & Conditions")}</TermsLink>
        </p>
      </footer>

      {(!acknowledged || riskOpen) && (
        <PreAuditGate review={acknowledged} onAccept={accept} onClose={() => setRiskOpen(false)} />
      )}
    </>
  );
}
