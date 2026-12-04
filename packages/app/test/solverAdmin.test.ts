import { decodeFunctionData, erc20Abi, getAddress, isAddress, zeroAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";

import {
  adminTokens,
  AGGREGATOR_ADMIN_ABI,
  hasSolverAccess,
  grantCall,
  INVENTORY_ADMIN_ABI,
  isFloat,
  readSolver,
  REDEEM_ADMIN_ABI,
  returnable,
  returnToFunderCall,
  SOLVER_CONTRACTS,
  STANDING_GRANTS,
  sweepable,
  sweepAllCall,
  sweepToFunderCall,
  withdrawCall,
  type AdminReader,
} from "../src/lib/solverAdmin";

const byKind = (k: string) => SOLVER_CONTRACTS[30]!.find((c) => c.kind === k)!;
const AGG = byKind("aggregator");
const INV = byKind("inventory");
const V2 = byKind("redeem");
const MOC_CORE = "0xA27024Ed70035E46dba712609fc2Afa1c97aA36A" as Address;
const STANDING_GRANTS_MOC = () => STANDING_GRANTS[V2.address.toLowerCase()]!.find((g) => g.symbol === "MOC")!;
const OPERATOR = "0xcafe35944e3195d59b4a354Ea23D60a0445c083a" as Address;
const OWNER = "0x00001d4754680958E7f8fe42D60842Ebde4Cb30D" as Address;
const STRANGER = "0x1111111111111111111111111111111111111111" as Address;
const TOKENS = adminTokens(30, "RBTC");
const tok = (s: string) => TOKENS.find((t) => t.symbol === s)!.address;
const E18 = 10n ** 18n;

/** The chain as of 2026-12-03: v3 holds its retained spread; the redeem solver some RIF it owes the funder. */
function reader(): AdminReader {
  const bal: Record<string, Record<string, bigint>> = {
    [AGG.address.toLowerCase()]: { [tok("USD₮0").toLowerCase()]: 11_317_206n, [tok("RIF").toLowerCase()]: 46_601_794_913_211_131_703n, [tok("USDT").toLowerCase()]: 1n },
    [INV.address.toLowerCase()]: { [tok("RIF").toLowerCase()]: 3_000n * E18, native: 2n * 10n ** 14n },
    // v2 on 2026-12-04: the MOC fee float landed, its approval to MoC's core not yet.
    [V2.address.toLowerCase()]: { [tok("MOC").toLowerCase()]: 307_932_194_023_442_400_000n, [tok("USDRIF").toLowerCase()]: 5n * E18 },
  };
  const max = 2n ** 256n - 1n;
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
        case "allowance":
          // v2's constructor grants: RIF and USDRIF to the core; MOC none.
          return a[0]!.toLowerCase() === V2.address.toLowerCase() && a[1]!.toLowerCase() === MOC_CORE.toLowerCase() && address.toLowerCase() !== tok("MOC").toLowerCase() ? max : 0n;
        case "owedToFunder":
          return a[1]!.toLowerCase() === tok("RIF").toLowerCase() ? 1_200n * E18 : 0n;
      }
      throw new Error(`unexpected ${functionName}`);
    },
  };
}

