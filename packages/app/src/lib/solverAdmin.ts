/**
 * The operator page (`#solver`): balances held by our solver contracts, and the calls
 * that take them out. Shown only to an address the contracts themselves name:
 *
 *   • AggregatorFillSolver (route fills, retain mode): any of its four immutable
 *     operators may `sweepAll(tokens, to, keep)`. keep = 1 leaves the 1-wei floors
 *     that keep the next fill's balance writes warm (INVENTORY-POLICY §6).
 *   • RootstockInventorySolver (the redeem solver, task 32): its OWNER may
 *     `withdraw(token, amount, to)` anything (token 0 = RBTC); an operator may only
 *     `returnToFunder(token, amount)`, up to what the funder lent and is owed, and it
 *     always goes to the funder.
 *
 * Roles are read on chain every time: the page grants nothing, the contracts decide.
 */
import { encodeFunctionData, erc20Abi, zeroAddress, type Address, type Hex } from "viem";

import { TOKENS } from "../config/markets";

export type SolverKind = "aggregator" | "inventory";

export interface SolverContract {
  kind: SolverKind;
  name: string;
  address: Address;
}

/** Our solver contracts per chain (docs/deployment-rootstock-beta.md). v1 `0x33cc…` and v2 `0x48db…` hold only 1-wei floors (2026-12-03): left out. */
export const SOLVER_CONTRACTS: Record<number, SolverContract[]> = {
  30: [
    { kind: "aggregator", name: "AggregatorFillSolver v3 (route fills)", address: "0x5987A4AFE1b680DAC657506B69C56b06FFe86cD1" },
    { kind: "inventory", name: "RootstockInventorySolver (redeem solver)", address: "0x8EbfD8ee6736B5797D77b1B5B22EBe7B668e2743" },
  ],
};

export const AGGREGATOR_ADMIN_ABI = [
  { type: "function", name: "isOperator", stateMutability: "view", inputs: [{ name: "who", type: "address" }], outputs: [{ type: "bool" }] },
  {
    type: "function",
    name: "sweepAll",
    stateMutability: "nonpayable",
    inputs: [
      { name: "tokens", type: "address[]" },
      { name: "to", type: "address" },
      { name: "keep", type: "uint256" },
    ],
    outputs: [],
  },
] as const;

