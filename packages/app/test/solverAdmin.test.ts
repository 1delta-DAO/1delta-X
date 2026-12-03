import { decodeFunctionData, getAddress, isAddress, zeroAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";

import {
  adminTokens,
  AGGREGATOR_ADMIN_ABI,
  hasSolverAccess,
  INVENTORY_ADMIN_ABI,
  readSolver,
  returnable,
  returnToFunderCall,
  SOLVER_CONTRACTS,
  sweepable,
  sweepAllCall,
  withdrawCall,
  type AdminReader,
} from "../src/lib/solverAdmin";

const [AGG, INV] = SOLVER_CONTRACTS[30]!;
const OPERATOR = "0xcafe35944e3195d59b4a354Ea23D60a0445c083a" as Address;
const OWNER = "0x00001d4754680958E7f8fe42D60842Ebde4Cb30D" as Address;
const STRANGER = "0x1111111111111111111111111111111111111111" as Address;
const TOKENS = adminTokens(30, "RBTC");
const tok = (s: string) => TOKENS.find((t) => t.symbol === s)!.address;
const E18 = 10n ** 18n;

/** The chain as of 2026-12-03: v3 holds its retained spread; the redeem solver some RIF it owes the funder. */
function reader(): AdminReader {
  const bal: Record<string, Record<string, bigint>> = {
    [AGG!.address.toLowerCase()]: { [tok("USD₮0").toLowerCase()]: 11_317_206n, [tok("RIF").toLowerCase()]: 46_601_794_913_211_131_703n, [tok("USDT").toLowerCase()]: 1n },
    [INV!.address.toLowerCase()]: { [tok("RIF").toLowerCase()]: 3_000n * E18, native: 2n * 10n ** 14n },
  };
  return {
    getBalance: async ({ address }) => bal[address.toLowerCase()]?.native ?? 0n,
    readContract: async ({ address, functionName, args }) => {
      const a = (args ?? []) as Address[];
      switch (functionName) {
        case "balanceOf":
          return bal[a[0]!.toLowerCase()]?.[address.toLowerCase()] ?? 0n;
        case "isOperator":
          return a[0]!.toLowerCase() === OPERATOR.toLowerCase();
        case "owner":
          return OWNER;
        case "operators":
          return a[0]!.toLowerCase() === OPERATOR.toLowerCase();
        case "funder":
          return OPERATOR;
        case "owedToFunder":
          return a[1]!.toLowerCase() === tok("RIF").toLowerCase() ? 1_200n * E18 : 0n;
      }
      throw new Error(`unexpected ${functionName}`);
    },
  };
}

describe("the operator page (#solver): roles come from the contracts", () => {
  it("the operator EOA may sweep v3 and return the redeem solver's loan, but not withdraw", async () => {
    const [agg, inv] = await Promise.all([readSolver(reader(), AGG!, TOKENS, OPERATOR), readSolver(reader(), INV!, TOKENS, OPERATOR)]);
    expect(agg).toMatchObject({ operator: true, owner: false });
    expect(inv).toMatchObject({ operator: true, owner: false, funder: OPERATOR, ownerAddress: OWNER });
    expect(hasSolverAccess([agg, inv])).toBe(true);
    // 1 wei of USDT is the floor: not swept.
    expect(sweepable(agg).map((t) => t.symbol)).toEqual(["USD₮0", "RIF"]);
    const rif = inv.rows.find((r) => r.token.symbol === "RIF")!;
    expect(returnable(rif)).toBe(1_200n * E18); // owed 1,200 of the 3,000 held
    expect(inv.rows[0]).toMatchObject({ token: { symbol: "RBTC", address: zeroAddress }, balance: 2n * 10n ** 14n });
  });

  it("the deployer is the redeem solver's owner (and passes its onlyOperator); a stranger sees no page", async () => {
    expect(await readSolver(reader(), INV!, TOKENS, OWNER)).toMatchObject({ owner: true, operator: true });
    const views = await Promise.all([readSolver(reader(), AGG!, TOKENS, STRANGER), readSolver(reader(), INV!, TOKENS, STRANGER)]);
    expect(hasSolverAccess(views)).toBe(false);
  });

  it("returnable = min(owed, balance)", () => {
    const token = TOKENS[1]!;
    expect(returnable({ token, balance: 5n, owed: 9n })).toBe(5n);
    expect(returnable({ token, balance: 9n })).toBe(0n);
  });

  it("encodes sweepAll (keep 1), withdraw and returnToFunder", () => {
    const s = sweepAllCall(AGG!.address, [tok("RIF")], OPERATOR);
    expect(s.to).toBe(AGG!.address);
    expect(decodeFunctionData({ abi: AGGREGATOR_ADMIN_ABI, data: s.data })).toMatchObject({ functionName: "sweepAll", args: [[getAddress(tok("RIF"))], getAddress(OPERATOR), 1n] });
    expect(decodeFunctionData({ abi: INVENTORY_ADMIN_ABI, data: withdrawCall(INV!.address, zeroAddress, 7n, OWNER).data })).toMatchObject({ functionName: "withdraw", args: [zeroAddress, 7n, getAddress(OWNER)] });
    expect(decodeFunctionData({ abi: INVENTORY_ADMIN_ABI, data: returnToFunderCall(INV!.address, tok("RIF"), 3n).data })).toMatchObject({ functionName: "returnToFunder", args: [getAddress(tok("RIF")), 3n] });
  });

  it("every token address is valid for viem (a bad checksum killed the page, 2026-12-03), and an unreadable token reads as 0", async () => {
    for (const t of TOKENS) expect(isAddress(t.address), t.symbol).toBe(true);
    const r = reader();
    const broken: AdminReader = { ...r, readContract: async (a) => (a.functionName === "balanceOf" && a.address.toLowerCase() === tok("RIF").toLowerCase() ? Promise.reject(new Error("boom")) : r.readContract(a)) };
    const v = await readSolver(broken, AGG!, TOKENS, OPERATOR);
    expect(v.operator).toBe(true);
    expect(v.rows.find((x) => x.token.symbol === "RIF")!.balance).toBe(0n);
  });
});
