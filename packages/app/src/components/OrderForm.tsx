import { useState, type ReactNode } from "react";

import { BOOK_IS_REMOTE } from "../backend/book";
import { pairsWith, symbolOfAddress, symbolsOn } from "../config/markets";
import type { Ticket } from "../hooks/useTicket";
import type { TokenIndex } from "../hooks/useTokenIndex";
import { msg, t, tr } from "../i18n";
import { fmt, fmtAmt, fmtPrice, shortHex } from "../lib/format";
import { restingLabel, type Quote } from "../lib/ladder";
import { GAS_NOTE_BPS, type MarketFloor } from "../lib/marketFloor";
import { EXPIRY_OPTIONS, expiryLabel } from "../lib/plan";
import { MAX_SLIPPAGE_BPS, type SlippageSetting } from "../lib/quote";
import {
  balanceState,
  exclusivityLabel,
  fmtBalance,
  fmtFee,
  readDetailsOpen,
  signButton,
  routeHover,
  sourceName,
  writeDetailsOpen,
  type BalanceState,
  type MarketFigures,
} from "../lib/ticketView";
import { SOURCE_NAME, SOURCE_VAR, SOURCES, type Source } from "../lib/types";
import type { PhaseLine } from "../lib/orderLifecycle";
import type { TxState } from "../lib/txFlow";
import { TokenSelect } from "./TokenSelect";
import { MarketFillTrack } from "./MarketFillTrack";
import { fmtUsd } from "../lib/usdPrices";
import { OrderStatusLine, TxStatus } from "./TxStatus";
import type { TrackArgs } from "../lib/marketTrack";

export interface Receipt {
  hash: string;
  headline: string;
  detail?: string;
  note: string;
  /** A posted MARKET order: drives the live fill track (lib/marketTrack). */
  market?: { createdAt: number; expiresAt: number; decaySeconds: number };
}

/** Replaces the sign button when something has to happen first. */
export interface Gate {
  label: string;
  action: () => void;
}

/**
 * The funding the order needs, and how to set it up.
 *
 * Two legs (A-IMMUT-1): the ERC-20 approval to Permit3, and the Permit3 book
 * grant to Settlement — the contract that actually pulls the input. Pre-audit
 * both are the exact input of the ticket on screen, never unlimited, so the
 * form states the number it is asking for rather than hiding it.
 */
export interface AllowanceView {
  /** Permit3. Null when nothing is deployed that could pull, so nothing to approve. */
  spender: string | null;
  /** Exactly what this ticket commits, in human units. */
  required: number;
  /** ERC-20 allowance to Permit3 today. `undefined` means not read yet, never zero. */
  current: number | undefined;
  /** Whether both legs are set to exactly this ticket — or a gasless permit will fund it. */
  covered: boolean;
  /**
   * Gasless funding (lib/permit.ts): an ERC-2612 permit signed with the order instead
   * of the approve + grant transactions. Null when the pay token has no permit.
   */
  gasless?: {
    available: boolean;
    /** The ticket will be funded by the permit (the sign button asks for it too). */
    selected: boolean;
    /** Why it is not available here, when the token supports it. */
    reason: string | null;
    select: (on: boolean) => void;
  } | null;
  /** A standing approval or grant exceeds this ticket and the next step trims it. */
  trims: boolean;
  /** The funding button: the next transaction and its place, "Wrap 0.0123 RBTC → WRBTC (1 of 3)". */
  buttonLabel: string;
  /** {@link buttonLabel} in parts: the short label and the "1/2" step badge (one line). */
  buttonParts?: { text: string; step: string | null };
  /** Transactions still to send. */
  remaining: number;
  /** The next step wraps native coin first (WRBTC tickets funded from RBTC). */
  wrap: { amount: string; reserve: string; nativeSymbol: string } | null;
  /** Why funding cannot proceed (the wrap would eat the gas reserve), or null. */
  blocked: string | null;
  /** Something is left approved or granted that a revoke would clear. */
  leftover: boolean;
  /** Set when the configured Permit3 is not the one Settlement uses. */
  mismatch: string | null;
  approving: boolean;
  error: string | null;
  approve: () => void;
  revoke: () => void;
  /** The funding transaction in flight / last finished (wrap, approve, grant, revoke). */
  tx?: TxState;
}

