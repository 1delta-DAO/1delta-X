/**
 * FUNDING WITHOUT THE WAIT (task 32 Part 2). Rootstock blocks are ~30 s and the chain has no
 * EIP-7702, so what a maker feels is every extra block and every extra prompt, not the gas
 * of a wrap. A funding plan (wrap + approve, the strict-mode Permit3 legs, a revoke-all) is
 * therefore sent so that it costs ONE wait:
 *
 *  • BACK TO BACK ({@link sendBackToBack}): every call is broadcast before any receipt is
 *    waited on. The approve does not depend on the wrap's outcome (it approves the order's
 *    exact input, whatever the balance), and the wallet's nonces keep the order, so both
 *    usually land in the same block. Then each receipt is awaited once, in nonce order.
 *  • ONE PROMPT where the wallet supports it ({@link sendWalletCalls}): EIP-5792
 *    `wallet_sendCalls` when `wallet_getCapabilities` answers for the chain, atomic or not,
 *    tracked with `wallet_getCallsStatus` as one transaction line. Saves prompts, not
 *    blocks (no 7702 on Rootstock: an EOA's batch is still sequential transactions). Any
 *    "unsupported" answer, or an error before the wallet accepted the batch, falls back to
 *    the back-to-back sends; a rejected prompt does not (the maker said no).
 *  • ONE RE-PLAN ({@link runFundingFlow}): after the last receipt the chain is re-read and the
 *    plan rebuilt, as before. A wallet RPC a block behind the receipt still shows the old
 *    balance or allowance, so a non-empty plan is re-read for ~one block before it counts;
 *    what is then still missing (a lagging node that never caught up, a balance spent
 *    elsewhere) is re-prompted ONCE, only that step.
 *  • SIGN WHILE IT MINES: `onBroadcast` runs as soon as every funding call is broadcast (App
 *    asks for the order signature there) and is awaited before any re-prompt, so the wallet
 *    is never asked for two things at once.
 *
 * Pure orchestration over injected I/O, so each sequence is pinned by a test
 * (test/fundingFlow.test.ts).
 */
import type { Hex } from "viem";

import { t } from "../i18n";
import type { Call } from "./funding";
import { CONFIRM_PATIENCE_MS, isReceiptTimeout, isRejection, type TxEvent, type TxMeta } from "./txFlow";

type Dispatch = (e: TxEvent) => void;
type Receipt = { status: "success" | "reverted"; blockNumber?: bigint };

/** The funding calls as broadcast: `wait()` resolves once all are mined successfully, rejects on a revert. */
export interface Broadcast {
  /** How the calls went out: one wallet batch, or one transaction each. */
  via: "batch" | "sequential";
  wait: () => Promise<void>;
}

export interface SendIo {
  /** Broadcast one call; resolves with its hash once the wallet has sent it (no receipt). */
  send: (call: Call) => Promise<Hex>;
  wait: (hash: Hex) => Promise<Receipt>;
  blockNumber?: () => Promise<bigint>;
  now?: () => number;
}

/** A broadcast that stopped part-way: the calls before `index` are on their way (and were waited on). */
export class PartialBroadcastError extends Error {
  constructor(
    readonly cause: unknown,
    readonly index: number,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "PartialBroadcastError";
  }
}

async function waitPatiently(io: Pick<SendIo, "wait" | "now">, hash: Hex): Promise<Receipt> {
  const now = io.now ?? Date.now;
  const started = now();
  for (;;) {
    try {
      return await io.wait(hash);
    } catch (e) {
      // A receipt wait that times out is not a failure on 30 s blocks (txFlow `runTx`).
      if (isReceiptTimeout(e) && now() - started < CONFIRM_PATIENCE_MS) continue;
      throw e;
    }
  }
}

