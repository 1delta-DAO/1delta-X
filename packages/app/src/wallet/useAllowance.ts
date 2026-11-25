import { useCallback, useEffect, useReducer, useState } from "react";
import { createPublicClient, createWalletClient, custom, decodeFunctionData, erc20Abi, type Address, type Hex } from "viem";

import { chainById } from "../config/chains";
import { readClientFor } from "./readClient";
import { DeploymentMismatchError, readFundingState, userTxGas, verifyDeployment, type Reader } from "../lib/chain";
import { fundingCalls, planFunding, revokeCalls, type Call, type FundingState, type WrapSource } from "../lib/funding";
import { fundingSubmitter, PartialBroadcastError, runFundingFlow, type WalletRequest } from "../lib/fundingFlow";
import { IDLE, inFlight, isRejection, txReducer, type TxState } from "../lib/txFlow";
import type { EIP1193Provider } from "./eip6963";

export interface AllowanceArgs {
  provider: EIP1193Provider | null;
  owner: Address | null;
  chainId: number;
  onChain: boolean;
  /** The token the order spends. Null while nothing is selected. */
  token: Address | null;
  /** The deployment the order is signed into. Null when nothing is deployed. */
  deployment: { permit3: Address; settlement: Address } | null;
  /**
   * `token` is the chain's wrapped native coin (WRBTC) and may be minted from the
   * native balance: `fund` then wraps the shortfall first (lib/funding.ts).
   */
  autoWrap?: { nativeSymbol: string } | null;
  /** Called after a transaction that moved balances (a wrap), so the form re-reads them. */
  onBalancesChanged?: () => void;
}

export interface AllowanceState {
  /**
   * Both funding legs as the chain reports them. `undefined` means unknown —
   * not read yet, or the deployment failed verification — never zero.
   */
  funding: FundingState | undefined;
  /** Set when the configured Permit3 is not the one Settlement uses; nothing is offered then. */
  mismatch: string | null;
  busy: boolean;
  error: string | null;
  /** The transaction in flight (or the last one's end): wallet → submitted → confirming → confirmed / failed. */
  tx: TxState;
  /**
   * Send whatever `planFunding` says is missing for an order of `amount` wei
   * living `ttlSeconds` (the wrap, the exact approval; for a strict-mode maker the exact
   * ERC-20 approval to Permit3 and the expiring Permit3 grant, A-IMMUT-1), all broadcast
   * before any receipt is awaited (lib/fundingFlow.ts). Resolves `true` once nothing is
   * missing; `false` when a prompt was rejected or something failed (`error` / `tx` say what).
   */
  fund: (amount: bigint, ttlSeconds: number, opts?: FundOptions) => Promise<boolean>;
  /** Clear both legs — the "no standing allowance" promise, kept by an action rather than a claim. */
  revoke: () => Promise<void>;
  refresh: () => void;
}

export interface FundOptions {
  /**
   * Runs once every funding call is broadcast, while they mine (App: the order signature),
   * and is awaited before anything is re-prompted. Must not throw.
   */
  onBroadcast?: () => Promise<void>;
}

function message(e: unknown): string {
  if (typeof e === "object" && e && "message" in e) {
    // Wallet errors arrive as multi-paragraph dumps; the first line is the part
    // a person can act on.
    return String((e as { message: unknown }).message).split("\n")[0]!;
  }
  return String(e);
}