export const INVENTORY_ADMIN_ABI = [
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "operators", stateMutability: "view", inputs: [{ name: "who", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "funder", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  {
    type: "function",
    name: "owedToFunder",
    stateMutability: "view",
    inputs: [
      { name: "funder", type: "address" },
      { name: "token", type: "address" },
    ],
    outputs: [{ type: "uint256" }],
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
] as const;

/** The balance floor `sweepAll` leaves per token (AggregatorFillSolver retain mode). */
export const SWEEP_KEEP = 1n;

export interface AdminToken {
  symbol: string;
  /** `zeroAddress` = the native coin (RBTC). */
  address: Address;
  decimals: number;
}

/**
 * Tokens the solvers have been paid in that the app no longer lists: legacy RIFP (removed
 * from the markets 2026-11-26) still sits in v3's retained spread.
 */
const RETIRED_TOKENS: Record<number, AdminToken[]> = {
  30: [{ symbol: "RIFP (legacy)", address: "0xf4d27c56595ed59b66cc7f03cff5193e4bd74a61", decimals: 18 }],
};

/** The native coin first, then every pinned token of the chain, then the retired ones. */
export function adminTokens(chainId: number, nativeSymbol: string): AdminToken[] {
  const pinned = Object.entries(TOKENS[chainId] ?? {}).map(([symbol, p]) => ({ symbol, address: p.address as Address, decimals: p.decimals }));
  return [{ symbol: nativeSymbol, address: zeroAddress, decimals: 18 }, ...pinned, ...(RETIRED_TOKENS[chainId] ?? [])];
}

export interface SolverRow {
  token: AdminToken;
  balance: bigint;
  /** Redeem solver only: what its funder lent in this token and is still owed. */
  owed?: bigint;
}

export interface SolverView {
  contract: SolverContract;
  /** May sweep (aggregator) / return loans (inventory). */
  operator: boolean;
  /** Redeem solver only: may withdraw anything. */
  owner: boolean;
  ownerAddress?: Address;
  funder?: Address;
  rows: SolverRow[];
}

export interface AdminReader {
  readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
  getBalance(args: { address: Address }): Promise<bigint>;
}

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** One contract's roles for `who` and its balances (and, for the redeem solver, the funder's loans). */
export async function readSolver(reader: AdminReader, contract: SolverContract, tokens: AdminToken[], who: Address): Promise<SolverView> {
  // One token that cannot be read (a bad address, a token that reverts) shows as 0, not a dead page.
  const balanceOf = (t: AdminToken) =>
    t.address === zeroAddress
      ? reader.getBalance({ address: contract.address })
      : (reader.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [contract.address] }) as Promise<bigint>).catch(() => 0n);
  if (contract.kind === "aggregator") {
    const [operator, balances] = await Promise.all([
      reader.readContract({ address: contract.address, abi: AGGREGATOR_ADMIN_ABI, functionName: "isOperator", args: [who] }) as Promise<boolean>,
      Promise.all(tokens.map(balanceOf)),
    ]);
    return { contract, operator, owner: false, rows: tokens.map((token, i) => ({ token, balance: balances[i]! })) };
  }
  const read = (functionName: string, args?: readonly unknown[]) => reader.readContract({ address: contract.address, abi: INVENTORY_ADMIN_ABI, functionName, ...(args ? { args } : {}) });
  const [ownerAddress, isOp, funder, balances] = await Promise.all([
    read("owner") as Promise<Address>,
    read("operators", [who]) as Promise<boolean>,
    read("funder") as Promise<Address>,
    Promise.all(tokens.map(balanceOf)),
  ]);
  const owed = await Promise.all(tokens.map((t) => (t.address === zeroAddress || funder === zeroAddress ? 0n : (read("owedToFunder", [funder, t.address]) as Promise<bigint>))));
  const owner = same(ownerAddress, who);
  return {
    contract,
    // `onlyOperator` admits the owner too.
    operator: isOp || owner,
    owner,
    ownerAddress,
    funder,
    rows: tokens.map((token, i) => ({ token, balance: balances[i]!, owed: owed[i]! })),
  };
}

/** Whether `who` may act on any of the contracts read: the page (and its tab) shows only then. */
export function hasSolverAccess(views: SolverView[]): boolean {
  return views.some((v) => v.operator || v.owner);
}

/** What `returnToFunder` can pay back now: min(owed, balance). */
export function returnable(row: SolverRow): bigint {
  const owed = row.owed ?? 0n;
  return owed < row.balance ? owed : row.balance;
}

/** The ERC-20 tokens `sweepAll` would move (balance above the floor). */
export function sweepable(view: SolverView): AdminToken[] {
  return view.rows.filter((r) => r.token.address !== zeroAddress && r.balance > SWEEP_KEEP).map((r) => r.token);
}

export interface AdminCall {
  to: Address;
  data: Hex;
}

export function sweepAllCall(solver: Address, tokens: Address[], to: Address, keep: bigint = SWEEP_KEEP): AdminCall {
  return { to: solver, data: encodeFunctionData({ abi: AGGREGATOR_ADMIN_ABI, functionName: "sweepAll", args: [tokens, to, keep] }) };
}

export function withdrawCall(solver: Address, token: Address, amount: bigint, to: Address): AdminCall {
  return { to: solver, data: encodeFunctionData({ abi: INVENTORY_ADMIN_ABI, functionName: "withdraw", args: [token, amount, to] }) };
}

export function returnToFunderCall(solver: Address, token: Address, amount: bigint): AdminCall {
  return { to: solver, data: encodeFunctionData({ abi: INVENTORY_ADMIN_ABI, functionName: "returnToFunder", args: [token, amount] }) };
}
