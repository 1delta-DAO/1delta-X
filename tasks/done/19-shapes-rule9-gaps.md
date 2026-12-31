# 19. Shapes checker: rule 9 can be satisfied by accident

- **Status:** done (2026-12-31)
- **Layer:** contract (tooling)
- **Package:** `tools/check-module-shapes.py`, `tools/test-module-shapes.py`
- **Severity:** low — a regression guard with holes, no live bug
- **Source:** 2026-10-06 pre-merge audit of the working set (four review agents: contracts, modules+tooling, filler, book/app/sdk)
- **Opened:** 2026-10-06

## Problem

Mutation probes against the Venus module showed three ways rule 9 (per-branch
`requireDelivered`) passes a branch it should flag:
1. `TAKE_BRANCH_BOUND` accepts any `if (x < amount) revert` — a pre-call liquidity
   check counts as the delivery bound.
2. `OP_LADDER_HEAD` only matches `op ==` / `_op ==`; an `Op(op) == Op.Borrow` ladder is
   not split, so a bounded sibling covers it again (the original M2 shape). Code after
   an early-return ladder is also counted in every branch.
3. `forwards_measured_delta` misses `transfer(receiver, received > amount ? amount : received)`.

## Change

Anchor the hand-written bound to the measured-delta name (`received`, `delta`, …);
accept `Op(op) ==` and enum-cast ladders; widen forward detection to both ternary
orders and `IERC20(t).transfer`. Add a fixture per hole.

## Acceptance

- Three new failing fixtures in `test-module-shapes.py`, each caught.
- `make modules-check` still passes on the tree.

## Resolution (2026-12-31)

`tools/check-module-shapes.py` and `tools/test-module-shapes.py`. No module source
changed; no unbounded branch was found in the tree.

- **Bound (hole 1).** A hand-rolled `if (x < amount) revert` counts only when `x` is a
  local assigned from `<self-balance read> - …`, optionally plus another account's delta
  (`RiverProceeds.settle`). It is keyed on that assignment, not on a list of names, so
  `received = getCash()` does not pass either. `amount > x` and a braced revert are
  accepted. A delta computed in two steps (`bal = …; got = bal - floor`) or in a helper is
  not recognised: the branch is flagged, and `requireDelivered` clears it.
- **Ladders (hole 2).** `_for_op` replaces `op_ladder`: it keeps what one op executes,
  statement by statement, and drops everything after a `return` / `revert`. Recognised:
  `op ==`, `Op(op) == Op.X`, `x == uint8(Op.X)`, reversed, `!=`, unbraced rungs, and
  ladders in helpers. Labels are now one per op (`BatchOpen`, `BatchClose` instead of
  `BatchOpen|BatchClose`), plus `else` for the op no test names.
- **Forwards (hole 3).** Both ternary orders, `IERC20(t).transfer`, and any transfer to
  `receiver` of a measured delta (the native paths). `amount < x ? amount : x` counts only
  for a measured `x`, because a repay is clamped to the debt the same way.
- **Fixtures.** 12 added, 7 of them offenders: the previous checker passes all 7, the new
  one flags them. The task's probes repeated on `VenusTakerModule` (Borrow bound removed)
  give the same result.
- **Still not covered**, stated in the script: a dispatch through a ternary or a bool local
  (`bool open = op == …; if (open)`), and a Full/Exact fork inside one op branch.
- `make modules-check` passes on the tree (37 fixtures).
