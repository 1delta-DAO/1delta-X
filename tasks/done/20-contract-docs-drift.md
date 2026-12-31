# 20. Contract docs drift (solver header, Exactly repay behaviour)

- **Status:** done (2026-12-31)
- **Layer:** contract (docs)
- **Package:** `packages/solvers`, `packages/modules/lending/exactly`
- **Severity:** info
- **Source:** 2026-10-06 pre-merge audit of the working set (four review agents: contracts, modules+tooling, filler, book/app/sdk)
- **Opened:** 2026-10-06

## Problem

- The solver header ([AggregatorFillSolver.sol:4-10](../../packages/solvers/src/aggregator/AggregatorFillSolver.sol#L4))
  says every fill uses `PostInputsTypedDirect` + `onSettlementFill`. Untyped
  `PostInputsDirect` + `onFill` is the default; the typed pair is used only when the
  plan needs it (same-token output leg or `amountOutOffset` set).
- `ExactlyRepayModule`: a fixed repay against an already-closed position now SKIPS
  (was a division-by-zero revert). A "close my position" order whose other items
  withdraw collateral now fills when someone else already repaid. Value-preserving and
  matches the pre-fund twin, but undocumented.

## Change

Fix the header; add the skip semantics to the Exactly README and module NatSpec.

## Acceptance

- `make docs-check` passes.

## Resolution (2026-12-31)

- `AggregatorFillSolver.sol`: the header's flow section now names `PostInputsDirect` +
  `onFill` as the default and `PostInputsTypedDirect` + `onSettlementFill` as the mode for
  a plan that needs a priced amount: a same-token output leg, `amountOutOffset` set, or
  NATIVE delivery (added by task 30, after this task was opened). Five other comments that
  named only the typed callback or mode are corrected. Step 4 no longer describes a
  Permit3 pull: both modes carry the DIRECT bit.
- `ExactlyRepayModule` NatSpec and the Exactly README: task 12 had documented the skip
  itself; added is what it means for the order (a `[repay, withdraw]` close still fills
  and withdraws the collateral when the debt was already repaid; the repay funds stay
  with the maker; only the signed `maturity` is checked).
- `ACCEPTED-PATTERNS-REVIEW.md`: `ExactlyModules.sol` line references moved with the text.
- `make docs-check` was failing before this task on two citations of
  `test_settleItem_reverts`, which task 31 replaced when `matchSettle` began to admit
  SETTLE items. `docs/deferred-match-settle.md` and `docs/item-aware-netted-settle.md`
  now cite `test_settleItem_admittedAtOpen`.
- Comments only: creation bytecode without metadata is identical before and after for
  both contracts (profiles `solvers` and `modules-exactly`). No redeploy needed.
- `make docs-check` and `make modules-check` pass.
