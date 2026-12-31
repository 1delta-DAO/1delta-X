# 18. Lens: the `ITakeFloor` check rejects valid multi-leg and multi-item orders

- **Status:** done (2026-12-31): live with the next lens deploy
- **Layer:** contract
- **Package:** `packages/periphery` (`SettlementLensChecks.sol`), `packages/modules/lending/lista`
- **Severity:** medium-low — lens only (no Settlement change); blocks valid orders once a book/UI enforces `validateOrder`
- **Source:** 2026-10-06 pre-merge audit of the working set (four review agents: contracts, modules+tooling, filler, book/app/sdk)
- **Opened:** 2026-10-06

## Problem

`_takeFloored` ([SettlementLensChecks.sol](../../packages/periphery/src/SettlementLensChecks.sol))
always passes `legsIn[0]` and its FULL `start` to `takeFloored`. Lista's implementation
([ListaSmartModules.sol](../../packages/modules/lending/lista/src/ListaSmartModules.sol))
returns false when `legToken != coin` and when the item's floor alone does not cover
the whole leg. False positives:
- a valid order whose Lista coin funds `legsIn[1]` (passes `_isInputLegToken`);
- two Lista TAKE items that each fund half of `legsIn[0]`.

## Change

- Pass the input leg whose token equals the module's `proceedsAsset(data)` (fall back
  to "unknown → pass" when none resolves).
- Compare the SUM of the floors of all items funding that leg against its `start`, or
  pass the item's share; pick one and document it in `ITakeFloor`.
- Info, same file: the staticcall forwards 63/64 of gas to a maker-chosen module —
  consider a gas cap like other best-effort probes.

## Acceptance

- Lens tests: Lista coin on `legsIn[1]` passes; two half-items on one leg pass; one
  under-floored item still fails. Existing `Review20261006Lens.t.sol` cases pass.
- Lens redeploy only; Settlement untouched.

## Resolution (2026-12-31)

- **Leg:** `_takeFloored` asks about the input leg whose token is the module's
  `proceedsAsset(data)`, at any index (unique: duplicate input tokens are refused).
- **Several items: the SUM of the floors**, not a share by `item.amount`. A share still
  refuses covered legs when two items sign different rates or units (LP next to coin).
  An item that does not cover its leg alone is asked again for what the leg's other
  items leave open. Documented in `ITakeFloor`.
- **New `ITakeFloor.proceedsFloor(amount, data)`**, because the lens cannot sum a bool.
  Implemented by both `ITakeFloor` modules (Lista: coin units; Exactly: the signed
  minimum before maturity, else the face). Another module that names its proceeds asset
  is credited `item.amount`.
- **Differs from the Change text:** "unknown → pass when none resolves" would have
  switched off task 12's rule, since `ExactlyTakerModule` names no `proceedsAsset`. The
  module is still asked, with `legStart = 0`, so only its blob is judged. The same 0 is
  passed for a `Proportional` leg, which used to skip the question.
- **An item beside it that names no asset** (e.g. `ListaBrokerModule`) may fund the leg by
  an amount the lens cannot read: coverage is unknown and passes. An under-floored Lista
  item next to such an item is therefore no longer flagged.
- **Gas cap: not added.** No probe in this file has one, and the same module already gets
  63/64 through `proceedsAsset`. A cap on this call alone protects nothing, and running
  into it would read as "unknown → pass".
- **Tests:** `Review20261006Lens.t.sol`: coin on `legsIn[1]`, two halves, uneven rates,
  one under-floored item, overflowing rate beside a covering item, other modules on the
  leg. The second half of `test_lista_coinMismatch_flagged` pinned the first false
  positive and was removed, so that existing case does not pass unchanged.
  `PreMaturityZeroFloor.t.sol` and `SmartLp.t.sol` (BSC fork) cover `proceedsFloor`.
- **Size** (`periphery-deploy`): `SettlementLensChecks` 18,532 / 24,576 runtime,
  `SettlementLens` 36,514 / 49,152 initcode.
- **Deploy:** lens redeploy; Settlement untouched. The Lista and Exactly modules changed
  too, but neither is in the Rootstock beta deployment record. An instance without
  `proceedsFloor` would be credited its `item.amount`.
