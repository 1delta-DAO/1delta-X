import { useCallback, useReducer, useState } from "react";
import { createPublicClient, createWalletClient, custom, formatUnits, getAddress, isAddress, maxUint256, zeroAddress, type Address } from "viem";

import { chainById } from "../config/chains";
import type { SolverAdminState } from "../hooks/useSolverAdmin";
import { userTxGas } from "../lib/chain";
import { shortHex } from "../lib/format";
import {
  grantCall,
  isFloat,
  returnable,
  returnToFunderCall,
  sweepable,
  sweepAllCall,
  sweepToFunderCall,
  withdrawCall,
  SWEEP_KEEP,
  type AdminCall,
  type GrantRow,
  type SolverRow,
  type SolverView,
} from "../lib/solverAdmin";
import { IDLE, inFlight, runTx, txReducer } from "../lib/txFlow";
import type { WalletState } from "../wallet/useWallet";
import { TxStatus } from "./TxStatus";

/**
 * The operator page (`#solver`, lib/solverAdmin.ts). Operator-only, so English only
 * (no `t()`): it lists what each solver contract holds and sends the one call that
 * takes it out, for the roles the connected address holds on chain.
 */
export function SolverAdmin({ chainId, wallet, admin, onChain }: { chainId: number; wallet: WalletState; admin: SolverAdminState; onChain: boolean }) {
  const [tx, dispatch] = useReducer(txReducer, IDLE);
  const [toInput, setToInput] = useState("");
  const to: Address | null = toInput.trim() === "" ? wallet.address : isAddress(toInput.trim()) ? getAddress(toInput.trim()) : null;
  const busy = inFlight(tx);

  const send = useCallback(
    async (label: string, call: AdminCall) => {
      const config = chainById(chainId);
      if (wallet.address && !onChain) return void wallet.switchChain(chainId);
      if (!wallet.provider || !wallet.address || !config) return;
      if (!window.confirm(`${label}?\n\nOne transaction to ${call.to}.`)) return;
      const account = wallet.address;
      const client = createWalletClient({ account, chain: config.chain, transport: custom(wallet.provider) });
      const reader = createPublicClient({ chain: config.chain, transport: custom(wallet.provider) });
      try {
        await runTx(dispatch, { label, step: 1, of: 1 }, {
          send: async () => client.sendTransaction({ to: call.to, data: call.data, chain: config.chain, account, ...(await userTxGas(reader, config.chain.id)) }),
          wait: (hash) => reader.waitForTransactionReceipt({ hash }),
          blockNumber: () => reader.getBlockNumber(),
        });
      } catch {
        // the status line says what happened
      } finally {
        admin.refresh();
      }
    },
    [chainId, wallet, onChain, admin],
  );

  if (!wallet.address) {
    return <div className="box boxbody">Connect the wallet of a solver operator or owner.</div>;
  }
  if (!admin.access) {
    return (
      <div className="box boxbody">
        {admin.loading ? "Reading the solver contracts…" : `${shortHex(wallet.address, 6, 4)} holds no role on this chain's solver contracts.`}
        {admin.error && <div className="signerr">{admin.error}</div>}
      </div>
    );
  }

  return (
    <div className="dash">
      <div className="box boxbody">
        <label className="capnote dim">
          Send withdrawals and sweeps to{" "}
          <input value={toInput} placeholder={wallet.address} onChange={(e) => setToInput(e.target.value)} spellCheck={false} style={{ width: "28em", maxWidth: "100%" }} />
        </label>
        {to === null && <div className="signerr">Not an address.</div>}
        <div>
          <button type="button" className="linkbtn" disabled={admin.loading} onClick={admin.refresh}>
            {admin.loading ? "reading…" : "refresh"}
          </button>
        </div>
        <TxStatus state={tx} chainId={chainId} />
        {admin.error && <div className="signerr">{admin.error}</div>}
      </div>
      {admin.views.map((v) => (
        <SolverCard key={v.contract.address} view={v} to={to} busy={busy} send={send} />
      ))}
    </div>
  );
}

const amount = (r: SolverRow, wei: bigint) => `${formatUnits(wei, r.token.decimals)} ${r.token.symbol}`;

/** An allowance as the page shows it: anything at or above 2^255 reads as unlimited (max approvals tick down on use). */
const UNLIMITED = 1n << 255n;
const fmtAllowance = (a: bigint) => (a >= UNLIMITED ? "unlimited" : a === 0n ? "none" : formatUnits(a, 18));