describe("the operator page (#solver): roles come from the contracts", () => {
  it("the operator EOA may sweep v3 and return the redeem solver's loan, but not withdraw", async () => {
    const [agg, inv] = await Promise.all([readSolver(reader(), AGG, TOKENS, OPERATOR), readSolver(reader(), INV, TOKENS, OPERATOR)]);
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
    expect(await readSolver(reader(), INV, TOKENS, OWNER)).toMatchObject({ owner: true, operator: true });
    const views = await Promise.all([readSolver(reader(), AGG, TOKENS, STRANGER), readSolver(reader(), INV, TOKENS, STRANGER)]);
    expect(hasSolverAccess(views)).toBe(false);
  });

  it("redeem solver v2: the MOC float shows, its missing approval to MoC's core shows as none, and only the owner may set it", async () => {
    const asOp = await readSolver(reader(), V2, TOKENS, OPERATOR);
    expect(asOp).toMatchObject({ operator: true, owner: false, funder: OPERATOR, ownerAddress: OWNER });
    expect(asOp.grants.map((g) => [g.grant.symbol, g.allowance > 0n])).toEqual([
      ["MOC", false],
      ["RIF", true],
      ["USDRIF", true],
    ]);
    expect(asOp.grants.every((g) => g.grant.spender === MOC_CORE)).toBe(true);
    expect(isFloat(asOp, tok("MOC"))).toBe(true); // never offered for a sweep
    expect(isFloat(asOp, tok("USDRIF"))).toBe(false);
    expect(await readSolver(reader(), V2, TOKENS, OWNER)).toMatchObject({ owner: true, operator: true });
    // Contracts without grants carry none.
    expect((await readSolver(reader(), AGG, TOKENS, OPERATOR)).grants).toEqual([]);
  });

  it("encodes the owner's grant as execute(MOC, approve(core, amount)) and the operator's sweepToFunder", () => {
    const moc = STANDING_GRANTS_MOC();
    const c = grantCall(V2.address, moc, 2n ** 256n - 1n);
    expect(c.to).toBe(V2.address);
    const outer = decodeFunctionData({ abi: REDEEM_ADMIN_ABI, data: c.data });
    expect(outer.functionName).toBe("execute");
    const [target, inner] = outer.args as [Address, `0x${string}`];
    expect(getAddress(target)).toBe(getAddress(tok("MOC")));
    expect(decodeFunctionData({ abi: erc20Abi, data: inner })).toMatchObject({ functionName: "approve", args: [getAddress(MOC_CORE), 2n ** 256n - 1n] });
    expect(decodeFunctionData({ abi: REDEEM_ADMIN_ABI, data: sweepToFunderCall(V2.address, [tok("USDRIF")]).data })).toMatchObject({ functionName: "sweepToFunder", args: [[getAddress(tok("USDRIF"))]] });
  });

  it("returnable = min(owed, balance)", () => {
    const token = TOKENS[1]!;
    expect(returnable({ token, balance: 5n, owed: 9n })).toBe(5n);
    expect(returnable({ token, balance: 9n })).toBe(0n);
  });

  it("encodes sweepAll (keep 1), withdraw and returnToFunder", () => {
    const s = sweepAllCall(AGG.address, [tok("RIF")], OPERATOR);
    expect(s.to).toBe(AGG.address);
    expect(decodeFunctionData({ abi: AGGREGATOR_ADMIN_ABI, data: s.data })).toMatchObject({ functionName: "sweepAll", args: [[getAddress(tok("RIF"))], getAddress(OPERATOR), 1n] });
    expect(decodeFunctionData({ abi: INVENTORY_ADMIN_ABI, data: withdrawCall(INV.address, zeroAddress, 7n, OWNER).data })).toMatchObject({ functionName: "withdraw", args: [zeroAddress, 7n, getAddress(OWNER)] });
    expect(decodeFunctionData({ abi: INVENTORY_ADMIN_ABI, data: returnToFunderCall(INV.address, tok("RIF"), 3n).data })).toMatchObject({ functionName: "returnToFunder", args: [getAddress(tok("RIF")), 3n] });
  });

  it("every token address is valid for viem (a bad checksum killed the page, 2026-12-03), and an unreadable token reads as 0", async () => {
    for (const t of TOKENS) expect(isAddress(t.address), t.symbol).toBe(true);
    const r = reader();
    const broken: AdminReader = { ...r, readContract: async (a) => (a.functionName === "balanceOf" && a.address.toLowerCase() === tok("RIF").toLowerCase() ? Promise.reject(new Error("boom")) : r.readContract(a)) };
    const v = await readSolver(broken, AGG, TOKENS, OPERATOR);
    expect(v.operator).toBe(true);
    expect(v.rows.find((x) => x.token.symbol === "RIF")!.balance).toBe(0n);
  });
});