/**
 * Broadcast `calls` one after the other WITHOUT waiting for receipts in between, then wait
 * for each receipt once. The line shows each prompt, then the last transaction confirming.
 * `first` is the 1-based step of `calls[0]` in the whole flow, `of` its length.
 *
 * A prompt that fails part-way (the second one rejected) still waits for the calls already
 * broadcast, so the re-read that follows sees them, and then rejects with a
 * {@link PartialBroadcastError} carrying the wallet's error: the form then offers only
 * the step that is still missing.
 */
export async function sendBackToBack(dispatch: Dispatch, calls: readonly Call[], io: SendIo, first = 1, of = calls.length): Promise<Broadcast> {
  const sent: { hash: Hex; meta: TxMeta }[] = [];
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i]!;
    const meta: TxMeta = { label: call.label ?? t("Transaction"), step: first + i, of };
    dispatch({ type: "start", ...meta });
    let hash: Hex;
    try {
      hash = await io.send(call);
    } catch (error) {
      dispatch({ type: "error", error });
      // What was broadcast before this prompt still lands: let it, quietly.
      for (const s of sent) await waitPatiently(io, s.hash).catch(() => undefined);
      throw i === 0 ? error : new PartialBroadcastError(error, i);
    }
    dispatch({ type: "sent", hash });
    sent.push({ hash, meta });
  }
  let since: bigint | null = null;
  try {
    since = io.blockNumber ? await io.blockNumber() : null;
  } catch {
    since = null;
  }
  dispatch({ type: "confirming", sinceBlock: since });
  return {
    via: "sequential",
    wait: async () => {
      let block: bigint | null = null;
      for (const s of sent) {
        let r: Receipt;
        try {
          r = await waitPatiently(io, s.hash);
        } catch (error) {
          dispatch({ type: "start", ...s.meta });
          dispatch({ type: "sent", hash: s.hash });
          dispatch({ type: "error", error });
          throw error;
        }
        if (r.status !== "success") {
          const error = new Error(t("transaction reverted on-chain"));
          // The line names the transaction that reverted, not the last one sent.
          dispatch({ type: "start", ...s.meta });
          dispatch({ type: "sent", hash: s.hash });
          dispatch({ type: "error", error });
          throw error;
        }
        block = r.blockNumber ?? block;
      }
      dispatch({ type: "confirmed", block });
    },
  };
}

// ──────────────────────────── EIP-5792 ────────────────────────────

/** An EIP-1193 `request`, the only wallet surface this needs. */
export type WalletRequest = (args: { method: string; params?: unknown }) => Promise<unknown>;

const hexChain = (chainId: number) => `0x${chainId.toString(16)}`;

/**
 * Whether the wallet takes `wallet_sendCalls` on `chainId`: `wallet_getCapabilities` answers
 * for that chain (or for every chain, `0x0`), atomic or not. Any error (method not found,
 * a wallet that predates 5792) reads as no.
 */
export async function walletBatchSupport(request: WalletRequest, from: string, chainId: number): Promise<boolean> {
  try {
    const caps = (await request({ method: "wallet_getCapabilities", params: [from, [hexChain(chainId)]] })) as Record<string, unknown> | null;
    if (!caps || typeof caps !== "object") return false;
    const want = hexChain(chainId).toLowerCase();
    return Object.keys(caps).some((k) => {
      const key = k.toLowerCase();
      // Some wallets key chains in decimal; `0x0` = every chain.
      return key === want || key === "0x0" || key === String(chainId);
    });
  } catch {
    return false;
  }
}

/** Why a `wallet_sendCalls` attempt should fall back to the back-to-back sends (it never reached the chain). */
export class BatchUnsupportedError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "BatchUnsupportedError";
  }
}