interface OrderFormProps {
  ticket: Ticket;
  quote: Quote | null;
  tokens: TokenIndex;
  balances: Record<string, number | undefined>;
  /** The pay menu's balances: {@link balances}, with the wrapped native coin counting the native coin it auto-wraps. */
  payBalances?: Record<string, number | undefined>;
  tick: number;
  /** Pool mid, for the "versus mid" line. Null until the book loads. */
  mid: number | null;
  ready: boolean;
  signing: boolean;
  receipt: Receipt | null;
  /** The posted market order's live track inputs (App), null otherwise. */
  marketTrack?: Omit<TrackArgs, "now"> | null;
  /** The signed ticket's live status: Signing… → Posted → Fill submitted → Filled / Expired. */
  orderLine?: PhaseLine | null;
  /** For explorer links. */
  chainId: number;
  gate: Gate | null;
  allowance: AllowanceView;
  /** The exact wallet balance as a decimal string, for "max". */
  maxAmount: string | undefined;
  /**
   * 25 % / 50 % of the spendable balance as exact decimal strings (App, from wei), offered
   * next to Max while the pay field has focus. Undefined until the balance is known.
   */
  quickAmounts?: Partial<Record<25 | 50, string>>;
  /** The ticket commits more than the wallet holds, compared in wei. */
  overBalance: boolean;
  /**
   * A MARKET ticket's gas-sized floor and the guaranteed minimum it signs
   * (lib/marketFloor.ts). Null for limit / TWAP, or where the flat floor applies.
   */
  floor: (MarketFloor & { minOut: number; targetOut: number }) | null;
  /**
   * A MARKET ticket's figures (lib/ticketView.ts `marketFigures`): from the filler's
   * quote when there is one, else the ladder estimate. Null for limit / TWAP.
   */
  figures: MarketFigures | null;
  /** Where the market quote stands: quoted, being fetched, unavailable (floor fallback), or not applicable. */
  quoteStatus: "quoted" | "loading" | "fallback" | "off";
  quoteError: string | null;
  /** The maker's slippage protection for quoted market tickets. */
  slippage: { setting: SlippageSetting; bps: number; autoBps: number; set: (s: SlippageSetting) => void };
  /** The pinned address of the token you receive — shown, because the wallet only shows the legs as a hex blob. */
  recvAddress: string | null;
  /** Why the last signature attempt failed — a declined wallet prompt, usually. */
  signError: string | null;
  /** The EIP-712 domain orders are signed into, so it is never a mystery. */
  domain: { settlement: string; chainLabel: string; deployed: boolean };
  /** A pull market's opted-in soft exclusivity window (shown in Details only when there is one). */
  delivery: { direct: boolean; windowSeconds: number; overrideBps: number };
  /** The wallet as the balance lines need it. */
  wallet: { connected: boolean; onChain: boolean; native: { symbol: string; balance: number | undefined } };
  /** The pay token is the wrapped native coin: RBTC above the gas reserve counts as spendable (human units). */
  autoWrap?: { symbol: string; value: number } | null;
  /**
   * The deployment can deliver the raw coin (a NativeBalance view on a DIRECT market, else
   * the NativeUnwrapModule) and WRBTC is receivable here: the raw coin (RBTC) is its own
   * entry in the RECEIVE dropdown — picking it prices `wrapped` and receives the coin
   * (`on` = it is picked and the market has a shape for it). Null otherwise.
   */
  nativeOut?: { native: string; wrapped: string; on: boolean; set: (on: boolean) => void } | null;
  /** The wallet holds the wrapped native coin: offer turning it back (behind a confirm). */
  unwrap?: { symbol: string; busy: boolean; error: string | null; tx?: TxState; action: () => void } | null;
  /** One fill's network gas in USD (App), for a limit's net fill threshold. */
  fillGasUsd?: number;
  /** Set when the ticket is worth less than one fill's network gas (App): refused, never quoted. */
  tooSmall?: { ticketUsd: number; gasUsd: number } | null;
  /** The pre-audit caps (lib/betaCap.ts); `over` refuses the ticket, `note` states every limit. */
  betaCap?: { capUsd: number; leftUsd: number; over: boolean; kind?: "order" | "wallet"; note: string } | null;
  /** USD per one token (lib/usdPrices: Sushi's price API, else stables / the market mid); display only. */
  usdOf?: (symbol: string) => number | undefined;
  onConnect: () => void;
  onSign: () => void;
  /**
   * Fund, then sign while the funding mines (App `fundAndSign`, task 32): the funding button
   * runs it whenever the ticket could otherwise be signed, so the maker's part ends with the
   * signature. Undefined (a signed order is held for its funding): the button only funds.
   */
  onFundAndSign?: () => void;
  /** Why the RBTC price is the pools' (the API routes deliver WRBTC only), or null. */
  nativeNote?: string | null;
}

const MODES = [
  { id: "market", label: msg("Market") },
  { id: "limit", label: msg("Limit") },
  { id: "twap", label: "TWAP" },
] as const;

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** One balance readout: a number only when it can be one. */
/** "unwrap" next to a wrapped-native balance: the whole WRBTC balance back to RBTC (App asks to confirm). */
function UnwrapLink({ unwrap, symbol, native }: { unwrap: OrderFormProps["unwrap"]; symbol: string; native: string }) {
  if (!unwrap || unwrap.symbol !== symbol) return null;
  return (
    <button
      type="button"
      className="linkbtn"
      disabled={unwrap.busy}
      title={t("Turn all your {symbol} back into {native} (asks to confirm first)", { symbol, native })}
      onClick={unwrap.action}
    >
      {unwrap.busy ? t("unwrapping…") : t("unwrap")}
    </button>
  );
}

function Bal({ state, onConnect }: { state: BalanceState; onConnect: () => void }) {
  if (state.kind === "disconnected") {
    return (
      <button type="button" className="balconnect" onClick={onConnect}>
        {t("Connect wallet")}
      </button>
    );
  }
  return (
    <>
      <span className={`m${state.kind === "wrong-network" ? " warn" : ""}`}>{state.text}</span>
      {state.kind === "ok" && state.wrap && (
        <span className="wraptag" title={state.wrap.note}>
          {state.wrap.tag}
        </span>
      )}
    </>
  );
}