function SolverCard({ view, to, busy, send }: { view: SolverView; to: Address | null; busy: boolean; send: (label: string, call: AdminCall) => Promise<void> }) {
  const { contract } = view;
  const rows = view.rows.filter((r) => r.balance > 0n || (r.owed ?? 0n) > 0n);
  const custodial = contract.kind === "inventory" || contract.kind === "redeem";
  const role = view.owner ? "owner" : view.operator ? "operator" : "no role";
  const sweep = contract.kind === "aggregator" ? sweepable(view) : [];
  return (
    <div className="box">
      <div className="boxhead">
        <span className="lbl">
          {contract.name} · {shortHex(contract.address, 6, 4)} · you: {role}
        </span>
      </div>
      <div className="sx">
        <table className="o">
          <thead>
            <tr>
              <th>Token</th>
              <th>Balance</th>
              {contract.kind === "inventory" && <th>Owed to funder</th>}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td className="empty" colSpan={4}>
                  Holds nothing.
                </td>
              </tr>
            ) : (
              rows.map((r) => {
                const back = returnable(r);
                return (
                  <tr key={r.token.address}>
                    <td>{r.token.symbol}</td>
                    <td>{formatUnits(r.balance, r.token.decimals)}</td>
                    {contract.kind === "inventory" && <td className="faint">{formatUnits(r.owed ?? 0n, r.token.decimals)}</td>}
                    <td>
                      {custodial && view.owner && r.balance > 0n && to && (
                        <button
                          type="button"
                          className="linkbtn"
                          disabled={busy}
                          onClick={() => void send(`Withdraw ${amount(r, r.balance)} to ${to}`, withdrawCall(contract.address, r.token.address, r.balance, to))}
                        >
                          withdraw all
                        </button>
                      )}{" "}
                      {contract.kind === "inventory" && view.operator && back > 0n && r.token.address !== zeroAddress && view.funder && (
                        <button
                          type="button"
                          className="linkbtn"
                          disabled={busy}
                          onClick={() => void send(`Return ${amount(r, back)} to the funder ${view.funder}`, returnToFunderCall(contract.address, r.token.address, back))}
                        >
                          return {formatUnits(back, r.token.decimals)} to funder
                        </button>
                      )}{" "}
                      {contract.kind === "redeem" && view.operator && r.balance > 0n && view.funder && view.funder !== zeroAddress && !isFloat(view, r.token.address) && (
                        <button
                          type="button"
                          className="linkbtn"
                          disabled={busy}
                          onClick={() => void send(`Sweep ${amount(r, r.balance)} to the funder ${view.funder}`, sweepToFunderCall(contract.address, [r.token.address]))}
                        >
                          sweep to funder
                        </button>
                      )}
                      {isFloat(view, r.token.address) && <span className="capnote dim"> fee float, kept</span>}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      <div className="boxbody">
        {contract.kind === "aggregator" &&
          (view.operator ? (
            sweep.length > 0 && to ? (
              <button
                type="button"
                className="linkbtn"
                disabled={busy}
                onClick={() =>
                  void send(
                    `Sweep ${sweep.map((t) => t.symbol).join(", ")} to ${to} (keeping ${SWEEP_KEEP} wei each)`,
                    sweepAllCall(
                      contract.address,
                      sweep.map((t) => t.address),
                      to,
                    ),
                  )
                }
              >
                sweep all to {shortHex(to, 6, 4)}
              </button>
            ) : (
              <span className="capnote dim">Nothing above the 1-wei floors.</span>
            )
          ) : (
            <span className="capnote dim">Sweeping needs one of the contract's operators.</span>
          ))}
        {contract.kind === "redeem" && (
          <span className="capnote dim">
            Funder {view.funder ? shortHex(view.funder, 6, 4) : "none"} · owner {view.ownerAddress ? shortHex(view.ownerAddress, 6, 4) : "?"}.{" "}
            {view.owner ? "As owner you can withdraw anything and set the standing grants below." : "Only the owner can withdraw or set grants; an operator can sweep to the funder."}
          </span>
        )}
        {contract.kind === "inventory" && (
          <span className="capnote dim">
            Funder {view.funder ? shortHex(view.funder, 6, 4) : "none"} · owner {view.ownerAddress ? shortHex(view.ownerAddress, 6, 4) : "?"}.{" "}
            {view.owner ? "As owner you can withdraw anything, RBTC included." : "Only the owner can withdraw; an operator can only return the funder's loan to the funder."}
          </span>
        )}
      </div>
      {view.grants.length > 0 && <Grants view={view} busy={busy} send={send} />}
    </div>
  );
}

/** The contract's standing allowances; the owner sets or revokes one through the contract's `execute`. */
function Grants({ view, busy, send }: { view: SolverView; busy: boolean; send: (label: string, call: AdminCall) => Promise<void> }) {
  const solver = view.contract.address;
  const set = (g: GrantRow, to: bigint, verb: string) =>
    void send(`${verb}: ${shortHex(solver, 6, 4)} approves ${g.grant.symbol} to ${g.grant.spender}`, grantCall(solver, g.grant, to));
  return (
    <div className="sx">
      <table className="o">
        <thead>
          <tr>
            <th>Grant</th>
            <th>Spender</th>
            <th>Allowance</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {view.grants.map((g) => (
            <tr key={`${g.grant.token}-${g.grant.spender}`}>
              <td>
                {g.grant.symbol} <span className="faint">{g.grant.purpose}</span>
              </td>
              <td className="faint">{shortHex(g.grant.spender, 6, 4)}</td>
              <td className={g.allowance === 0n ? "warn" : undefined}>{fmtAllowance(g.allowance)}</td>
              <td>
                {view.owner && g.allowance < UNLIMITED && (
                  <button type="button" className="linkbtn" disabled={busy} onClick={() => set(g, maxUint256, "Approve unlimited")}>
                    approve unlimited
                  </button>
                )}{" "}
                {view.owner && g.allowance > 0n && (
                  <button type="button" className="linkbtn" disabled={busy} onClick={() => set(g, 0n, "Revoke")}>
                    revoke
                  </button>
                )}
                {!view.owner && g.allowance < UNLIMITED && (
                  <span className="capnote dim">
                    owner {view.ownerAddress ? shortHex(view.ownerAddress, 6, 4) : "?"} only ·{" "}
                    <button type="button" className="linkbtn" onClick={() => void navigator.clipboard?.writeText(grantCall(solver, g.grant, maxUint256).data)}>
                      copy calldata
                    </button>
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