export interface CallsIo {
  request: WalletRequest;
  from: string;
  chainId: number;
  /** Poll interval for `wallet_getCallsStatus`, ms (default 3 s: a tenth of a Rootstock block). */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface CallsStatus {
  pending: boolean;
  ok: boolean;
  /** The wallet never put anything on chain (EIP-5792 status 400). */
  offchain: boolean;
  lastHash: Hex | null;
  block: bigint | null;
}

/** EIP-5792 v2 (`status` 100/200/400/500/600, receipts) and the older v1 strings ("PENDING"/"CONFIRMED"). */
function readStatus(raw: unknown): CallsStatus {
  const r = (raw ?? {}) as { status?: unknown; receipts?: unknown };
  const receipts = Array.isArray(r.receipts) ? (r.receipts as { status?: unknown; transactionHash?: unknown; blockNumber?: unknown }[]) : [];
  const last = receipts[receipts.length - 1];
  const lastHash = last && typeof last.transactionHash === "string" ? (last.transactionHash as Hex) : null;
  let block: bigint | null = null;
  try {
    block = last && last.blockNumber !== undefined ? BigInt(last.blockNumber as string) : null;
  } catch {
    block = null;
  }
  const receiptsOk = receipts.every((x) => x.status === undefined || x.status === "0x1" || x.status === 1 || x.status === "success");
  if (typeof r.status === "number") {
    if (r.status < 200) return { pending: true, ok: false, offchain: false, lastHash, block };
    if (r.status < 300) return { pending: false, ok: receiptsOk, offchain: false, lastHash, block };
    return { pending: false, ok: false, offchain: r.status >= 400 && r.status < 500, lastHash, block };
  }
  if (r.status === "PENDING") return { pending: true, ok: false, offchain: false, lastHash, block };
  if (r.status === "CONFIRMED") return { pending: false, ok: receiptsOk, offchain: false, lastHash, block };
  return { pending: true, ok: false, offchain: false, lastHash, block };
}

/**
 * Send `calls` as ONE `wallet_sendCalls` request (one prompt) and track it as one line. A
 * wallet that refuses the method, the chain or the request shape (anything but the maker's
 * rejection) throws {@link BatchUnsupportedError}: the caller then sends back to back.
 * Resolves once the wallet has accepted the batch; `wait()` polls `wallet_getCallsStatus`.
 */
export async function sendWalletCalls(dispatch: Dispatch, calls: readonly Call[], io: CallsIo): Promise<Broadcast> {
  const label = calls.map((c) => c.label ?? t("Transaction")).join(" + ");
  const meta: TxMeta = { label, step: 1, of: 1 };
  dispatch({ type: "start", ...meta });
  let id: string;
  try {
    const res = (await io.request({
      method: "wallet_sendCalls",
      params: [
        {
          version: "2.0.0",
          chainId: hexChain(io.chainId),
          from: io.from,
          // Not atomic: an EOA without 7702 executes them as sequential transactions anyway.
          atomicRequired: false,
          calls: calls.map((c) => ({ to: c.to, data: c.data, ...(c.value ? { value: `0x${c.value.toString(16)}` } : {}) })),
        },
      ],
    })) as unknown;
    id = typeof res === "string" ? res : String((res as { id?: unknown } | null)?.id ?? "");
    if (!id) throw new Error("wallet_sendCalls returned no id");
  } catch (error) {
    if (isRejection(error)) {
      dispatch({ type: "error", error });
      throw error;
    }
    // Unsupported, a chain or capability it refuses, a malformed answer: nothing was sent.
    dispatch({ type: "reset" });
    throw new BatchUnsupportedError(error);
  }
  // The batch id is not a transaction hash: the line shows no link until a receipt names one.
  dispatch({ type: "sent", hash: id as Hex });
  dispatch({ type: "confirming", sinceBlock: null });
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = io.now ?? Date.now;
  return {
    via: "batch",
    wait: async () => {
      const started = now();
      for (;;) {
        let s: CallsStatus | null = null;
        try {
          s = readStatus(await io.request({ method: "wallet_getCallsStatus", params: [id] }));
        } catch {
          s = null; // a status read that fails is retried, like a receipt timeout
        }
        if (s && !s.pending) {
          if (s.lastHash) {
            dispatch({ type: "start", ...meta });
            dispatch({ type: "sent", hash: s.lastHash });
          }
          if (!s.ok) {
            const error = s.offchain ? new BatchUnsupportedError(new Error("the wallet did not submit the batch")) : new Error(t("transaction reverted on-chain"));
            dispatch({ type: "error", error });
            throw error;
          }
          dispatch({ type: "confirmed", block: s.block });
          return;
        }
        if (now() - started > CONFIRM_PATIENCE_MS) {
          const error = new Error(t("the wallet has not confirmed the batch yet; check your wallet's activity"));
          dispatch({ type: "error", error });
          throw error;
        }
        await sleep(io.pollMs ?? 3_000);
      }
    },
  };
}

/**
 * The `submit` a funding flow uses: a multi-call plan goes out as ONE `wallet_sendCalls`
 * when the wallet answers `wallet_getCapabilities` for the chain (asked once per flow), and
 * back to back otherwise — and on ANY refusal of the batch short of the maker's own
 * rejection, for the rest of the flow. A batch the wallet accepted but never submitted
 * (EIP-5792 status 400) put nothing on chain: its `wait()` resolves, and the re-plan that
 * follows sends what is still missing back to back. A single call is always a plain send.
 * `onShown` marks an error the status line already shows (so the form does not repeat it).
 */
export function fundingSubmitter(
  dispatch: Dispatch,
  deps: { io: SendIo; request: WalletRequest; from: string; chainId: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; onShown?: (e: unknown) => unknown },
): (calls: Call[], first: number, of: number) => Promise<Broadcast> {
  let batch: boolean | undefined;
  const shown = (e: unknown) => {
    deps.onShown?.(e);
    return e;
  };
  return async (calls, first, of) => {
    if (calls.length > 1) {
      batch ??= await walletBatchSupport(deps.request, deps.from, deps.chainId);
      if (batch) {
        try {
          const b = await sendWalletCalls(dispatch, calls, {
            request: deps.request,
            from: deps.from,
            chainId: deps.chainId,
            ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
            ...(deps.sleep ? { sleep: deps.sleep } : {}),
          });
          return {
            via: b.via,
            wait: () =>
              b.wait().catch((e: unknown) => {
                if (e instanceof BatchUnsupportedError) {
                  batch = false;
                  return;
                }
                throw shown(e);
              }),
          };
        } catch (e) {
          if (!(e instanceof BatchUnsupportedError)) throw shown(e);
          batch = false;
        }
      }
    }
    try {
      const b = await sendBackToBack(dispatch, calls, deps.io, first, of);
      return { via: b.via, wait: () => b.wait().catch((e: unknown) => Promise.reject(shown(e))) };
    } catch (e) {
      throw shown(e);
    }
  };
}

// ──────────────────────────── sign while it mines ────────────────────────────

/** What a signature taken during funding gets: `signed()` once done, `done` = the funding outcome. */
export interface FundingGate {
  /** The signature is done (or abandoned): the funding flow may re-prompt a missing step now. Idempotent. */
  signed: () => void;
  /** Resolves `true` when the funding completed, `false` when it did not. */
  done: Promise<boolean>;
  /** The pay-token amount being funded (the order's input), wei. */
  fundedWei: bigint;
}

/**
 * FUND, THEN SIGN WHILE IT MINES. `fund` broadcasts the funding and calls `onBroadcast` once
 * everything is out; that is when `signAndPost` runs, with a {@link FundingGate} it must pass
 * to {@link afterFunding} before posting. When nothing had to be sent, `signAndPost` runs
 * plainly (no gate). When the first prompt is rejected, nothing is signed.
 */
export async function fundThenSign(a: {
  fund: (opts: { onBroadcast: () => Promise<void> }) => Promise<boolean>;
  signAndPost: (gate?: FundingGate) => Promise<void>;
  fundedWei: bigint;
}): Promise<void> {
  let release!: () => void;
  const signatureDone = new Promise<void>((r) => (release = r));
  let settle!: (ok: boolean) => void;
  const done = new Promise<boolean>((r) => (settle = r));
  let started = false;
  const ok = await a
    .fund({
      onBroadcast: () => {
        started = true;
        void a.signAndPost({ signed: release, done, fundedWei: a.fundedWei });
        return signatureDone;
      },
    })
    .catch(() => false);
  settle(ok);
  if (ok && !started) await a.signAndPost();
}

/**
 * The step between a signature and its post: release the funding flow, show "funding, then
 * posting", and wait for the last receipt. Funding that did not complete HOLDS the signed
 * order (`hold`: resolves `true` once the funding covers it after all, `false` to drop it).
 * No gate: post at once.
 */
export async function afterFunding(
  gate: FundingGate | undefined,
  hold: () => Promise<boolean>,
  phase: (p: "funding" | "held") => void,
): Promise<boolean> {
  if (!gate) return true;
  gate.signed();
  phase("funding");
  if (await gate.done) return true;
  phase("held");
  return hold();
}

// ──────────────────────────── the flow ────────────────────────────

export interface FundingFlowIo {
  /** Re-read the chain and plan what is still missing. Throws when the plan is blocked. */
  plan: () => Promise<Call[]>;
  /** Broadcast `calls` (a 5792 batch or back to back); `first`/`of` place them in the flow for the line. */
  submit: (calls: Call[], first: number, of: number) => Promise<Broadcast>;
  /** Runs once every call of the first round is broadcast (App: the order signature); awaited before a re-prompt. */
  onBroadcast?: () => Promise<void>;
  /** Re-reads while a just-mined step still shows as missing (the wallet's node behind the receipt). */
  settleRetries?: number;
  settleDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** For the refusal when a wrap's balance never shows up. */
  nativeSymbol?: string | null;
}

/** Re-reads after a funding round before a step counts as missing: 10 × 3 s, about one Rootstock block. */
export const SETTLE_RETRIES = 10;
export const SETTLE_DELAY_MS = 3_000;

/**
 * Plan, broadcast everything, (sign while it mines), wait once, re-plan; re-prompt only what
 * is still missing, once. Resolves `true` when the plan is empty at the end, i.e. the order
 * is fillable as far as funding goes; `false` when there was nothing to do is impossible —
 * an empty first plan resolves `true` without sending (and without `onBroadcast`).
 * Rejects with the wallet's error (a rejected prompt) or a revert.
 */
export async function runFundingFlow(io: FundingFlowIo): Promise<{ sent: number; via: Broadcast["via"] | null }> {
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const retries = io.settleRetries ?? SETTLE_RETRIES;
  const delay = io.settleDelayMs ?? SETTLE_DELAY_MS;
  let calls = await io.plan();
  if (!calls.length) return { sent: 0, via: null };
  let step = 0;
  let via: Broadcast["via"] | null = null;
  for (let round = 0; ; round++) {
    const b = await io.submit(calls, step + 1, step + calls.length);
    via = via ?? b.via;
    step += calls.length;
    const sent = calls;
    if (round === 0 && io.onBroadcast) {
      // Both settle before anything else happens: a revert is not reported, and nothing is
      // re-prompted, while the wallet still shows the signature request.
      const [, w] = await Promise.allSettled([io.onBroadcast(), b.wait()]);
      if (w.status === "rejected") throw w.reason;
    } else {
      await b.wait();
    }
    // Every sent call is mined: a plan still holding one of their kinds is the wallet's node
    // answering from before the receipt. Re-read it for ~a block before it counts.
    let next: Call[] = [];
    for (let attempt = 0; ; attempt++) {
      next = await io.plan();
      if (!next.length) return { sent: step, via };
      if (attempt >= retries) break;
      await sleep(delay);
    }
    if (round >= 1) {
      const wrapShort = next.some((c) => c.value) && sent.some((c) => c.value);
      throw new Error(
        wrapShort
          ? t("{symbol} wrapped, but the balance is still short. Try again", { symbol: io.nativeSymbol ?? "" })
          : t("Funding confirmed, but the wallet's node still reads it as missing. Try again in a block"),
      );
    }
    calls = next;
  }
}