/** The balance glyph that stands in for the word "Balance" (it kept the pay row from fitting one line). */
function WalletGlyph() {
  return (
    <svg className="wglyph" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
      <path
        d="M2.5 4.5h9a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 2 12V4a1.5 1.5 0 0 1 1.5-1.5H11v2M10.5 9.25h.01"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Pay-amount presets, as fractions of the spendable balance (percent). */
/** An allowance this large is a max approval (2^256 − 1, or a token that decrements it): shown as "unlimited", not 78 digits. */
const UNLIMITED_ALLOWANCE = 2n ** 128n;

const QUICK_PCTS = [25, 50] as const;

/** Slippage step of the −/+ buttons, bps. */
const SLIPPAGE_STEP_BPS = 5;

/**
 * The market ticket's max slippage, as its OWN visible row (it used to hide inside the
 * collapsed Details): Auto (the computed band) or a custom percentage with our −/+ stepper
 * (no browser spinner). The explanation is the info tooltip.
 */
function SlippageRow({ slippage, note }: { slippage: OrderFormProps["slippage"]; note: string }) {
  const custom = slippage.setting.mode === "custom";
  const step = (dir: 1 | -1) => {
    const bps = Math.min(MAX_SLIPPAGE_BPS, Math.max(1, Math.round(slippage.bps / SLIPPAGE_STEP_BPS) * SLIPPAGE_STEP_BPS + dir * SLIPPAGE_STEP_BPS));
    slippage.set({ mode: "custom", bps });
  };
  const high = slippage.bps > 300;
  return (
    <div className={`sliprow${high ? " high" : ""}`}>
      <span className="sl">
        {t("Max slippage")}
        <span className="info" tabIndex={0} role="img" aria-label={note} title={note}>
          i
        </span>
      </span>
      <div className="slctl">
        {/* "Auto" alone: the stepper shows the auto band as its (dimmed) placeholder. */}
        <button type="button" aria-pressed={!custom} title={t("Auto: {pct}% for this ticket", { pct: (slippage.autoBps / 100).toFixed(2) })} onClick={() => slippage.set({ mode: "auto" })}>
          {t("Auto")}
        </button>
        <span className={`slstep${custom ? " on" : ""}`}>
          <button type="button" aria-label={t("Lower the slippage")} disabled={slippage.bps <= 1} onClick={() => step(-1)}>
            −
          </button>
          <input
            type="number"
            inputMode="decimal"
            min="0.01"
            max={MAX_SLIPPAGE_BPS / 100}
            step="0.01"
            aria-label={t("Custom slippage, percent")}
            placeholder={(slippage.autoBps / 100).toFixed(2)}
            value={custom ? String(slippage.bps / 100) : ""}
            onChange={(e) => {
              const v = Number(e.target.value);
              slippage.set(e.target.value === "" || !Number.isFinite(v) || v <= 0 ? { mode: "auto" } : { mode: "custom", bps: Math.round(v * 100) });
            }}
          />
          <span className="pc">%</span>
          <button type="button" aria-label={t("Raise the slippage")} disabled={slippage.bps >= MAX_SLIPPAGE_BPS} onClick={() => step(1)}>
            +
          </button>
        </span>
      </div>
    </div>
  );
}

export function OrderForm(props: OrderFormProps) {
  const {
    ticket,
    quote,
    tokens,
    balances,
    payBalances,
    tick,
    mid,
    ready,
    signing,
    receipt,
    marketTrack,
    orderLine,
    chainId,
    gate,
    allowance,
    maxAmount,
    quickAmounts,
    overBalance,
    floor,
    figures,
    quoteStatus,
    quoteError,
    slippage,
    recvAddress,
    signError,
    domain,
    delivery,
    wallet,
    autoWrap,
    nativeOut,
    unwrap,
    usdOf,
    tooSmall,
    betaCap,
    fillGasUsd,
    onConnect,
    onSign,
    onFundAndSign,
    nativeNote,
  } = props;

  const { amount, payToken, recvToken, mode, side, market, payBalance } = ticket;
  const isMarket = mode === "market";

  const [detailsOpen, setDetailsOpen] = useState(() => readDetailsOpen(storage()));
  const toggleDetails = () => {
    setDetailsOpen((o) => {
      writeDetailsOpen(storage(), !o);
      return !o;
    });
  };

  // Nothing deployed means nothing can pull the input, so the approval step is
  // not skipped for convenience — there is genuinely nothing to approve.
  const needsApproval = allowance.spender !== null && !allowance.covered;

  const resting = quote?.resting ?? null;
  const twapMinutes = ticket.slices * ticket.everyMin;

  const balOf = (symbol: string, value: number | undefined, wrappable?: { value: number; symbol: string } | null) =>
    balanceState({ connected: wallet.connected, onChain: wallet.onChain, value, symbol, wrappable });
  // Selling WRBTC: RBTC above the gas reserve is spendable too (auto-wrapped at funding).
  const payBal = balOf(payToken, payBalance, autoWrap);
  const paySpendable = payBal.kind === "ok" ? payBal.value : payBalance;
  // RBTC picked in the receive dropdown (native-out): the ticket is still priced in WRBTC; the
  // order receives the raw coin (the NativeBalance view, or the module's unwrap in the fill).
  const recvShown = nativeOut?.on ? nativeOut.native : recvToken;
  const recvBal = nativeOut?.on ? balOf(nativeOut.native, wallet.native.balance) : balOf(recvToken, balances[recvToken]);
  const recvOptions = (() => {
    const base = pairsWith(ticket.chainId, payToken);
    if (!nativeOut) return base;
    const i = base.indexOf(nativeOut.wrapped);
    return i < 0 ? base : [...base.slice(0, i + 1), nativeOut.native, ...base.slice(i + 1)];
  })();
  const pickRecv = (symbol: string) => {
    if (nativeOut && symbol === nativeOut.native) {
      nativeOut.set(true);
      if (recvToken !== nativeOut.wrapped) ticket.setRecv(nativeOut.wrapped);
      return;
    }
    nativeOut?.set(false);
    if (symbol !== recvToken) ticket.setRecv(symbol);
  };

  // ---- the limit / TWAP route bar (a market ticket's source is a chip in Details)
  const bar: Array<{ key: string; pct: number; color: string; label: string }> = [];
  if (!isMarket && quote && amount > 0 && quote.filledIn > 0) {
    for (const src of SOURCES as Source[]) {
      const share = quote.bySource[src];
      if (share <= 0) continue;
      const pct = (share / amount) * 100;
      bar.push({ key: src, pct, color: cssVar(SOURCE_VAR[src]), label: `${t(SOURCE_NAME[src])} ${pct.toFixed(0)}%` });
    }
  }
  const unfilledPct = quote && amount > 0 ? (quote.unfilledIn / amount) * 100 : 0;

  // ---- USD reference values (lib/usdPrices; display only)
  const payPx = usdOf?.(payToken);
  const recvPx = usdOf?.(recvToken);
  const recvAmount = isMarket ? (figures?.receive ?? 0) : quote && quote.totalOut > 0 ? quote.totalOut : 0;
  const payUsd = payPx !== undefined && amount > 0 ? amount * payPx : undefined;
  const recvUsd = recvPx !== undefined && recvAmount > 0 ? recvAmount * recvPx : undefined;
  const usdDiff = payUsd !== undefined && recvUsd !== undefined && payUsd > 0 ? recvUsd / payUsd - 1 : undefined;

  // ---- a limit's fill threshold, net of the filler's gas (the fee comes out of the fill)
  const sliceUsd = payUsd !== undefined ? payUsd / (mode === "twap" ? Math.max(1, ticket.slices) : 1) : undefined;
  const limitFee =
    !isMarket && fillGasUsd !== undefined && sliceUsd !== undefined && sliceUsd > 0 && ticket.limit && ticket.limit > 0
      ? (() => {
          const share = fillGasUsd / sliceUsd;
          // SELL (receive quote): market ≥ limit·(1+g); BUY (receive base): market ≤ limit/(1+g).
          const fillsAt = ticket.side === "sell" ? ticket.limit * (1 + share) : ticket.limit / (1 + share);
          return { gasUsd: fillGasUsd, share, fillsAt };
        })()
      : null;

  // ---- what you receive
  /** A quote for this ticket is on its way and nothing else may stand in for it (App). */
  const awaitingQuote = isMarket && amount > 0 && quoteStatus === "loading" && !figures;
  const receiveValue = isMarket
    ? figures
      ? fmtAmt(figures.receive)
      : ""
    : quote && quote.totalOut > 0
      ? fmtAmt(quote.totalOut)
      : "";

  // ---- Details rows: everything that is not pay / receive / fee / minimum
  const rows: Array<[string, ReactNode, string]> = [];
  let rate: string | null = null;
  if (isMarket && figures) {
    rate = `1 ${market.base} ≈ ${fmt(figures.price, tick)} ${market.quote}`;
    rows.push([t("Price"), `${fmt(figures.price, tick)} ${market.quote}`, ""]);
    if (figures.vsMidPct !== null) {
      const v = figures.vsMidPct;
      rows.push([t("Versus mid"), `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`, Math.abs(v) > 2 ? "warn" : ""]);
    }
    rows.push([
      t("Source"),
      <span className="srcchip" key="src">
        {figures.basis === "quote" ? t("filler quote · via {source}", { source: sourceName(figures.source) }) : t("book estimate (no filler quote)")}
      </span>,
      figures.live ? "" : "warn",
    ]);
    if (!figures.live) rows.push([t("Status"), t("DRY RUN: the filler quotes but will not fill"), "warn"]);
    if (figures.networkFeeBps !== null) {
      rows.push([
        t("Network fee share"),
        figures.basis === "quote" && quoteStatus === "quoted"
          ? t("{pct}% of the ticket", { pct: (figures.networkFeeBps / 100).toFixed(2) })
          : t("{pct}% of the ticket (estimate)", { pct: (figures.networkFeeBps / 100).toFixed(2) }),
        figures.networkFeeBps > GAS_NOTE_BPS ? "warn" : "",
      ]);
    }
    if (figures.basis === "ladder" && floor) {
      rows.push([
        t("Price floor"),
        [
          t("−{pct}% of the estimate", { pct: (floor.bps / 100).toFixed(2) }),
          ...(floor.gasBound ? [t("raised for network gas")] : []),
          ...(floor.approximate ? [t("approx.")] : []),
        ].join(" · "),
        floor.bps > GAS_NOTE_BPS ? "warn" : "",
      ]);
    }
  } else if (!isMarket && quote) {
    // The blended price of everything the order does: what crosses now, and what
    // rests at the price you named.
    const avg =
      quote.totalIn > 0 && quote.totalOut > 0 ? (side === "sell" ? quote.totalOut / quote.totalIn : quote.totalIn / quote.totalOut) : 0;
    if (avg > 0) rate = `1 ${market.base} ≈ ${fmt(avg, tick)} ${market.quote}`;
    rows.push([t("Average price"), avg > 0 ? `${fmtPrice(avg, tick)} ${market.quote}` : "—", ""]);
    if (quote.unfilledIn > 0 && amount > 0) {
      rows.push([t("Fills now"), quote.filledIn > 0 ? `${fmtAmt(quote.filledIn)} ${payToken}` : t("nothing at this price"), ""]);
      rows.push(
        resting
          ? [restingLabel(resting), `${fmtAmt(quote.unfilledIn)} ${payToken}`, resting.exhausted ? "warn" : "good"]
          : [t("Beyond book depth"), `${fmtAmt(quote.unfilledIn)} ${payToken}`, "warn"],
      );
    }
    if (mid && avg > 0) {
      const vsMid = (avg / mid - 1) * 100;
      rows.push([t("Versus mid"), `${vsMid >= 0 ? "+" : ""}${vsMid.toFixed(2)}%`, Math.abs(vsMid) > 2 ? "warn" : ""]);
    }
  }
  if (quote || figures) {
    rows.push([
      t("Expires"),
      isMarket
        ? figures?.basis === "quote"
          ? t("5 minutes (starts at the quote, decays to the minimum over 3.5 minutes)")
          : t("5 minutes (1 minute auction, then rests at the minimum)")
        : mode === "twap"
          ? t("each slice {min} min after it is signed · schedule {duration}", {
              min: ticket.everyMin + 1,
              duration: twapMinutes >= 60 ? `${(twapMinutes / 60).toFixed(1)} h` : `${twapMinutes} min`,
            })
          : expiryLabel(ticket.expiry),
      "",
    ]);
  }
  const excl = domain.deployed ? exclusivityLabel(delivery) : null;
  if (excl) rows.push([t("Exclusivity"), excl, ""]);

  // ---- the visible minimum (market: from the figures; limit / TWAP: the limit price's)
  const minLine = isMarket
    ? figures
      ? `${fmtAmt(figures.minOut)} ${recvToken}`
      : null
    : quote && quote.minReceived > 0
      ? `${fmtAmt(quote.minReceived)} ${recvToken}`
      : null;

  const sb = signButton({
    signing,
    amount,
    overBalance,
    payToken,
    ready,
    quoting: quoteStatus === "loading",
    priced: isMarket ? !!figures : !!quote && quote.totalIn > 0,
  });
  const overCap = !!betaCap?.over;
  const canSign = !sb.disabled && !needsApproval && !tooSmall && !overCap;
  // The funding button goes on to the signature when nothing but the funding stands in the way.
  const fundThenSign = !!onFundAndSign && !sb.disabled && !tooSmall && !overCap;

  return (
    <div className="box ticketbox">
      <div className="boxhead">
        <span className="lbl">{t("Place an order")}</span>
        <span className="lbl">{side === "sell" ? t("sell {token}", { token: market.base }) : t("buy {token}", { token: market.base })}</span>
      </div>
      <div className="boxbody">
        <div className="seg">
          {MODES.map((m) => (
            <button key={m.id} type="button" aria-selected={mode === m.id} onClick={() => ticket.setMode(m.id)}>
              {t(m.label)}
            </button>
          ))}
        </div>

        {unwrap?.error && <div className="signerr">{unwrap.error}</div>}
        {unwrap?.tx && <TxStatus state={unwrap.tx} chainId={chainId} onRetry={unwrap.action} />}

        <div className="field">
          <div className="top">
            <span className="lbl">{t("You pay")}</span>
            <span className="bal">
              {payBal.kind === "ok" ? (
                <span className="wlabel" title={t("Balance")}>
                  <WalletGlyph />
                </span>
              ) : null}
              <Bal state={payBal} onConnect={onConnect} />
              {payBal.kind === "ok" && (
                <span className="quick">
                  {/* 25 % / 50 % show while the pay field has focus (CSS :focus-within), Max always. */}
                  {QUICK_PCTS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      className="pct"
                      // Keep the focus in the amount input: Safari does not focus a clicked
                      // button, so the field would lose :focus-within and hide the chip mid-click.
                      onMouseDown={(e) => e.preventDefault()}
                      disabled={!quickAmounts?.[p] || paySpendable === undefined || paySpendable <= 0}
                      onClick={() => quickAmounts?.[p] !== undefined && ticket.setAmount(quickAmounts[p]!)}
                    >
                      {p}%
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={maxAmount === undefined || paySpendable === undefined || paySpendable <= 0}
                    onClick={() => maxAmount !== undefined && ticket.setAmount(maxAmount)}
                  >
                    {t("Max")}
                  </button>
                </span>
              )}
              {payBal.kind === "ok" && <UnwrapLink unwrap={unwrap} symbol={payToken} native={wallet.native.symbol} />}
            </span>
          </div>
          <div className={`inp${overBalance ? " over" : ""}`}>
            <input
              type="number"
              min="0"
              step="any"
              placeholder="0.0"
              aria-label={t("Amount of {token} to pay", { token: payToken })}
              value={ticket.amountStr}
              onChange={(e) => ticket.setAmount(e.target.value)}
            />
            <TokenSelect
              value={payToken}
              options={symbolsOn(ticket.chainId)}
              tokens={tokens}
              balances={payBalances ?? balances}
              onChange={ticket.setPay}
              label={t("Token you pay with")}
            />
          </div>
          {/* Always-rendered foot: the USD line and ONE note slot keep their height whether or
              not they have content, so typing an amount (or exceeding the balance) never pushes
              the receive field down. The notes are exclusive — the most actionable one wins. */}
          <div className="fieldfoot">
            <div className="usdline">{payUsd !== undefined ? <>≈ {fmtUsd(payUsd)}</> : "\u00a0"}</div>
            <div className="noteline">
              {overBalance ? (
                <span className="capnote">
                  {autoWrap && autoWrap.value > 0
                    ? t("exceeds spendable {balance} {token} (incl. {native} to wrap)", { balance: fmtBalance(paySpendable ?? 0), token: payToken, native: autoWrap.symbol })
                    : t("exceeds your balance of {balance} {token}", { balance: fmtBalance(paySpendable ?? 0), token: payToken })}
                </span>
              ) : overCap && betaCap ? (
                <span className="capnote">
                  {betaCap.kind === "wallet"
                    ? t("beta limit: {left} left beside your open orders", { left: fmtUsd(betaCap.leftUsd) })
                    : t("beta limit: {cap} per order", { cap: fmtUsd(betaCap.capUsd) })}{" "}
                  <span className="info" tabIndex={0} role="img" aria-label={betaCap.note} title={betaCap.note}>
                    i
                  </span>
                </span>
              ) : tooSmall ? (
                <span className="capnote">
                  {mode === "twap"
                    ? t("fee ≈ {fee} > this ≈ {value} slice: enter ≥ {min}", { fee: fmtUsd(tooSmall.gasUsd), value: fmtUsd(tooSmall.ticketUsd), min: fmtUsd(tooSmall.gasUsd * 2) })
                    : t("fee ≈ {fee} > this ≈ {value} ticket: enter ≥ {min}", { fee: fmtUsd(tooSmall.gasUsd), value: fmtUsd(tooSmall.ticketUsd), min: fmtUsd(tooSmall.gasUsd * 2) })}
                </span>
              ) : quote && isMarket && figures?.basis !== "quote" && quote.unfilledIn > 0 && amount > 0 ? (
                <span className="capnote">
                  {t("book depth {filled} {token}, sweeping all at {price}", {
                    filled: fmtAmt(quote.filledIn),
                    token: payToken,
                    price: quote.avg > 0 ? fmtPrice(quote.avg, tick) : "—",
                  })}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flip">
          <button type="button" aria-label={t("Swap direction")} onClick={ticket.flip}>
            ⇅
          </button>
        </div>

        <div className="field">
          <div className="top">
            <span className="lbl" title={isMarket && figures?.grossReceive != null ? t("After the network fee (see the breakdown below)") : undefined}>
              {isMarket && figures ? (figures.grossReceive !== null ? t("You receive ≈ · net") : t("You receive ≈")) : t("You receive")}
            </span>
            <span className="bal">
              {recvBal.kind === "ok" ? <span className="blabel">{t("Balance")}</span> : null}
              {recvBal.kind === "disconnected" ? null : <Bal state={recvBal} onConnect={onConnect} />}
              {recvBal.kind === "ok" && <UnwrapLink unwrap={unwrap} symbol={recvToken} native={wallet.native.symbol} />}
            </span>
          </div>
          <div className="inp">
            {awaitingQuote ? (
              <span className="qskel big" role="status" aria-label={t("Fetching a quote")} />
            ) : (
              <input type="text" readOnly placeholder="0.0" aria-label={t("Amount of {token} you receive", { token: recvShown })} value={receiveValue} />
            )}
            <TokenSelect
              value={recvShown}
              options={recvOptions}
              tokens={tokens}
              balances={nativeOut ? { ...balances, [nativeOut.native]: wallet.native.balance } : balances}
              onChange={pickRecv}
              label={t("Token you receive")}
            />
          </div>
          {nativeNote && nativeOut?.on && <span className="capnote dim">{nativeNote}</span>}
          <div className="usdline">
            {recvUsd !== undefined && !awaitingQuote ? (
              <>
                ≈ {fmtUsd(recvUsd)}
                {usdDiff !== undefined && (
                  <span className={usdDiff < -0.01 ? "d warn" : "d"} title={t("What you receive vs what you pay, both at reference USD prices (network fee included)")}>
                    {" "}
                    ({usdDiff >= 0 ? "+" : "−"}
                    {Math.abs(usdDiff * 100).toFixed(2)}%)
                  </span>
                )}
              </>
            ) : (
              "\u00a0"
            )}
          </div>
          {isMarket && amount > 0 && (
            <div className="qsum">
              {figures ? (
                <>
                  {figures.grossReceive !== null && figures.networkFee !== null && (
                    <div>
                      <span className="hov" title={routeHover(figures.source, figures.path, (a) => symbolOfAddress(chainId, a))}>
                        {t("Swap output · solver via {source}", { source: sourceName(figures.source) })}
                      </span>
                      <span className="m">
                        {fmtAmt(figures.grossReceive)} {recvToken}
                      </span>
                    </div>
                  )}
                  {figures.grossReceive !== null && figures.networkFee !== null ? (
                    <div>
                      <span>{figures.permitFee !== null ? t("Network fee · incl. permit") : t("Network fee")}</span>
                      <span className="m">
                        − {fmtFee(figures.networkFee)} {recvToken}
                        {recvPx !== undefined && <span className="usdin"> ≈ {fmtUsd(figures.networkFee * recvPx)}</span>}
                        {quoteStatus === "loading" && <em className="qspin" aria-label={t("refreshing quote")} />}
                      </span>
                    </div>
                  ) : null}
                  {figures.permitFee !== null && (
                    <div className="minor sub">
                      <span>{t("of which your gasless permit")}</span>
                      <span className="m">
                        {fmtFee(figures.permitFee)} {recvToken}
                        {recvPx !== undefined && <span className="usdin"> ≈ {fmtUsd(figures.permitFee * recvPx)}</span>}
                      </span>
                    </div>
                  )}
                  {figures.grossReceive !== null && figures.networkFee !== null ? (
                    <div className="total">
                      <span>{t("You receive")}</span>
                      <span className="m">
                        ≈ {fmtAmt(figures.receive)} {recvToken}
                      </span>
                    </div>
                  ) : (
                  <div>
                    <span>{t("Network fee")}</span>
                    <span className="m">
                      {figures.networkFee !== null ? `≈ ${fmtFee(figures.networkFee)} ${recvToken}` : t("paid by the filler")}
                      {quoteStatus === "loading" && <em className="qspin" aria-label={t("refreshing quote")} />}
                    </span>
                  </div>
                  )}
                  <div className="minor">
                    <span>{t("Minimum received")}</span>
                    <span className="m">{minLine}</span>
                  </div>
                  {!figures.live && <div className="minor warn">{t("Dry run: this quote will not be filled")}</div>}
                </>
              ) : (
                awaitingQuote ? (
                  // The loading skeleton mirrors the loaded shape row for row (output, fee,
                  // total, minimum) so the quote landing does not grow the box.
                  <>
                    <div className="qload">
                      <span>{t("Finding the best route…")}</span>
                      <span className="qskel" style={{ width: 92 }} />
                    </div>
                    <div className="qload">
                      <span>{t("Network fee")}</span>
                      <span className="qskel" style={{ width: 64 }} />
                    </div>
                    <div className="qload total">
                      <span>{t("You receive")}</span>
                      <span className="qskel" style={{ width: 92 }} />
                    </div>
                    <div className="qload minor">
                      <span>{t("Minimum received")}</span>
                      <span className="qskel" style={{ width: 72 }} />
                    </div>
                  </>
                ) : (
                  <div className="minor">
                    <span>{ready ? t("No price for this size") : t("Waiting for the book…")}</span>
                  </div>
                )
              )}
            </div>
          )}
        </div>

        {mode !== "market" && (
          <div className="field">
            <div className="top">
              <span className="lbl">{t("Limit price")}</span>
              <span className="bal">
                {ticket.priceTouched ? (
                  <>
                    {t("manual")}
                    <button type="button" onClick={ticket.resetAutoPrice}>
                      {t("size to book")}
                    </button>
                  </>
                ) : mode === "twap" ? (
                  t("per slice · sized to fill {amount} {token}", { amount: fmtAmt(ticket.sizedTo), token: payToken })
                ) : (
                  t("sized to fill {amount} {token}", { amount: fmtAmt(ticket.sizedTo), token: payToken })
                )}
              </span>
            </div>
            <div className="inp">
              <input
                type="number"
                step="any"
                min="0"
                placeholder="0.0"
                value={ticket.limitStr}
                onChange={(e) => ticket.setLimit(e.target.value)}
              />
              <span className="unit">
                {market.quote}/{market.base}
              </span>
            </div>
            {minLine && (
              <div className="qsum">
                <div className="minor">
                  <span>{t("Minimum received")}</span>
                  <span className="m">{minLine}</span>
                </div>
              </div>
            )}
            {limitFee && (
              <span className={limitFee.share > 0.03 ? "capnote" : "capnote dim"}>
                {mode === "twap"
                  ? t("The filler’s network fee (≈ {fee}, {pct}% of this slice) comes out of the fill: it fills once the market reaches ≈ {price} {pair}", {
                      fee: fmtUsd(limitFee.gasUsd),
                      pct: (limitFee.share * 100).toFixed(1),
                      price: fmtPrice(limitFee.fillsAt, tick),
                      pair: `${market.quote}/${market.base}`,
                    })
                  : t("The filler’s network fee (≈ {fee}, {pct}% of this order) comes out of the fill: it fills once the market reaches ≈ {price} {pair}", {
                      fee: fmtUsd(limitFee.gasUsd),
                      pct: (limitFee.share * 100).toFixed(1),
                      price: fmtPrice(limitFee.fillsAt, tick),
                      pair: `${market.quote}/${market.base}`,
                    })}
                {limitFee.share > 0.03 ? `. ${t("A larger order wastes less of its price on gas.")}` : ""}
              </span>
            )}
            {mode === "limit" && (
              <div className="expiry" role="radiogroup" aria-label={t("Order expires after")}>
                <span className="lbl">{t("Expires")}</span>
                {EXPIRY_OPTIONS.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    role="radio"
                    aria-checked={ticket.expiry === o.id}
                    title={t("The order lives {duration}", { duration: t(o.label) })}
                    onClick={() => ticket.setExpiry(o.id)}
                  >
                    {o.short}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {mode === "twap" && (
          <div className="field">
            <div className="top">
              <span className="lbl">{t("Schedule")}</span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 10 }}>
              <div className="inp">
                <input
                  type="number"
                  min={2}
                  max={96}
                  value={ticket.slices}
                  onChange={(e) => ticket.setSlices(Math.max(2, Number(e.target.value) || 2))}
                />
                <span className="unit">{t("slices")}</span>
              </div>
              <div className="inp">
                <input
                  type="number"
                  min={1}
                  value={ticket.everyMin}
                  onChange={(e) => ticket.setEveryMin(Math.max(1, Number(e.target.value) || 1))}
                />
                <span className="unit">min</span>
              </div>
            </div>
            <p className="m" style={{ fontSize: 11, color: "var(--dim)", lineHeight: 1.7 }}>
              {t("{amount} {token} every {min} min · completes in {duration}", {
                amount: fmtAmt(amount / ticket.slices),
                token: payToken,
                min: ticket.everyMin,
                duration: twapMinutes >= 60 ? `${(twapMinutes / 60).toFixed(1)} h` : `${twapMinutes} min`,
              })}
              <br />
              {t("Each slice is a separate signed order.")}
            </p>
          </div>
        )}

        {!isMarket && (
          <div className="route">
            <span className="lbl">{t("Filled from")}</span>
            <div className="rbar">
              {bar.map((b) => (
                <i key={b.key} style={{ width: `${b.pct}%`, background: b.color }} />
              ))}
              {unfilledPct > 0.01 && (
                <i
                  style={{
                    width: `${unfilledPct}%`,
                    background: `repeating-linear-gradient(45deg, ${cssVar("--line")}, ${cssVar("--line")} 3px, transparent 3px, transparent 6px)`,
                  }}
                />
              )}
              {!bar.length && unfilledPct <= 0.01 && <i style={{ width: "100%", background: "var(--line)" }} />}
            </div>
            <div className="rkeys">
              {bar.map((b) => (
                <span key={b.key}>
                  <em style={{ background: b.color }} />
                  {b.label}
                </span>
              ))}
              {unfilledPct > 0.01 && (
                <span style={{ color: resting ? "var(--lime)" : "var(--orange)" }}>
                  {resting ? t("rests {pct}%", { pct: unfilledPct.toFixed(0) }) : t("unfilled {pct}%", { pct: unfilledPct.toFixed(0) })}
                </span>
              )}
              {!bar.length && unfilledPct <= 0.01 && (
                <span style={{ color: "var(--faint)" }}>{ready ? t("enter an amount") : t("waiting for the book")}</span>
              )}
            </div>
          </div>
        )}

        {isMarket && quoteStatus !== "off" && (
          <SlippageRow
            slippage={slippage}
            note={
              quoteStatus === "quoted"
                ? `${t("The order starts at the filler's quote and can only decay to this much below it, over 3.5 minutes.")}${
                    slippage.setting.mode === "auto" && figures?.networkFeeBps && figures.networkFeeBps > 50
                      ? ` ${t("Auto is wider on small orders: gas is a bigger share, and the band has to absorb a gas estimate that comes in high.")}`
                      : ""
                  }`
                : quoteStatus === "loading"
                  ? t("Asking the filler for a quote…")
                  : quoteError
                    ? t("Filler quote unavailable ({error}). The order uses the gas-sized floor.", { error: quoteError.slice(0, 80) })
                    : t("Filler quote unavailable. The order uses the gas-sized floor.")
            }
          />
        )}

        <div className={`details${detailsOpen ? " open" : ""}`}>
          <button type="button" className="dtoggle" aria-expanded={detailsOpen} onClick={toggleDetails}>
            <span className="lbl">{t("Details")}</span>
            <span className="drate m">{rate ?? ""}</span>
            <span className="car" aria-hidden="true">
              {detailsOpen ? "▴" : "▾"}
            </span>
          </button>
          {detailsOpen && (
            <div className="dbody">
              {rows.length > 0 && (
                <dl className="sum">
                  {rows.map(([k, v, cls]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd className={cls}>{v}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {isMarket && figures?.basis === "ladder" && floor && quote && amount > 0 && floor.gasBound && (
                <span className={floor.bps > GAS_NOTE_BPS ? "capnote" : "capnote dim"} style={{ lineHeight: 1.5 }}>
                  {floor.bps > GAS_NOTE_BPS && (
                    <>
                      <b>{t("Small order: ~{pct}% goes to network gas.", { pct: (floor.gasBps / 100).toFixed(2) })}</b>{" "}
                    </>
                  )}
                  {t(
                    "The filler pays ≈ {gas} {token} of gas per fill whatever the size, so small tickets carry a higher floor: {haircut} bps quote haircut + {gasBps} bps gas + {buffer} bps (vs {base} bps on larger tickets). The auction starts at the estimate and is usually filled as soon as the gas is covered, before it reaches the floor.",
                    {
                      gas: fmtAmt(floor.gasCostOut),
                      token: recvToken,
                      haircut: floor.haircutBps,
                      gasBps: floor.gasBps,
                      buffer: floor.bufferBps,
                      base: floor.baseBps,
                    },
                  )}
                </span>
              )}
              {recvAddress && (
                <span className="capnote dim" title={recvAddress}>
                  {tr("you sign for {recvToken} at {address}", { recvToken, address: <span className="m">{shortHex(recvAddress, 8, 6)}</span> })}
                </span>
              )}
              {domain.deployed && (
                <div className="domain" title={t("EIP-712 verifyingContract: a signature is bound to this address and chain")}>
                  {tr("signing into Settlement {address} on {chain}", { address: <b>{shortHex(domain.settlement, 8, 6)}</b>, chain: domain.chainLabel })}
                </div>
              )}
            </div>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
          {gate ? (
            <button type="button" className="cta" onClick={gate.action}>
              {gate.label}
            </button>
          ) : overBalance ? (
            <button type="button" className="cta" disabled>
              {sb.label}
            </button>
          ) : (
            <>
              {allowance.spender !== null && allowance.gasless?.selected && allowance.required > 0 && (
                <>
                  <button type="button" className="cta ok" disabled>
                    {t("✓ No gas: sign a permit for exactly {amount} {token}", { amount: fmtAmt(allowance.required), token: payToken })}
                  </button>
                  <span className="capnote dim oneline">
                    {t("Two signatures, no transaction")}
                    <span
                      className="info"
                      tabIndex={0}
                      role="img"
                      aria-label={t("How gasless funding works")}
                      title={t(
                        "Your wallet asks for two signatures: the order, then an ERC-2612 permit letting Settlement take exactly this order's {token} until it expires. The filler submits the permit just before it fills and pays its gas; you send no transaction. A newer gasless {token} order replaces this one's allowance.",
                        { token: payToken },
                      )}
                    >
                      i
                    </span>
                    ·{" "}
                    <button type="button" className="linkbtn" onClick={() => allowance.gasless?.select(false)}>
                      {t("use approvals")}
                    </button>
                  </span>
                </>
              )}
              {allowance.spender !== null && !allowance.gasless?.selected && (
                <>
                  {allowance.gasless?.available && (
                    <button type="button" className="cta line" onClick={() => allowance.gasless?.select(true)}>
                      {t("Sign permit (no gas)")}
                    </button>
                  )}
                  {allowance.gasless && !allowance.gasless.available && allowance.gasless.reason && (
                    <span className="capnote dim">{t("No gasless permit: {reason}", { reason: allowance.gasless.reason })}</span>
                  )}
                  <button
                    type="button"
                    className={allowance.covered ? "cta ok" : "cta line"}
                    disabled={
                      allowance.covered ||
                      allowance.approving ||
                      allowance.required <= 0 ||
                      allowance.mismatch !== null ||
                      allowance.blocked !== null ||
                      !!tooSmall ||
                      overCap
                    }
                    onClick={fundThenSign ? onFundAndSign : allowance.approve}
                  >
                    {allowance.mismatch
                      ? t("Deployment mismatch: approvals disabled")
                      : allowance.covered
                        ? t("✓ {amount} {token} funded", { amount: fmtAmt(allowance.required), token: payToken })
                        : allowance.approving
                          ? t("Confirm in your wallet…")
                          : allowance.required > 0 && allowance.buttonParts
                            ? (
                                <span className="ctarow">
                                  <span className="ctatext">{allowance.buttonParts.text}</span>
                                  {allowance.buttonParts.step && <span className="ctastep">{allowance.buttonParts.step}</span>}
                                  {allowance.wrap && (
                                    // The wrap's explanation, as a tooltip instead of a paragraph under the button.
                                    <span
                                      className="info"
                                      role="img"
                                      aria-label={t("You hold too little {token}: this transaction wraps exactly {amount} {native} into {token} (1:1), keeping at least {reserve} {native} for gas", { token: payToken, amount: allowance.wrap.amount, native: allowance.wrap.nativeSymbol, reserve: allowance.wrap.reserve })}
                                      title={t("You hold too little {token}: this transaction wraps exactly {amount} {native} into {token} (1:1), keeping at least {reserve} {native} for gas", { token: payToken, amount: allowance.wrap.amount, native: allowance.wrap.nativeSymbol, reserve: allowance.wrap.reserve })}
                                    >
                                      i
                                    </span>
                                  )}
                                </span>
                              )
                            : allowance.required > 0
                              ? allowance.buttonLabel
                              : t("Approve {token}", { token: payToken })}
                  </button>
                  {allowance.blocked && <div className="signerr">{allowance.blocked}</div>}
                  <span className="capnote dim oneline">
                    {t("One exact approval")}
                    <span
                      className="info"
                      tabIndex={0}
                      role="img"
                      aria-label={t("How the approval works")}
                      title={t(
                        "One transaction: approve Settlement for exactly this order's {token}. An approval already at or above it (left by an earlier order) covers it: no new transaction. Settlement can only spend it through an order you signed; it stays until fills use it or you revoke it. (Makers in Permit3 strict mode approve Permit3 and grant Settlement instead: two transactions, the grant lapsing shortly after the order.)",
                        { token: payToken },
                      )}
                    >
                      i
                    </span>
                    {allowance.current !== undefined && allowance.current > 0 && (
                      <>
                        {" "}
                        ·{" "}
                        {allowance.current >= UNLIMITED_ALLOWANCE
                          ? t("unlimited {token} approved", { token: payToken })
                          : t("{amount} {token} approved", { amount: fmtAmt(allowance.current), token: payToken })}
                      </>
                    )}
                    {allowance.leftover && (
                      <>
                        {" "}
                        ·{" "}
                        <button type="button" className="linkbtn" disabled={allowance.approving} onClick={allowance.revoke}>
                          {t("revoke")}
                        </button>
                      </>
                    )}
                  </span>
                  {allowance.tx && <TxStatus state={allowance.tx} chainId={chainId} onRetry={allowance.approving ? undefined : allowance.approve} />}
                  {allowance.mismatch && <div className="signerr">{allowance.mismatch}</div>}
                  {allowance.error && <div className="signerr">{allowance.error}</div>}
                </>
              )}
              <button type="button" className="cta" disabled={!canSign} onClick={onSign}>
                {overCap && betaCap ? t("Over the {cap} beta limit", { cap: fmtUsd(betaCap.capUsd) }) : tooSmall ? t("Amount too small to fill") : sb.label}
              </button>
            </>
          )}
          <div className="gas">
            {isMarket && figures?.networkFee !== null && figures?.networkFee !== undefined ? (
              allowance.gasless?.selected ? (
                tr("Signing is <b>free</b>: the network fee above, your permit included, is already taken out of what you receive", { b: (c) => <b>{c}</b> })
              ) : (
                tr("Signing is <b>free</b>: the network fee above is already taken out of what you receive", { b: (c) => <b>{c}</b> })
              )
            ) : (
              tr("Signing is <b>free</b>: the filler’s network fee comes out of the fill, not your wallet", { b: (c) => <b>{c}</b> })
            )}
            {allowance.gasless?.selected && !overBalance && (
              <>
                <br />
                {t("no transaction to send, the filler relays your permit")}
              </>
            )}
            {allowance.spender !== null && !allowance.covered && !overBalance && (
              <>
                <br />
                {allowance.wrap
                  ? t("the wrap, approval and grant above are the only transactions you send")
                  : t("the approval and grant above are the only transactions you send")}
                {fundThenSign && (
                  <>
                    <br />
                    {t("your wallet then asks for the order signature while they confirm; the order is posted when they land")}
                  </>
                )}
              </>
            )}
          </div>
          {!domain.deployed && (
            <div className="domain" title={t("EIP-712 verifyingContract: a signature is bound to this address and chain")}>
              {tr("no Settlement deployed on {chain}: signatures are real but <b>not fillable</b>", { chain: domain.chainLabel, b: (c) => <b className="warn">{c}</b> })}
            </div>
          )}
          {signError && <div className="signerr">{signError}</div>}
        </div>

        {!receipt && orderLine && (
          <div className="receipt">
            <OrderStatusLine line={orderLine} chainId={chainId} />
          </div>
        )}
        {receipt && (
          <div className="receipt">
            <span className="lbl" style={{ color: "var(--lime)" }}>
              {BOOK_IS_REMOTE ? t("Order signed · posted to the orderbook") : t("Order signed · simulated book, nothing broadcast")}
            </span>
            {marketTrack ? (
              <>
                <MarketFillTrack {...marketTrack} />
                {orderLine?.tx && <OrderStatusLine line={orderLine} chainId={chainId} />}
              </>
            ) : (
              orderLine && <OrderStatusLine line={orderLine} chainId={chainId} />
            )}
            <div>{receipt.headline}</div>
            {receipt.detail && <div className="k">{receipt.detail}</div>}
            <div className="k">{shortHex(receipt.hash, 12, 8)}</div>
            <div className="k" style={{ color: "var(--lime)" }}>
              {receipt.note}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
