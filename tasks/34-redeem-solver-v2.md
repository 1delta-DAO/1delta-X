# 34. Redeem solver v2: one treasury, permit in the fill, redemption decoupled from the maker's token

- **Status:** live since 2026-12-03 at `0x4F3A17eaE5C9D0f5a8cdeB45365eDd00556DbA9A` (Sourcify exact match; config read back on chain); the filler drives it and v1 is retired. Open: the rest of launch gate D, see [§9](#9-launch-gate-d-record-read-from-chain-2026-12-31). Contract `src/inventory/RootstockRedeemSolver.sol` (17,307 B), deploy script `script/DeployRootstockRedeemSolver.s.sol` (mainnet dry run: configuration verified, 0.000159 RBTC), fork tests (16 unit + 3 on the live core), filler `REDEEM_SOLVER_VERSION=2`. Policy as decided: every redeemable pair redeems (or mints) in its own fill (the regular path); batching is in the contract, unused for now.
- **Package:** `packages/solvers` (new `src/inventory/RootstockRedeemSolver.sol`), `packages/beta-filler` (`redeem.ts`), `packages/filler-worker`
- **Severity:** high (M1 economics and UX)
- **Source:** the first redemption-backed fill, `0xe5f1fe37…4146` (2026-12-03), and the
  [fill-path launch gate](../docs/fill-path-launch-gate.md) retrospective
- **Opened:** 2026-12-03

## 1. Problem

`RootstockInventorySolver` (v1, `0x8Ebf…2743`) works, but each fill costs ≈ $1.31 and
needs balances in two places:

| Cost of a gasless $70 RIF buy | ≈ USD | Cause in v1 |
| --- | --- | --- |
| permit relay, its own tx | 0.06 + **one block of Dutch decay for the maker** (~0.2–0.4 %) | the fill entry points take no permit |
| USD₮0 → USDRIF swap inside the fill (~100–130k gas, 0.05 % pool fee) | ~0.20 | the redemption must redeem the maker's own token |
| MoC exec fee | 0.48 | MoC's, per operation (fixed) |
| rest of the fill (Settlement, the funder draw, MoC `redeemTP`) | ~0.57 | |
| loan return, its own tx | 0.06 | the RIF comes back to the contract, the EOA lent it |

v1 also cannot borrow USD₮0 or RBTC from the EOA, so the USD₮0-paying paths need a float
parked in the contract, and the exec fee needs an RBTC float there. Only the owner key can
withdraw either of them.

## 2. Design (v2)

**The operator EOA is the only treasury.** The contract holds nothing between fills except
proceeds of a queued MoC op, which go back to the EOA on the next call.

One fill entry, any of the three tokens on either side:

```
fill(order, sig, fillAmountIn, maxSpent, permit?, redeemQTP, qACmin)  payable
  1. run the maker's ERC-2612 permit if given (owner == maker, spender == Settlement)
  2. borrow the payout token (USD₮0 / USDRIF / RIF) from the funder: exactly what the fill pays
  3. settle (Settlement pulls through Permit3 as today; delta-verify through the callback)
  4. price checks against MoC (unchanged rules, see §3)
  5. redeemQTP > 0: borrow that much USDRIF from the funder and redeemTP it
     (msg.value = MoC's exec fee, sent by the EOA in this tx; no RBTC float)
  6. push the maker's proceeds, and any MoC proceeds the contract holds, back to the funder
```

- **The redemption no longer has to redeem the maker's token** (step 5). A maker paying
  USD₮0 for RIF: the EOA's USDRIF is redeemed and the maker's USD₮0 goes to inventory. No
  swap in the fill.
- **Batching is the same call with a larger `redeemQTP`, or none.** Small fills redeem
  nothing, and one fill redeems for many once RIF inventory runs low. The filler decides
  (§4). The EOA's own `redeemTP` (today's automatic refill) stays the fallback.
- **Several orders in one call** (`fillBatch`): one MoC op and one transaction base for
  every order queued at the same time. Only if it fits EIP-170 (§3).
