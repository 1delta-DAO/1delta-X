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
 *   • RootstockRedeemSolver (redeem solver v2, task 34): the owner may `withdraw` too; an
 *     operator may `sweepToFunder(tokens)`, which always goes to the funder. Its standing
 *     grants (STANDING_GRANTS) are shown with their allowance, and the owner sets one
 *     through `execute(token, approve(spender, amount))` — e.g. MOC to MoC's core, which
 *     lets MoC take its mint/redeem fee in MOC at a third off.
 *
 * Roles are read on chain every time: the page grants nothing, the contracts decide.
 */
import { encodeFunctionData, erc20Abi, zeroAddress, type Address, type Hex } from "viem";

import { TOKENS } from "../config/markets";

export type SolverKind = "aggregator" | "inventory" | "redeem";

export interface SolverContract {
  kind: SolverKind;
  name: string;
  address: Address;
}

/** Our solver contracts per chain (docs/deployment-rootstock-beta.md). v1 `0x33cc…` and v2 `0x48db…` hold only 1-wei floors (2026-12-03): left out. */
export const SOLVER_CONTRACTS: Record<number, SolverContract[]> = {
  30: [
    { kind: "aggregator", name: "AggregatorFillSolver v3 (route fills)", address: "0x5987A4AFE1b680DAC657506B69C56b06FFe86cD1" },
    { kind: "redeem", name: "RootstockRedeemSolver (redeem solver v2)", address: "0x4F3A17eaE5C9D0f5a8cdeB45365eDd00556DbA9A" },
    { kind: "inventory", name: "RootstockInventorySolver (redeem solver v1, retired)", address: "0x8EbfD8ee6736B5797D77b1B5B22EBe7B668e2743" },
  ],
};

/** An allowance a solver contract should hold: `token` approved to `spender`. */
export interface StandingGrant {
  token: Address;
  symbol: string;
  spender: Address;
  /** What the grant is for, as the page shows it. */
  purpose: string;
  /** The token is a float the contract KEEPS (the MOC fee float): the page never offers to sweep it out. */
  float?: boolean;
}

/** MoC's RIF core on Rootstock: the spender of the redeem solver's MoC grants. */
const MOC_CORE: Address = "0xA27024Ed70035E46dba712609fc2Afa1c97aA36A";

/**
 * The grants each contract's MoC ops need, by contract address (lowercase). RIF and USDRIF
 * to the core are set by v2's constructor (`mintTP` / `redeemTP` pull them); MOC is not:
 * MoC charges its fee in MOC only when the op's sender holds MOC AND has approved the core,
 * else in RIF (feeTokenPct 2/3, RootstockRedeemFeeCost.fork.t.sol).
 */
export const STANDING_GRANTS: Record<string, StandingGrant[]> = {
  "0x4f3a17eae5c9d0f5a8cdeb45365edd00556dba9a": [
    { token: "0x9AC7fE28967B30E3A4e6e03286d715b42B453D10", symbol: "MOC", spender: MOC_CORE, purpose: "MoC fee paid in MOC (a third off)", float: true },
    { token: "0x2AcC95758f8b5F583470ba265EB685a8F45fC9D5", symbol: "RIF", spender: MOC_CORE, purpose: "mintTP pulls RIF" },
    { token: "0x3A15461d8aE0F0Fb5Fa2629e9DA7D66A794a6e37", symbol: "USDRIF", spender: MOC_CORE, purpose: "redeemTP pulls USDRIF" },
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

export const REDEEM_ADMIN_ABI = [
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "operators", stateMutability: "view", inputs: [{ name: "who", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "funder", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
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
  { type: "function", name: "sweepToFunder", stateMutability: "nonpayable", inputs: [{ name: "tokens", type: "address[]" }], outputs: [] },
  {
    type: "function",
    name: "execute",
    stateMutability: "payable",
    inputs: [
      { name: "target", type: "address" },
      { name: "data", type: "bytes" },
    ],
    outputs: [{ type: "bytes" }],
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

export interface GrantRow {
  grant: StandingGrant;
  allowance: bigint;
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
  /** The contract's {@link STANDING_GRANTS} with their live allowance. */
  grants: GrantRow[];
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
  // An unreadable allowance shows as 0 too: the page then offers to set it.
  const grants = Promise.all(
    (STANDING_GRANTS[contract.address.toLowerCase()] ?? []).map(async (grant) => ({
      grant,
      allowance: await (reader.readContract({ address: grant.token, abi: erc20Abi, functionName: "allowance", args: [contract.address, grant.spender] }) as Promise<bigint>).catch(() => 0n),
    })),
  );
  if (contract.kind === "aggregator") {
    const [operator, balances, g] = await Promise.all([
      reader.readContract({ address: contract.address, abi: AGGREGATOR_ADMIN_ABI, functionName: "isOperator", args: [who] }) as Promise<boolean>,
      Promise.all(tokens.map(balanceOf)),
      grants,
    ]);
    return { contract, operator, owner: false, rows: tokens.map((token, i) => ({ token, balance: balances[i]! })), grants: g };
  }
  if (contract.kind === "redeem") {
    const read = (functionName: string, args?: readonly unknown[]) => reader.readContract({ address: contract.address, abi: REDEEM_ADMIN_ABI, functionName, ...(args ? { args } : {}) });
    const [ownerAddress, isOp, funder, balances, g] = await Promise.all([
      read("owner") as Promise<Address>,
      read("operators", [who]) as Promise<boolean>,
      read("funder") as Promise<Address>,
      Promise.all(tokens.map(balanceOf)),
      grants,
    ]);
    const owner = same(ownerAddress, who);
    return { contract, operator: isOp || owner, owner, ownerAddress, funder, rows: tokens.map((token, i) => ({ token, balance: balances[i]! })), grants: g };
  }
  const read = (functionName: string, args?: readonly unknown[]) => reader.readContract({ address: contract.address, abi: INVENTORY_ADMIN_ABI, functionName, ...(args ? { args } : {}) });
  const [ownerAddress, isOp, funder, balances, g] = await Promise.all([
    read("owner") as Promise<Address>,
    read("operators", [who]) as Promise<boolean>,
    read("funder") as Promise<Address>,
    Promise.all(tokens.map(balanceOf)),
    grants,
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
    grants: g,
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

export function sweepToFunderCall(solver: Address, tokens: Address[]): AdminCall {
  return { to: solver, data: encodeFunctionData({ abi: REDEEM_ADMIN_ABI, functionName: "sweepToFunder", args: [tokens] }) };
}

/** The owner's `execute(token, approve(spender, amount))`: the contract approves, the owner's wallet signs. */
export function grantCall(solver: Address, grant: StandingGrant, amount: bigint): AdminCall {
  const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [grant.spender, amount] });
  return { to: solver, data: encodeFunctionData({ abi: REDEEM_ADMIN_ABI, functionName: "execute", args: [grant.token, approve] }) };
}

/** Whether a row's token is a float the contract keeps (never offered for a sweep). */
export function isFloat(view: SolverView, token: Address): boolean {
  return view.grants.some((g) => g.grant.float && same(g.grant.token, token));
}
