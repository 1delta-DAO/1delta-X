# 17. Solver: `executeItemFill` silently ignores `minBumpBps` and `amountOutOffset`

- **Status:** done, live since 2026-10-15 in solver v3 (`0x5987A4AFE1b680DAC657506B69C56b06FFe86cD1`; the fix is in its verified source). `executeItemFill` reverts `ItemFillUnsupported` on `minBumpBps != 0` or a set `amountOutOffset`; the SDK encoder refuses both too.
- **Layer:** contract
- **Package:** `packages/solvers` (`AggregatorFillSolver.sol`)
- **Severity:** low — an operator's floor silently does nothing; needs a solver redeploy
- **Source:** 2026-10-06 pre-merge audit of the working set (four review agents: contracts, modules+tooling, filler, book/app/sdk)
- **Opened:** 2026-10-06

## Problem

`executeItemFill` ([AggregatorFillSolver.sol](../../packages/solvers/src/aggregator/AggregatorFillSolver.sol))
builds a one-order `matchSettle` plan. `matchSettle` has no `minBump`, and the netted
path never patches `amountOut`, so both new `RoutePlan` fields are dropped (documented
in the NatSpec near L285). An operator who sets a floor and sends an item-bearing order
down this path gets no protection against a maker-ward tick move.

## Change

Revert (a named error) when `plan.minBumpBps != 0` or
`plan.amountOutOffset != NO_PATCH` on `executeItemFill`.

## Acceptance

- Two tests: each non-default field reverts `executeItemFill`; defaults still fill.
- SDK `encodeAggregatorExecuteItemFill` (if any) and beta-filler never set them on
  that path (they do not today).