export function useAllowance(args: AllowanceArgs): AllowanceState {
  const { provider, owner, chainId, onChain, token } = args;
  const permit3 = args.deployment?.permit3 ?? null;
  const settlement = args.deployment?.settlement ?? null;
  const [funding, setFunding] = useState<FundingState | undefined>(undefined);
  const [mismatch, setMismatch] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [tx, dispatchTx] = useReducer(txReducer, IDLE);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    const read = owner ? readClientFor(chainId, provider, onChain) : null;
    if (!read || !owner || !token || !permit3 || !settlement) {
      setFunding(undefined);
      return;
    }

    let alive = true;
    const client = read as unknown as Reader;
    void verifyDeployment(client, { settlement, permit3 })
      .then(() => {
        if (alive) setMismatch(null);
        return readFundingState(client, { token, owner, permit3, settlement });
      })
      .then((state) => alive && setFunding(state))
      .catch((e) => {
        if (!alive) return;
        setFunding(undefined);
        if (e instanceof DeploymentMismatchError) setMismatch(message(e));
      });
    return () => {
      alive = false;
    };
  }, [provider, owner, token, permit3, settlement, chainId, onChain, nonce]);

  // A pending approval belongs to one token and deployment; changing either
  // leaves its error describing something no longer on screen.
  useEffect(() => {
    setError(null);
    dispatchTx({ type: "reset" });
  }, [token, permit3, settlement, chainId]);

  const wrapping = args.autoWrap ?? null;
  const onBalancesChanged = args.onBalancesChanged;

  /**
   * Run a funding flow (lib/fundingFlow.ts `runFundingFlow`) against fresh chain state:
   * `plan` re-reads and plans what is missing, every call it returns is BROADCAST before any
   * receipt is awaited (one `wallet_sendCalls` prompt where the wallet supports EIP-5792),
   * one wait, one re-plan. Resolves `true` when nothing is missing at the end.
   */
  const send = useCallback(
    async (
      plan: (ctx: { reader: Reader; reread: () => Promise<FundingState>; nativeBalance: () => Promise<bigint> }) => Promise<Call[]>,
      opts: { onBroadcast?: () => Promise<void>; wrapped?: boolean } = {},
    ): Promise<boolean> => {
      if (!provider || !owner || !token || !permit3 || !settlement) return false;
      const config = chainById(chainId);
      if (!config) return false;

      setBusy(true);
      setError(null);
      const publicClient = createPublicClient({ chain: config.chain, transport: custom(provider) });
      const wallet = createWalletClient({ account: owner, chain: config.chain, transport: custom(provider) });
      const reader = publicClient as unknown as Reader;
      // Failures the status line already shows (tx state) are not repeated as `error`.
      const shown = new Set<unknown>();
      const show = (e: unknown) => {
        shown.add(e);
        if (e instanceof PartialBroadcastError) shown.add(e.cause);
        return e;
      };
      try {
        // Re-verified and re-read at click time: the plan is built from what the chain
        // says NOW, not from a render that may be a block old.
        await verifyDeployment(reader, { settlement, permit3 });
        let state: FundingState | undefined;
        const reread = async () => (state = await readFundingState(reader, { token, owner, permit3, settlement }));
        const ctx = { reader, reread, nativeBalance: () => publicClient.getBalance({ address: owner }) };
        const io = {
          send: async (call: Call): Promise<Hex> => {
            const txReq = async () => ({
              to: call.to,
              data: call.data,
              chain: config.chain,
              account: owner,
              ...(call.value ? { value: call.value } : {}),
              ...(await userTxGas(publicClient, config.chain.id)),
            });
            try {
              return await wallet.sendTransaction(await txReq());
            } catch (e) {
              // Some ERC-20s refuse to move a non-zero allowance straight to another
              // non-zero value: reset that spender to zero (and let it mine: the approve's
              // gas estimate reads the chain), then retry. Never a wrap (`value`), never a
              // prompt the user rejected.
              const spender = call.value ? null : standingSpender(call, token, settlement, state);
              if (!spender || isRejection(e)) throw e;
              const reset = await wallet.writeContract({
                address: token,
                abi: erc20Abi,
                functionName: "approve",
                args: [spender, 0n],
                ...(await userTxGas(publicClient, config.chain.id)),
              });
              await publicClient.waitForTransactionReceipt({ hash: reset });
              return await wallet.sendTransaction(await txReq());
            }
          },
          wait: (hash: Hex) => publicClient.waitForTransactionReceipt({ hash }),
          blockNumber: () => publicClient.getBlockNumber(),
        };
        // EIP-5792 where the wallet takes it (one prompt for a multi-call plan), else back to back.
        const submit = fundingSubmitter(dispatchTx, {
          io,
          request: provider.request.bind(provider) as WalletRequest,
          from: owner,
          chainId,
          onShown: show,
        });
        await runFundingFlow({
          plan: () => plan(ctx),
          submit: async (calls, first, of) => {
            const b = await submit(calls, first, of);
            return {
              via: b.via,
              wait: () =>
                b.wait().then(() => {
                  if (opts.wrapped && calls.some((c) => c.value)) onBalancesChanged?.();
                }),
            };
          },
          ...(opts.onBroadcast ? { onBroadcast: opts.onBroadcast } : {}),
          nativeSymbol: wrapping?.nativeSymbol ?? null,
        });
        return true;
      } catch (e) {
        // A declined prompt is an ordinary outcome: report it and leave the reading at
        // whatever the chain actually says.
        if (!shown.has(e)) setError(message(e));
        return false;
      } finally {
        refresh();
        setBusy(false);
      }
    },
    [provider, owner, token, permit3, settlement, chainId, refresh, onBalancesChanged, wrapping?.nativeSymbol],
  );

  const nativeSymbol = wrapping?.nativeSymbol ?? null;
  const fund = useCallback(
    (amount: bigint, ttlSeconds: number, opts?: FundOptions) =>
      send(
        async ({ reader, reread, nativeBalance: readNative }) => {
          const targets = { token: token!, permit3: permit3!, settlement: settlement! };
          // The wallet's balances NOW: a wrap is sized from what the chain says, never from a
          // render that may be a block old.
          const [state, wrap] = await Promise.all([
            reread(),
            nativeSymbol === null
              ? Promise.resolve(undefined)
              : Promise.all([
                  reader.readContract({ address: token!, abi: erc20Abi, functionName: "balanceOf", args: [owner!] }) as Promise<bigint>,
                  readNative(),
                ]).then(([tokenBalance, nativeBalance]): WrapSource => ({ tokenBalance, nativeBalance, nativeSymbol })),
          ]);
          const plan = planFunding(state, amount, ttlSeconds, Math.floor(Date.now() / 1000), wrap);
          if (plan.blocked) throw new Error(plan.blocked);
          return fundingCalls(plan.steps, targets);
        },
        { ...(opts?.onBroadcast ? { onBroadcast: opts.onBroadcast } : {}), wrapped: nativeSymbol !== null },
      ),
    [send, token, permit3, settlement, owner, nativeSymbol],
  );

  const revoke = useCallback(
    () => send(async ({ reread }) => revokeCalls(await reread(), { token: token!, permit3: permit3!, settlement: settlement! })).then(() => undefined),
    [send, token, permit3, settlement],
  );

  return { funding, mismatch, busy: busy || inFlight(tx), error, tx, fund, revoke, refresh };
}

/**
 * The spender an ERC-20 `approve` call targets when it already holds a NON-zero allowance
 * (the case some tokens refuse to change without a reset to 0), else null.
 */
function standingSpender(call: Call, token: Address, settlement: Address, state: FundingState | undefined): Address | null {
  if (!state || call.to.toLowerCase() !== token.toLowerCase()) return null;
  try {
    const d = decodeFunctionData({ abi: erc20Abi, data: call.data });
    if (d.functionName !== "approve") return null;
    const [spender] = d.args as readonly [Address, bigint];
    // The direct surface (Settlement) and the Permit3 leg each carry their own allowance.
    const standing = spender.toLowerCase() === settlement.toLowerCase() ? (state.directAllowance ?? 0n) : state.erc20Allowance;
    return standing > 0n ? spender : null;
  } catch {
    return null;
  }
}