- **Dropped from v1:** the mint paths (MoC's mint price ran ~1.3 % under the pools), the
  WRBTC payouts (spot serves them), `sell` and the aggregator allowlist (nothing in the
  contract to sell). That removes most of v1's surface and its size problem.

## 3. Invariants the contract enforces (carried over from the v1 reviews)

- RIF out is worth what came in at MoC's price (`BelowMocValue`, review 2026-12-01 F-2).
- RIF in is worth what was paid at MoC's price (`_checkRifIn`).
- Stable ⇄ stable at the owner's `fillMinRate`.
- `maxSpent` bounds the operator's quote (audit 2026-09-30 PERIPH-1.v2).
- Per-fill and hourly outflow caps per token.
- The MoC queue head may not move during the measurement (audit RIF-2).
- `qACmin` ≥ the RIF the redemption is meant to replace.
- Funds leave only to the maker through Settlement, to MoC, or to the **funder**. The
  owner can withdraw. **The operator can send only to the funder**, which is the
  operator's own wallet: the 2026-12-01 F-1 bound ("only what it lent") protected a balance
  the contract no longer keeps.
- Size: v1 is 20,668 B at runs 10,000. v2 drops the mint, swap, sell and aggregator code,
  so it should land well under EIP-170 with `fillBatch` included. Measure before
  committing to `fillBatch`.

## 4. Filler (`redeem.ts`)

- Quote and fill every pair of {USD₮0, USDRIF, RIF} from the EOA's balances, gasless makers
  in one transaction (no relay, no extra block).
- **Redemption policy** (`REDEEM_POLICY`): `perFill` redeems on every fill (the M1 KPI as
  written), or `batch` redeems only when the RIF inventory (EOA plus queued ops) falls below
  a threshold, then enough to get back to target.
- The quote charges the exec fee only on fills that redeem. A batch fill carries it, with
  the subsidy covering it as today.

## 5. Decisions (2026-12-03, the user)

- **Redemption policy: per pair.** `perFill` for RIF buys (the M1 path), `batch` for the rest.
- **Keep the mint and WRBTC paths** (kinds 1 and 2, and the `mintTP` op).
- **`fillBatch` is a must**: v2's one entry takes any number of orders (`fill(FillLeg[], …)`).

Measured on the fork, same $100 USD₮0 → RIF buy, solver call only
(`test_gas_v1_vs_v2_rifBuy`):

| | gas |
| --- | --- |
| v1 `executeFillSwapAndRedeem` (borrow RIF, swap USD₮0 → USDRIF, redeem) | 579,448 (live: 582,749) |
| v2 `fill` + redeem of the funder's USDRIF (no swap) | 448,220 (−23 %) |
| v2 `fill`, no op (batch policy) | 161,404 (−72 %) |

The original questions, kept for the record:

1. **The M1 KPI.** The thread says each fill combines the payout and a redemption in ONE
   transaction. `batch` breaks that for every fill that doesn't redeem. `perFill` with a
   redemption of the EOA's USDRIF keeps it, but the redeemed USDRIF is ours, not the
   maker's. Which reading does the grant accept? If unsure, ship `perFill` as the default
   and switch to `batch` after confirming in the thread.
2. **Drop the mint and WRBTC paths?** Recommended (§2).
3. **`fillBatch`:** include it only if it fits, or defer it?
4. **v1:** once v2 is live, set v1's funder to zero and sweep it. v1 holds nothing of
   value except the 0.0002 RBTC.

## 6. Launch gate (answered in advance, per docs/fill-path-launch-gate.md)

| Item | Answer |
| --- | --- |
| A1 funding modes | approval and ERC-2612 permit, both in one tx. Permit3 strict mode: as v1 (Settlement pulls through Permit3). RBTC wrap: the app's, unchanged. |
| A2 shapes | pull and delta-verify naming the solver; native-out not served (spot / route). |
| A3 competition | spot and the rail pay from the same EOA. `REDEEM_OVER_INVENTORY` keeps redeem first when it beats the DEX. |
| A4 economics | `perFill`: ≈ $0.85 fixed per fill (exec fee + ~350k gas, estimated); `batch`: ≈ $0.35 per non-redeeming fill. Re-measure on the fork before deploy. |
| B1 balances | all in the EOA: USD₮0, USDRIF, RIF, and RBTC (gas + exec fee). |
| B2 fees | gas and the exec fee: the EOA's RBTC (`msg.value`). |
| B3 approvals | EOA → v2 for USD₮0, USDRIF, RIF (max). Sent **before** the filler switches to v2; the filler refuses to start v2 fills while any is missing. |
| B4 withdraw | owner: anything. Operator: send to the funder only. The app's `#solver` page lists v2. |
| B5 alerts | EOA RBTC below 10 × (one fill + one exec fee); RIF inventory below the batch threshold; approvals missing. Set `ALERT_MIN_RBTC` to match the actual top-up level. |
| C1 live rules | spot `keep` (gone), RIF band (counts queued MoC ops), `RAIL_AUTO_REFILL` (fallback only when `batch` is off). |
| D | after deploy: a quote probe (approval and permit, $20 and $200, RIF buy and USDRIF sell); one gasless fill in the app; check that the logs show the redemption and that the contract's balances return to 0. |

## Acceptance

- Fork tests on live Rootstock state: every pair in both directions, permit and approval
  funding, `redeemQTP` 0 and > 0, `fillBatch` (if built), every v1 invariant in §3, and
  the contract empty after each call.
- The audit suite ported from v1 (`RootstockInventorySolverAudit.t.sol`) passes against v2.
- Launch gate D recorded here, with transactions.

## 7. Live-core fork results (block 9,465,400, the app's gasless market RIF buy)

| | gas (solver call) |
| --- | --- |
| v1 live fill `0xe5f1…4146` | 582,749, plus the permit relay tx 45,722 |
| v2, first fill on a fresh contract (cold outflow windows) | 578,914, permit included |
| v2, steady state | **378,166**, permit included (−35 % vs v1, one tx instead of two) |

## 8. Rollout (in order)

1. ✅ 2026-12-03 (block 9,465,595). Deploy: `FOUNDRY_PROFILE=solvers-deploy forge script packages/solvers/script/DeployRootstockRedeemSolver.s.sol --rpc-url https://public-node.rsk.co --account deployer --sender 0x00001d4754680958E7f8fe42D60842Ebde4Cb30D --legacy --with-gas-price 24406880 --broadcast`, then Sourcify-verify.
2. ✅ 2026-12-03. Approve v2 from the EOA for RIF, USDRIF and USD₮0: `scripts/admin.sh approve-solver-rif` three times (with v2 configured).
3. ✅ 2026-12-03 (worker 0647b242, live at 21:35 UTC). Filler: `REDEEM_SOLVER` = the v2 address, `REDEEM_SOLVER_VERSION = "2"` (replaces the default-valued `USDRIF_RESERVE = "0"` line, 128-binding cap). The app's `#solver` page and dashboard name v2.
4. ✅ 2026-12-03 (`0x3e7a…1079`, `0x6193…153c`, `0xf926…1a21`, `0x6778…da80`). Retire v1 (`packages/solvers/script/retire-v1.sh --send`, after the worker runs v2): withdraw its tokens and RBTC, `setFunder(0)`, `setOperator(EOA, false)`. Originally: revoke the EOA's RIF and USDRIF approvals to `0x8Ebf…2743`, `setFunder(0)`, the owner withdraws its 0.0002 RBTC.
5. Launch gate D: partly recorded, see §9.

## 9. Launch gate D record (read from chain 2026-12-31)

| Gate item | State |
| --- | --- |
| D1 quote probe | Partial. 2026-12-03: $50 gasless RIF buy → `strategy: redeem`, 1,533.86 RIF, gasUnits 592,800. **Open:** the probe at $20 and $200, approval and permit funding, RIF buy and USDRIF sell. |
| D2 real fill | Fills on mainnet: 25 `fill` calls succeeded and 1 reverted up to 2026-12-24, 6 of them with the maker's permit in the fill. First permit-funded fill: `0x04cfecd2c8063480d681f571ffe546b8dd7a8017a6be97d06f1c52ad553e08b4` (2026-12-03, block 9,465,968, 499,571 gas), with `RedemptionInitiated` in its logs. The chain does not show whether a ticket came from the app. |
| D3 fallbacks | **Open:** no record that a ticket still fills elsewhere when redeem steps aside. |
| D4 balances | The contract holds no RIF, USDRIF or USD₮0, only its MOC fee float (245.94 MOC). |

No call has carried more than one order yet, so `fillBatch` is unproven on mainnet.
