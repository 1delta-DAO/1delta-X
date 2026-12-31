#!/usr/bin/env python3
"""Module-seam invariants that are otherwise only prose.

Six properties, all syntactic, all previously asserted in file headers and
enforced nowhere — which is the §F23 failure mode this file exists to avoid.

  1. A taker grant must be unambiguous about which dispatch it authorises.
  2. Every `makeOnBehalf` must pin its dispatcher.
  3. Every entrypoint that spends the module's OWN balance must pin its caller.
  4. A PULL `makeOnBehalf` blob must not be readable as a pre-fund descriptor.
  5. A data-derived Permit3 pull amount is width-checked, not truncated (I-5).
  6. A venue value-IN call is never handed a max sentinel (I-15).
  7. A multi-op module rejects an op it does not implement.
  8. A module never pays out a RAW self-balance — every `balanceOf(address(this))`
     is a floor or a delta.
  9. A `Full`/whole-item leg that forwards `min(received, amount)` carries the
     delivered bound, and every Exact branch on a CLAMPING venue does too. PER `op`
     BRANCH: every take branch that forwards a measured delta carries the bound or
     a venue-exactness allow-list row (review 2026-10-06 M2).
 10. A SETTLE module never pulls FROM the filler (X-SPEC-1).
 11. A SETTLE module that moves an UNSCALED amount decoded from `data` is
     whole-fill only (X-ARITH-3).
 12. A venue approval is cleared before any early return can skip it
     (X-STATIC-1.v1).
 13. A pre-fund MAKE module's header does not describe the retired TAKE_FOR /
     taker-allowance shape (L-LRG-4c).
 14. Every non-zero `forceApprove(token, spender, X)` in a module is matched by a
     `forceApprove(…, spender, 0)` clear on the same entrypoint's reachable path
     (L-CENSUS-7a).
 15. `SafeTransferLib.ensureApproval` (a STANDING max approval) appears only where
     the spender is a pinned immutable named in an allow-list (L-CENSUS-7a).
 16. A token whose balance a TAKE seam measures is derived from the venue, checked
     against it, pinned, or keys the venue call itself (L-CENSUS-7b).
 17. A taker module whose `amount` is not in the proceeds token's unit implements
     `IProceedsAsset` AND names the conversion in its header (review 2026-10-06 M3).

All rules run over COMMENT-STRIPPED source (L-CENSUS-7): a pin, guard or clear that
exists only in a comment (`// if (msg.sender != settlement) revert …`) used to
satisfy the regexes. Headers — rule 9b's byte map, rule 13 — are still read from
the original text, because that is where they live.

────────────────────────────────────────────────────────────────────────────────
(1) A taker grant must be unambiguous about which dispatch it authorises.

`Permit3`'s taker book is keyed by `(user, spender, module, keccak256(data))` and
knows nothing about WHICH dispatch the module implements. `take` calls
`ITakerModule.takeOnBehalf`; `takeFor` calls `ITakerForModule.takeForOnBehalf`.
A contract implementing BOTH would let a single `approveTaker` authorise either
shape, with nothing in the grant telling the maker which one they signed up for —
and the composite shape moves the maker's own funds on the value-IN leg.

This used to be enforced as "one module, one shape". That is stricter than the
property actually needed, and it forced a separate deployment per shape per venue.
The property needed is only that NO `data` blob can be accepted by both
entrypoints — because then no `ref` can ever be valid for both, and the grant is
unambiguous again.

The two data spaces are already disjoint at word 0, so the property is cheap to
establish: a pre-fund blob sets bits 255 and 253 (`>> 253 == 5`), while a plain-take
blob opens with an address, a `MarketParams` head or a `uint8` op, all below
`2^160` (`>> 253 == 0`). A merged contract asserts its own half in each entrypoint
— `PreFundGuard.requireLegRef` in `takeForOnBehalf`, `PreFundGuard.requirePlainTake` in
`takeOnBehalf`.

So a contract MAY now implement both, but ONLY with both guards present. That is
what this script checks. The invariant changed shape; it did not become prose —
which is the §F23 failure mode this file exists to avoid.

Runs over SOURCE rather than artifacts on purpose. A full-tree `forge build` does
not currently succeed (one bridge module is stack-too-deep under the default
profile), so an ABI scan would silently cover a subset — and a check with unknown
coverage is worse than none. Source is complete and the pattern it has to catch is
syntactic: a contract cannot implement `takeForOnBehalf` without writing it down.
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

TAKE = re.compile(r"\bfunction\s+takeOnBehalf\s*\(")
TAKE_FOR = re.compile(r"\bfunction\s+takeForOnBehalf\s*\(")
# The two halves of the disjointness proof, one per entrypoint.
GUARD_FOR = re.compile(r"PreFundGuard\.(?:requireLegRef|requireFundingDescriptor)\s*\(")
GUARD_TAKE = re.compile(r"PreFundGuard\.requirePlainTake\s*\(")

# ── (2) and (3): the caller pin, per seam ────────────────────────────────────
#
# MAKE is dispatched Settlement → module DIRECTLY, so its pin is `msg.sender` and
# the EVM asserts it. TAKE/TAKE_FOR arrive through Permit3, so `msg.sender` is the
# HUB and the principal has to cross it as data — the forwarded `spender`. The two
# are the same predicate ("the dispatcher is Settlement") with different vehicles,
# and both are load-bearing the moment a module spends value it holds itself.
MAKE_FN = re.compile(r"\bfunction\s+makeOnBehalf\s*\(")
# `_gatePreFundMake` folds the pin and the descriptor check together.
# ⚠ THE SPELLINGS ARE PLURAL, and a pattern that knows only one is worse than no
#   pattern: it reports seven clean modules and trains you to skip the output. The
#   pin is written as a bare `msg.sender` compare (against `settlement`,
#   `SETTLEMENT` or `_settlement`), as an `onlySettlement` modifier, or folded into
#   `_gatePreFundMake` / `PreFundGuard.requireSettlement`. All four are the same
#   assertion; only the vehicle differs.
PIN_MAKE = re.compile(
    r"_gatePreFundMake\s*\(|"
    r"PreFundGuard\.requireSettlement\s*\(\s*msg\.sender|"
    r"msg\.sender\s*!=\s*(?:address\(\s*)?_?[sS][eE][tT][tT][lL][eE][mM][eE][nN][tT]|"
    r"\bonlySettlement\b"
)
# The spender pin on the TAKE_FOR seam. (`_gatePreFund`, which folded it with the
# hub pin and a leg-ref check, was removed 2026-09-11 — every pre-fund takeFor is
# dual-shape now and writes the three checks inline.)
PIN_FOR = re.compile(r"PreFundGuard\.requireSettlement\s*\(\s*spender")
# Spending from the module's own balance. `requireDelivered`/`floorOf` ARE the
# balance floor, so their presence is exactly the "this is pre-funded" signal.
PRE_FUNDED = re.compile(
    # The helper form...
    r"PreFundGuard\.(?:requireDelivered|floorOf)\s*\("
    # ...OR a HAND-ROLLED floor. Detecting only the helper meant a module that wrote
    # `IERC20(asset).balanceOf(address(this)) - forAmount` itself was classified
    # PULL-shaped, and the `spender == settlement` pin silently became optional —
    # which is the exact F27/C-1 shape this file exists to prevent.
    r"|balanceOf\s*\(\s*address\(this\)\s*\)\s*-\s*\w*[fF]or\w*"
)

# ── (9b) literal `data` offsets vs the header byte map ──────────────────────
DATA_OFFSET_READ = re.compile(
    # the offset argument may be an expression (`maturity == 0 ? 160 : 192`): take
    # every literal in it, so a branch-scoped tail is held to the header too.
    r"(?:readAction|readBalanceMode|requireFullFillFromData|replay[A-Za-z]*)\(\s*data\s*,\s*([^,)]+)"
    r"|\bdata\[\s*(\d+)\s*:"
)
# Offsets every blob shares and no header spells out: word 0/1/2 of the base tuple.
OFFSET_EXEMPT_VALUES = {0, 32}
OFFSET_EXEMPT: dict = {}

# ── (5) a data-derived pull amount must be width-checked, not truncated ──────
#
# Permit3's token book is `uint160`. A module pulls with
# `permit3.transferFrom(user, to, token, uint160(X))`. When `X` is the core-sized
# slice (`amount`) or the core-sized funding leg (`forAmount`), it is already
# proven `<= type(uint160).max` by {Base._runItem}, so the cast is a no-op and safe.
#
# When `X` is DERIVED FROM ORDER DATA — a ratio (`ceil(amount*collateralTotal/
# borrowTotal)`), a repay clamp against a signed `sideAmount`, anything the maker
# put in the blob — it can exceed `2^160`, and then `uint160(X)` SILENTLY WRAPS.
# The paired `forceApprove(token, venue, X)` uses the FULL `uint256`, so the module
# pulls `X mod 2^160` (e.g. 1 wei) while approving `X` (e.g. ~1.46e48) to an
# order-decoded, attacker-choosable venue — the F-2 drain. The fix is
# `Narrow160.to160(X)`, which REVERTS on overflow instead of wrapping.
#
# So: every `uint160(...)` feeding a `transferFrom` amount must be either `amount`,
# `forAmount`, or justified HERE as bounded. `Narrow160.to160(...)` is not matched —
# it is the safe form. Add a row when you add a data-derived pull, with the reason
# it cannot exceed `2^160` (or route it through Narrow160 and add nothing).
PULL_NARROW = re.compile(r"transferFrom\s*\([^;]*?\buint160\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\)\s*\)")
NARROW_SAFE_EXPR = {"amount", "forAmount"}  # core-sized, proven <= 2^160 by Base._runItem
NARROW_EXEMPT = {
    # `toPull = recycle ? amount : min(amount, debt)` — both arms <= `amount`, the
    # core slice, so <= 2^160. The recycle/repay modules across every venue.
    ("SiloRepayModule", "toPull"): "toPull <= amount (core slice)",
    ("VenusRepayModule", "toPull"): "toPull <= amount (core slice)",
    ("ExactlyRepayModule", "toPull"): "toPull <= amount (core slice)",
    ("EulerV2RepayModule", "toPull"): "toPull <= amount (core slice)",
    ("AaveV2RepayModule", "toPull"): "toPull <= amount (core slice)",
    ("AaveV3RepayModule", "toPull"): "toPull <= amount (core slice)",
    ("AaveV4RepayModule", "toPull"): "toPull <= amount (core slice)",
    ("CompoundV2RepayModule", "toPull"): "toPull <= amount (core slice)",
    ("CometRepayModule", "toPull"): "toPull <= amount (core slice)",
    ("DolomiteOperatorModule", "toPull"): "toPull <= amount (core slice)",
    # `toRepay = min(amount, debt)` — the amount-bounded clamp (SAFE), as opposed to
    # the `min(sideAmount, debt)` form that WAS the F-2 bug and now uses Narrow160.
    ("RiverRepayModule", "toRepay"): "toRepay = min(amount, debt) <= amount",
    ("MidnightRepayModule", "toRepay"): "toRepay = min(amount, debt) <= amount",
    ("LiquityV2RepayModule", "toRepay"): "toRepay = min(amount, entireDebt) <= amount",
    ("CompoundV2NativeRepayModule", "toRepay"): "toRepay = min(amount, debt) <= amount",
    # Full-mode cToken/aToken balance pulls: an under-pull redeems LESS and reverts at
    # NOTE (2026-09-10): these reasons used to cite `require(received >= amount)`,
    # which was deleted in the 2026-09 gate strip and then RESTORED only on `Full`
    # legs as `FullFillGuard.requireDelivered`. compound-v2 has no `positionOf` and
    # so no sweep-shaped Full branch, so the live justification is the narrower one:
    # there is no paired `forceApprove` to widen, so a truncating cast under-pulls
    # and the venue call reverts on insufficient cTokens. Fails closed either way.
    ("CompoundV2WithdrawModule", "cBal"): "Full-mode balance; under-pull reverts in the venue on insufficient cTokens, no paired approve",
    ("CompoundV2NativeWithdrawModule", "cBal"): "Full-mode balance; under-pull reverts in the venue on insufficient cTokens, no paired approve",
    # Exact-mode ceiling cAmount: an under-pull makes `redeemUnderlying(amount)`
    # revert on insufficient cTokens; no paired approve.
    ("CompoundV2WithdrawModule", "cAmount"): "Exact-mode ceiling; under-pull reverts redeemUnderlying(amount), no paired approve",
    ("CompoundV2NativeWithdrawModule", "cAmount"): "Exact-mode ceiling; under-pull reverts redeemUnderlying(amount), no paired approve",
    # `fromMaker = amount - fromSelf`, fromSelf <= amount, so fromMaker <= amount.
    ("RiverProceeds", "fromMaker"): "fromMaker = amount - fromSelf <= amount (library; core slice)",
    # explicit `if (pull > type(uint160).max) revert AmountOverflow()` precedes the
    # cast — the Narrow160 semantics, inlined.
    ("ProportionalSweepModule", "pull"): "guarded by an inline `> type(uint160).max` revert",
    # `bal` is the user's aToken balance; truncation UNDER-pulls and fails closed at
    # `require(received >= amount)`, and there is no paired approve to widen.
    # Morpho repay callback: `assets` is Morpho's own repay accounting, `morpho` is
    # an IMMUTABLE (not order-decoded), so the paired approve cannot reach a hostile
    # venue and there is nothing to amplify.
    ("MorphoBlueRepayModule", "assets"): "morpho is immutable, not order-decoded; assets is Morpho's accounting",
}

# ── (7) a multi-op module rejects an unknown op ──────────────────────────────
#
# Several ops may share one contract — and several ops SHOULD share one contract
# whenever they consume the same standing grant, because that grant is what a
# maker actually has to hand over and revoke. `AaveV3CreditModule` holds Aave's
# credit delegation for both the bare borrow and the fused leverage op precisely
# so a maker delegates their credit line once.
#
# That merge is safe for exactly one reason: the op lives INSIDE `data`, so it is
# inside `ref = keccak256(data)`, and Permit3's taker book keys on `ref`. A grant
# signed for one op therefore cannot be replayed as another.
#
# THE PROPERTY THAT ARGUMENT DEPENDS ON, and the one this rule pins: an op the
# module does not implement must REVERT. A dispatcher written as
#
#     if (op == A) { ... } else { ...B... }          // ← no reject branch
#
# silently maps every unknown op onto B. The grant was then signed for a `data`
# blob naming an op that does not exist, and the module runs a DIFFERENT op with
# it — the exact substitution the `ref` keying is supposed to make impossible. The
# omission is invisible at the type level (an `enum` does not constrain a
# `uint256` decoded from calldata) and costs one line to prevent.
#
# The test is syntactic and deliberately loose: a contract that declares an op
# enum or reads an op discriminator must also contain a `revert` naming an op
# error. It cannot prove the branch is reachable — that is what
# `test_*_revertsOnUnknownOp` is for — but it does catch the whole-branch
# omission, which is the failure that actually happens.
# Call sites only — `(?<!function )` — so the abstract base that DECLARES
# `_preFundOp` is not mistaken for a dispatcher that reads it.
OP_DISPATCH = re.compile(r"\benum\s+Op\s*\{|(?<!function )_preFundOp\s*\(|(?<!function )_plainOp\s*\(")
OP_REJECT = re.compile(r"\brevert\s+(?:\w+\.)?(?:BadOp|UnknownOp|InvalidOp|UnsupportedOp)\s*\(")


# ── (8) a module never pays out a raw self-balance ───────────────────────────
#
# THE INVARIANT THE MODULE-LEVEL REENTRANCY GUARDS WERE STANDING IN FOR, made explicit
# so the guards can go.
#
# Every module entrypoint is reached through a locked dispatcher — Settlement for
# MAKE, Permit3.take / takeFor for the taker seams — with ONE window Permit3 leaves
# open on purpose ({AllowanceTransfer.transferFrom} is "DELIBERATELY NOT
# nonReentrant"): a MAKE pull hands control to a maker-chosen token, and a hook
# can reach `Permit3.take` from inside it. It can only land `takeOnBehalf(X, …)`
# for an X that granted the HOOK CONTRACT a taker bucket — i.e. the attacker
# themselves (core `test_reentrancy_transferFrom_cannotReachTheSpendersBucket`).
# So the question is only ever: can an interleaved call, on ITS OWN account, on
# the SAME module balance, disturb what the in-flight fill measures?
#
# It cannot, as long as every payout is a same-call delta: `bal - floor`,
# `received - snapshot`, `min(received, amount)`. Nothing is ever paid from a
# balance read alone, so an interleaving that adds to or removes from the shared
# balance changes nothing the victim's fill pays out (dolomite
# `test_hookReentersTakeMidRepay_victimAccountingUnchanged_attackerMovesOnlyOwnFunds`
# runs exactly that interleaving with the guard removed). A census on 2026-09-11
# found all 77 self-balance reads in the tree already delta-measured.
#
# This rule pins it: a local assigned from `balanceOf(address(this))` must appear
# in a subtraction or comparison afterwards, and must NEVER be the amount argument
# of a transfer. A module that breaks it is exactly a module that would need a
# reentrancy guard back — and, more to the point, one that pays another fill's
# residue to whoever calls next (H-3, F-3).
SELF_BAL = re.compile(r"(\w+)\s*=\s*IERC20\(\w+\)\.balanceOf\(address\(this\)\)\s*;")
# also the direct form: `IERC20(t).balanceOf(address(this))` as a transfer amount
SELF_BAL_RAW_PAY = re.compile(
    r"(?:safeTransfer(?:From)?|\.transfer)\([^;]*?,\s*IERC20\(\w+\)\.balanceOf\(address\(this\)\)\s*\)"
)


# ── (6) a venue value-IN call is never handed a max sentinel (I-15) ──────────
#
# The repay mirror of I-10. I-10 forbids a max sentinel on the value-OUT side
# because a venue max burns whatever the MODULE holds; the value-IN side has the
# same defect with the sign flipped, and it is the more dangerous half because it
# reads as a convenience.
#
# The test is WHICH ACTOR the venue resolves the sentinel against:
#
#   • Against `onBehalfOf`'s DEBT — aave's `repay(asset, max, ...)`, euler's
#     `repay(max, account)`, compound v2's `repayBorrowBehalf(user, -1)`. These
#     compute exactly what our own clamp computes, so they are merely redundant.
#   • Against the CALLER'S BALANCE — comet's `supplyTo(dst, asset, max)` resolves
#     `max` to the MODULE's balance of `asset` and `doTransferIn`s it. On a shared
#     singleton that is "supply everything this contract is holding, including
#     another order's residue, into this order's position". Same shape as F-3,
#     opposite direction.
#
# The two are indistinguishable at the call site, and the second is a silent
# cross-order fund transfer rather than a revert. So the rule is flat: a venue
# amount argument is a clamped local (`toRepay`, `min(amount, debt)`) or a
# core-sized one (`amount` / `forAmount`) — never a sentinel. "Repay everything"
# uses a DEDICATED venue entrypoint that names the actor itself and takes no
# amount (lista's `repayAll(onBehalfOf)`, teller's `repayLoanFull(bidId)`,
# fluid's `operate(nftId, ..)` where the position is the actor), which cannot be
# resolved against the module by construction.
#
# Adding a row here is a decision that the venue resolves against the USER, with
# the reason written down — not a way to silence the check.
#
# COVERAGE LIMIT, stated so it is not mistaken for a proof: this reads the CALL
# SITE only. A sentinel laundered through a helper is invisible to it — fluid's
# `operate(nftId, ..., _negDelta(p.sideAmount), ...)` hides `type(int256).min`
# inside `_negDelta`, and does not fire. That one is safe for the reason above
# (Fluid resolves it against the position NFT named in the same call, never
# against the caller's balance; pinned by `fluid/test/integration/FluidFullClose.t.sol`),
# but the check did not establish that — a reviewer did. Treat a clean run as
# "no sentinel is written at a venue call site", not "no sentinel reaches a venue".
VALUE_IN_CALL = re.compile(
    r"\.\s*(repay|repayBorrow|repayBorrowBehalf|repayOnBehalfOf|repayDebt|repayBold|"
    r"repayAtMaturity|repayLoan|supplyTo|supply|payback|decreaseDebt|mint)\s*\(",
)
SENTINEL = re.compile(
    r"type\s*\(\s*u?int\d+\s*\)\s*\.\s*(?:max|min)"  # type(uint256).max / type(int256).min
    r"|\buint\d*\s*\(\s*-\s*1\s*\)"                     # uint256(-1)
    r"|\b0x[fF]{40,}\b"                                      # 0xffff… (aave's literal form)
    r"|\b[A-Z_]*_ALL\b"                                      # REPAY_ALL / FLUID_ALL constants
)
# Empty on purpose: every venue call in the tree passes a clamped or core-sized
# amount today, so there is nothing to exempt. Rows go here only when a venue's
# sentinel is proven to resolve against `onBehalfOf`, with that proof written out.
REPAY_SENTINEL_EXEMPT: dict[tuple[str, str], str] = {}


def arg_span(body: str, open_paren: int) -> str:
    """The text between a call's parens, balanced, so multi-line args are covered."""
    depth = 0
    for i in range(open_paren, len(body)):
        if body[i] == "(":
            depth += 1
        elif body[i] == ")":
            depth -= 1
            if depth == 0:
                return body[open_paren + 1 : i]
    return ""


# ── (4) the MAKE data space must stay disjoint ───────────────────────────────
#
# {Base._runItem} decides whether a MAKE item is pre-funded by reading word 0 of
# `item.data` and testing `>> 253 == 5`. That is safe ONLY while an ordinary pull
# blob cannot reach that value — the same disjointness argument
# `PreFundGuard.requirePlainTake` makes on the taker seam, except here the CORE
# does the classifying, so no module-side guard can rescue a collision.
#
# A blob opening with an `address` is structurally below 2^160 and can never
# collide. A blob opening with a `bytes32` — a market id, a hash — collides with
# probability 1/8, and the failure is silent at the type level: the settler would
# size the item from `_forSlice` instead of `item.amount`. It fails closed in
# practice (a random low-16-bits leg index almost certainly reverts
# `ForLegInvalid`), so the realistic damage is a permanently unfillable order
# shape rather than a theft — but "almost certainly" is not an invariant.
#
# Anything whose first decoded field is not provably bounded therefore has to be
# justified HERE, once, in writing. Add a row when you add such a module.
# ⚠ NO SLICE. This rule is about WORD 0 of `item.data`, so only a decode of the
# WHOLE blob can answer it: `abi.decode(data[64:], (uint256, …))` is a TAIL read —
# every repay module in the tree does one — and its first field says nothing about
# word 0. Matching sliced decodes reported `AaveV2RepayModule` and
# `AaveV3RepayModule` as colliding on a `uint256` that is their `rateMode`.
FIRST_FIELD = re.compile(r"abi\.decode\(\s*data\s*,\s*\(([^)]*)\)")
# First-field types that CANNOT reach `>> 253 == 5`, by their own width:
#   `address`  < 2^160, the original case;
#   `uint8`    <= 255 — and it is the shape a merged-by-grant module opens with,
#              because its leading word is an OP discriminator. That is strictly
#              safer than an address, not a special case being waved through.
SAFE_FIRST_FIELD = {"address", "uint8", "uint16", "bool"}
WORD0_EXEMPT = {
    # struct is DYNAMIC (contains a `bytes`/array member), so word 0 is an ABI
    # offset — a small number, never near 2^255.
    "LzOftBridgeOutModule": "LzSpec is dynamic (bytes extraOptions) -> word 0 is an offset",
    "PermissionlessCallModule": "CallSpec is dynamic (bytes callData) -> word 0 is an offset",
    "MidnightSupplyCollateralModule": "Market is dynamic (CollateralParams[]) -> word 0 is an offset",
    "MidnightRepayModule": "Market is dynamic (CollateralParams[]) -> word 0 is an offset",
    "MidnightLendModule": "Offer embeds the dynamic Market -> word 0 is an offset",
    # struct is STATIC, and its first field is an address.
    # (BRIDGE-B-8: the Across row used to sit above, calling AcrossSpec dynamic.)
    "AcrossBridgeOutModule": "AcrossSpec is static, first field `address inputToken`",
    "CctpBridgeOutModule": "CctpSpec is static, first field `address inputToken`",
    "FunnelGrantModule": "GrantSpec is static, first field `address spender`",
    "MorphoBlueSupplyCollateralModule": "MarketParams is static, first field `address loanToken`",
    "MorphoBlueSupplyModule": "MarketParams is static, first field `address loanToken`",
    "MorphoBlueRepayModule": "MarketParams is static, first field `address loanToken`",
    # a small-bounded integer, orders of magnitude below 5 * 2^253.
    "LiquityV2AddCollModule": "word 0 is `branchIndex`, a small collateral-branch ordinal",
    "LiquityV2RepayModule": "word 0 is `branchIndex`, a small collateral-branch ordinal",
}
# ── (9) extended: clamp-verified venues and the `requireFullFill` + cap shape ──
#
# Rule 9 originally matched only `requireFullFillFromData(` legs. Two shapes escaped:
#   • a leg gated by the PLAIN `FullFillGuard.requireFullFill(amount, total)` that
#     forwards `min(received, amount)` — `MidnightBorrowModule` (L-CV2-1.v2);
#   • the EXACT branch of a venue that CLAMPS a withdraw to the live position
#     instead of reverting (L-CV2-1 / L-CV2-1.v3): the core bills the shortfall of
#     an input-funding TAKE to the MAKER'S WALLET, so the module must bound the
#     delivery (`requireDelivered`) or pre-check the position (`WouldBorrow`).
# The allow-list names the venues verified to clamp; a module joins it when its
# venue is found to clamp, and must then carry the bound on its take seam.
CAP_FORWARD = re.compile(
    r"\b(\w+)\s*<=?\s*amount\s*\?\s*\1\s*:\s*amount\b"
    r"|\b(\w+)\s*>=?\s*amount\s*\?\s*amount\s*:\s*\2\b"
)
CLAMPING_VENUE_MODULES = {
    "AaveV4WithdrawModule": "Aave v4 Spoke.withdraw clamps to supplied assets",
    "VenusTakerModule": "Venus redeem/borrow measured; treasury fee / FoT short",
    "CompoundV2WithdrawModule": "Compound v2 redeem measured against FoT / rounding",
    "CompoundV2NativeWithdrawModule": "Compound v2 cEther redeem measured",
    "CometTakerModule": "Comet base withdraw past supply is a BORROW (WouldBorrow pre-check)",
    "DolomiteOperatorModule": "Dolomite withdraw past supply is a BORROW (WouldBorrow pre-check)",
    "ExactlyTakerModule": "Exactly withdrawAtMaturity clamps",
}
DELIVERY_BOUND = re.compile(r"FullFillGuard\.requireDelivered\s*\(|\bWouldBorrow\b")

# ── (9) per `op` branch (review 2026-10-06 M2) ────────────────────────────────
#
# Rule 9 above searches the WHOLE reachable body of `takeOnBehalf`, so ONE bounded
# branch satisfied it for every branch: `VenusTakerModule.Op.Borrow` measured its
# delta and forwarded `min(received, amount)` with no `requireDelivered`, while both
# withdraw branches carried the bound — and the module passed. A short borrow was
# then forwarded short and {Core._payInputsToSolver} billed the gap to the MAKER'S
# WALLET while the maker kept the full debt.
#
# So each `op` is checked over what IT executes. {_for_op} walks the comment-stripped
# statements with the op fixed: an `if` that tests the op keeps only the arm that op
# takes, and nothing after a `return` / `revert` survives, so neither a sibling's
# block nor the code behind an early-return rung lends this op its bound. The call
# closure is recomputed from what is left, so a helper only a sibling calls does not
# either. The op test may be spelled `op == …`, `Op(op) == Op.X`, `x == uint8(Op.X)`,
# reversed, or `!=`. `else` is the op no test names; a seam that never tests an op is
# one branch, labelled `takeOnBehalf`.
#
# A branch is held to the bound when it MEASURES A DELTA AND FORWARDS IT: a
# `balanceOf(address(this))` of a token that the branch then transfers to
# `receiver`, a transfer to `receiver` of a measured delta, or a
# `min(received, amount)` ternary. A branch the venue pays `receiver` directly is not
# measured here — the core measures that arrival itself — and a self-balance read that
# only floors a value-IN leg (`_returnUnused`) is not a delivery.
#
# The bound is `requireDelivered`, a `WouldBorrow` pre-check, or the same assertion
# hand-rolled (`if (got < amount) revert …` — `RiverProceeds.settle`, Fluid's native
# path). Hand-rolled, the compared value must BE the delta: a local assigned from
# `<self-balance read> - …`, optionally plus another account's delta. A pre-call
# liquidity check (`if (cash < amount) revert`) bounds nothing that was delivered.
#
# COVERAGE LIMIT: only `if`s that test the op are resolved. A dispatch through a
# ternary or a bool local (`bool open = op == …; if (open)`) keeps both arms, and a
# `BalanceMode` Full/Exact fork INSIDE one op branch is still searched as a whole, so a
# bounded `Full` arm vouches for its `Exact` sibling — that pairing is what
# CLAMPING_VENUE_MODULES (above) exists for, and what an Exact arm on an
# exact-or-revert venue relies on.
#
# VENUE_EXACT_BRANCHES is the escape hatch: a branch whose venue call transfers
# EXACTLY the requested amount or reverts, so the measured delta is defence in
# depth and the cap cannot bite. A row is a claim about the venue's code, written
# down with the reason — not a way to silence the check. Every row assumes the
# deployment policy that fee-on-transfer / rebasing borrow reserves are out of
# scope (module-security-model, assumption A1); a venue that only fails that way
# on such a reserve is still exact here. Venus is deliberately NOT a row: its BSC
# markets are where A1 is weakest, so its borrow branch carries the bound (M2).
_SELF_BALANCE = (
    r"(?:SafeTransferLib\.balanceOf\(\s*[^;,]+,\s*address\(this\)\s*\)"
    r"|[\w.]+(?:\((?:[^()]|\([^()]*\))*\))?\.balanceOf\(\s*address\(this\)\s*\)"
    r"|address\(this\)\.balance)"
)
SELF_DELTA = re.compile(r"\b(\w+)\s*=\s*" + _SELF_BALANCE + r"\s*-")
ANY_DELTA = re.compile(r"\b(\w+)\s*=\s*[^;=]*\bbalanceOf\([^;]*\)\s*-")
HAND_ROLLED_BOUND = re.compile(
    r"\bif\s*\(\s*(?:([\w\s+]+?)\s*<\s*amount|amount\s*>\s*([\w\s+]+?))\s*\)\s*\{?\s*revert\b"
)
# `amount < x ? amount : x` is also how a repay is clamped to the debt, so this order
# counts as a delivery cap only when `x` is a measured delta.
CAP_AMOUNT_FIRST = re.compile(r"\bamount\s*(?:<=?\s*(\w+)\s*\?\s*amount\s*:|>=?\s*(\w+)\s*\?\s*\w+\s*:\s*amount\b)")
# The op a condition tests, in every spelling: (operator, tested value).
OP_TEST = re.compile(
    r"\b_?op\b[)\s]*(?P<o1>[=!]=)\s*(?:\w+\s*\(\s*)*(?P<k1>[\w.]+)"
    r"|(?P<o2>[=!]=)\s*(?:\w+\s*\(\s*)*(?P<k2>(?:\w+\.)*Op\.\w+)"
    r"|\b(?P<k3>Op\.\w+)[)\s]*(?P<o3>[=!]=)"
)
IF_HEAD = re.compile(r"\s*if\s*\(")
ELSE_HEAD = re.compile(r"\s*else\b")
VENUE_EXACT_BRANCHES = {
    ("AaveV2BorrowModule", "takeOnBehalf"): (
        "Aave v2 LendingPool.borrow: validateBorrow reverts on liquidity/health/mode, then "
        "aToken.transferUnderlyingTo(msg.sender, amount) moves exactly `amount` — no clamp"
    ),
    ("AaveV3CreditModule", "Borrow"): (
        "_borrowLeg -> Aave v3 Pool.borrow: borrow cap / liquidity / health revert in "
        "ValidationLogic, then transferUnderlyingTo(user, amount) moves exactly `amount`"
    ),
    ("AaveV3CreditModule", "Leverage"): (
        "same _borrowLeg as Borrow (the supply leg before it is value-IN): Aave v3 "
        "Pool.borrow is exact-or-revert"
    ),
    ("AaveV4BorrowModule", "takeOnBehalf"): (
        "Aave v4 TakerPositionManager.borrowOnBehalfOf -> Spoke.borrow -> Hub.draw "
        "transfers exactly `amount` or reverts (draw cap / liquidity / health); unlike "
        "Spoke.withdraw (a CLAMPING_VENUE_MODULES row) a borrow is never clamped"
    ),
}


def _op_tests(cond: str) -> list:
    """[(is_equality, op name)] for every op comparison in `cond`."""
    return [
        ((m["o1"] or m["o2"] or m["o3"]) == "==", (m["k1"] or m["k2"] or m["k3"]).split(".")[-1])
        for m in OP_TEST.finditer(cond)
    ]


def _op_verdict(cond: str, op: str):
    """Whether `cond` holds for `op`: True, False, or None when it also depends on
    something else (or does not test the op at all)."""
    tests = _op_tests(cond)
    if not tests or re.search(r"!\s*\(", cond):
        return None
    if len(tests) == 1 and "&&" not in cond and "||" not in cond:
        is_eq, name = tests[0]
        return (name == op) == is_eq
    if not all(is_eq for is_eq, _ in tests):
        return None
    if any(name == op for _, name in tests):
        return None if "&&" in cond else True
    return False if all(OP_TEST.search(part) for part in cond.split("||")) else None


def _statement_end(text: str, i: int) -> int:
    """End of the statement starting at `i`; an `if` includes its `else` chain."""
    head = IF_HEAD.match(text, i)
    if head:
        end = _statement_end(text, head.end() + len(arg_span(text, head.end() - 1)) + 1)
        tail = ELSE_HEAD.match(text, end)
        return _statement_end(text, tail.end()) if tail else end
    depth = 0
    for k in range(i, len(text)):
        c = text[k]
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
            # `x.call{value: v}("")` closes a brace mid-statement
            if c == "}" and depth == 0 and not text[k + 1 :].lstrip().startswith("("):
                return k + 1
        elif c == ";" and depth == 0:
            return k + 1
    return len(text)


def _for_op(text: str, op: str) -> tuple:
    """(what `op` executes of the statements in `text`, whether it always exits)."""
    out, i = [], 0
    while text[i:].strip():
        end = _statement_end(text, i)
        stmt = text[i:end].strip()
        i = end
        head = IF_HEAD.match(stmt)
        if head:
            cond = arg_span(stmt, head.end() - 1)
            start = head.end() + len(cond) + 1
            then_end = _statement_end(stmt, start)
            tail = ELSE_HEAD.match(stmt, then_end)
            verdict = _op_verdict(cond, op)
            out.append(f"if ({cond})")
            exits = True
            if verdict is not False:
                kept, exits = _for_op(stmt[start:then_end], op)
                out.append(kept)
            if verdict is not True:
                kept, else_exits = _for_op(stmt[tail.end() :] if tail else "", op)
                out.append("else " + kept)
                exits = exits and else_exits
            if exits:
                return "\n".join(out), True
        elif stmt.endswith("}") and not stmt.startswith("assembly"):
            depth = 0
            for k in range(len(stmt) - 1, -1, -1):
                depth += (stmt[k] == "}") - (stmt[k] == "{")
                if depth == 0:
                    break
            kept, exits = _for_op(stmt[k + 1 : -1], op)
            out.append(stmt[: k + 1] + kept + "}")
            if exits and stmt[:k].strip() in ("", "unchecked"):
                return "\n".join(out), True
        else:
            out.append(stmt)
            if re.match(r"(?:return|revert)\b", stmt):
                return "\n".join(out), True
    return "\n".join(out), False


def take_branches(fns: dict, entry: str) -> list:
    """[(label, reach)] — `entry`'s reachable text once per `op` (see rule 9
    per-branch above), or one `(entry, reach)` when nothing it reaches tests an op."""
    closure = _closure(fns, entry)
    ops = {}
    for f in closure:
        for m in IF_HEAD.finditer(fns[f]):
            ops.update((name, None) for _, name in _op_tests(arg_span(fns[f], m.end() - 1)))
    if not ops:
        return [(entry, "\n".join(fns[n] for n in closure))] if closure else []
    out = []
    for op in [*ops, "else"]:
        fx = {}
        for f in closure:
            brace = fns[f].find("{")
            fx[f] = fns[f][: brace + 1] + _for_op(fns[f][brace + 1 : -1], op)[0] + "}"
        out.append((op, "\n".join(fx[n] for n in _closure(fx, entry))))
    return out


def forwards_measured_delta(reach: str) -> bool:
    """See "A branch is held to the bound when" above. The delta forms also cover the
    native paths, which measure `address(this).balance` and forward the wrapped token."""
    if CAP_FORWARD.search(reach):
        return True
    deltas = set(SELF_DELTA.findall(reach))
    if any((m.group(1) or m.group(2)) in deltas for m in CAP_AMOUNT_FIRST.finditer(reach)):
        return True
    tokens = {a or b for a, b in SELF_BAL_TOKEN.findall(reach)}
    for m in re.finditer(r"(?:\bIERC20\(\s*([\w.\[\]]+)\s*\)|([\w.\[\]]+))\.(?:safeTransfer|transfer)\s*\(", reach):
        args = arg_span(reach, m.end() - 1)
        member = re.match(r"\s*receiver\s*,", args)
        library = re.match(r"\s*([^,]+?)\s*,\s*receiver\s*,", args)
        if not member and not library:
            continue
        token = library.group(1) if library else m.group(1) or m.group(2)
        if token in tokens or deltas.intersection(re.findall(r"\w+", args)):
            return True
    return False


def carries_delivery_bound(reach: str) -> bool:
    if DELIVERY_BOUND.search(reach):
        return True
    own, any_account = set(SELF_DELTA.findall(reach)), set(ANY_DELTA.findall(reach))
    for m in HAND_ROLLED_BOUND.finditer(reach):
        terms = {t.strip() for t in (m.group(1) or m.group(2)).split("+")}
        if terms & own and terms <= own | any_account:
            return True
    return False


# ── (17) a unit-converting taker declares its proceeds asset (review 2026-10-06 M3) ──
#
# The core prices `legsIn[0]` in the PROCEEDS token and measures what lands; the
# module is handed `item.amount`. When the two are in different units — a SmartLP
# withdraw burns `amount` LP and pays ONE pool coin — nothing on-chain ties the
# maker's signed conversion floor to the leg's `owed`, and a floor below it has the
# shortfall pulled from the maker's wallet. The lens can check that pairing only if
# it can see the conversion: the module must implement {IProceedsAsset} (so the
# stranded-proceeds preflight runs) AND its header — the encoder spec — must name
# both units, so whoever signs the floor knows it is a rate between them.
#
# Detection is syntactic, and stated as a heuristic: a venue call in the take seam
# that is handed `amount` scaled by a rate (`amount * minOutRate / 1e18`) — a floor
# in a different unit than the `amount` it scales. Every such module must have a
# row below naming the two units; a row is then held to the two obligations whether
# or not the heuristic still fires. (A conversion the heuristic cannot see — a floor
# computed into a local first — is caught only by adding the row; that is the
# coverage limit.)
RATE_SCALED_AMOUNT = re.compile(r"\bamount\s*\*\s*\w*[rR]ate\w*\s*/")
UNIT_CONVERTING_TAKERS = {
    # (item `amount` unit, proceeds unit, what converts) — both unit words must
    # appear in the contract's header.
    "ListaSmartTakerModule": ("LP", "coin", "withdrawCollateralOneCoin burns `amount` SmartLP units, pays one pool coin"),
}
PROCEEDS_FN = re.compile(r"\bfunction\s+proceedsAsset\s*\(")


def rate_scaled_venue_call(reach: str) -> bool:
    for m in re.finditer(r"\.\s*(\w+)\s*\(", reach):
        if m.group(1) in NON_VENUE_CALLS:
            continue
        if RATE_SCALED_AMOUNT.search(arg_span(reach, m.end() - 1)):
            return True
    return False

# ── (10) a SETTLE module never pulls FROM the filler (X-SPEC-1) ───────────────
#
# `ISettlementModule.settle(maker, filler, amount, data)` hands the module the
# filler so it can route the MAKER's asset TO the filler — never as a `from`. A
# shared module that pulled from the filler under the filler's standing approval
# would let any maker name an arbitrary asset the filler owns and take it.
SETTLE_SIG = re.compile(r"\bfunction\s+settle\s*\(\s*address\s+\w*\s*,\s*address\s+(\w+)")
MEMBER_PULL = re.compile(r"\.\s*(?:safeTransferFrom|transferFrom)\s*\(")
LIB_PULL = re.compile(r"SafeTransferLib\.safeTransferFrom\s*\(")

# ── (11) an unscaled data amount on SETTLE is whole-fill only (X-ARITH-3) ─────
#
# The core pro-rates `amount`; a module that moves a CONSTANT it decoded from `data`
# moves the whole of it on every slice. That is sound only when the slice is the
# whole item — `FullFillGuard` — so such a module must call it.
DATA_DECODE_UINTS = re.compile(r"\(([^()]*)\)\s*=\s*abi\.decode\(\s*data")
TRANSFER_CALL = re.compile(r"(?:safeTransferFrom|transferFrom|safeTransfer|\.transfer)\s*\(")

# ── (12) an approval clear is not behind an early return (X-STATIC-1.v1) ───────
#
# `forceApprove(token, venue, 0)` after an `if (bal <= floor) return;` is skipped
# exactly when the venue consumed everything — leaving a standing grant to an
# order-decoded venue on a shared singleton. Clear first, or clear on both paths.
EARLY_RETURN = re.compile(r"if\s*\([^;{}]*\)\s*return\s*;")
APPROVE_CLEAR = re.compile(r"forceApprove\s*\([^;]*?,\s*0\s*\)\s*;")

# ── (13) a pre-fund MAKE module does not describe the retired TAKE_FOR shape ───
#
# The one-sided pre-fund modules all migrated to PUSH-funded MAKE (no TAKE_FOR item,
# no taker allowance). A header still describing "a `TAKE_FOR` item whose leg-
# reference descriptor …" or "the taker allowance" is an encoder spec for a shape
# the module no longer accepts (L-LRG-4c).
STALE_PREFUND_HEADER = re.compile(r"TAKE_FOR`\s*item|\band the taker allowance\b", re.IGNORECASE)

# ── (14) a non-zero venue approval is cleared on the same path (L-CENSUS-7a) ────
#
# A module singleton that leaves `forceApprove(token, venue, X)` standing hands the
# venue (often ORDER-DECODED) a claim on whatever `token` the module holds next —
# the MorphoBlueRepay standing-approval / venue-resolved-pull class (L-LIB-1). Every
# non-zero approval must be matched by a `forceApprove(…, sameSpender, 0)` on the
# reachable path of the same entrypoint. Spenders compare by their last identifier
# (`p.vault` ~ `vault`, `address(morpho)` ~ `morpho`) because the clear often sits in
# a helper that receives the venue under a parameter name. Rows below are approvals
# a venue provably consumes in full in the same call; each carries its reason.
APPROVE_CALL = re.compile(r"\bforceApprove\s*\(")
APPROVE_EXEMPT = {
    ("MorphoBlueRepayModule", "morpho"): "onMorphoRepay: Morpho pulls exactly `assets` right after the callback returns; `morpho` is immutable",
    ("MidnightLoopCallback", "router"): "_swap: exact-input swap pulls exactly `amountIn`; router is immutable",
    ("BridgedOrderInbox", "PERMIT3"): "enableToken: deliberate standing approval to the pinned Permit3 (owner-only)",
    ("PositionFunnel", "PERMIT3"): "enableToken: deliberate standing approval to the pinned Permit3 (owner-only)",
}

# ── (15) ensureApproval only toward an allow-listed pinned spender ─────────────
#
# `SafeTransferLib.ensureApproval` sets a STANDING `type(uint256).max` approval. Its
# own NatSpec says it is safe only for a TRUSTED, PINNED spender; this makes that a
# rule. (contract, spender) rows, each with the reason the spender is pinned and can
# pull only from its own caller.
ENSURE_CALL = re.compile(r"\bensureApproval\s*\(")
ENSURE_APPROVAL_OK = {
    ("MorphoBlueSupplyCollateralModule", "morpho"): "immutable Morpho singleton; Morpho only ever pulls from msg.sender",
    ("MorphoBlueSupplyModule", "morpho"): "immutable Morpho singleton; Morpho only ever pulls from msg.sender",
    ("PositionFunnel", "PERMIT3"): "immutable Permit3; pulls only for a spender the funnel itself granted",
}

# ── (16) a TAKE-measured token is bound to the venue (L-CENSUS-7b) ─────────────
#
# A take seam that measures `balanceOf(address(this))` of a token NAMED IN `data`
# and the venue pays out a different one measures 0, forwards 0, strands the real
# proceeds on the singleton and lets the core bill the maker's wallet (L-CV2-4,
# G-BYTE_MAP-7, L-LRG-1). The measured token must be (a) assigned from a venue call,
# (b) compared against one with a revert, (c) an immutable, (d) an argument of the
# venue call that moves it (the venue keys the transfer by that token), or (e) the
# venue itself (`ICToken(cToken).redeem…`). Otherwise it needs a row below.
SELF_BAL_TOKEN = re.compile(
    r"IERC20\(\s*([\w.\[\]]+)\s*\)\.balanceOf\(\s*address\(this\)\s*\)"
    r"|SafeTransferLib\.balanceOf\(\s*([\w.\[\]]+)\s*,\s*address\(this\)\s*\)"
)
NON_VENUE_CALLS = {
    "balanceOf", "transfer", "safeTransfer", "safeTransferFrom", "transferFrom", "forceApprove",
    "approve", "allowance", "ensureApproval", "floorOf", "requireDelivered", "requireFullFill",
    "requireFullFillFromData", "snapshot", "settle", "_sweep", "_disposeResidual", "disposeResidual",
    "_returnUnused", "_restoreFloor", "_pullAndApprove", "abi", "encode", "decode",
}
MEASURED_TOKEN_EXEMPT = {
    ("MorphoBlueTakerModule", "loanToken"): "MarketParams field: Morpho keys the market by id = keccak256(params), so the token is the market's",
    ("MorphoBlueTakerModule", "collateralToken"): "MarketParams field: bound by the market id",
    ("ListaTakerModule", "collateralToken"): "Moolah MarketParams field: bound by the market id",
    ("MidnightTakerModule", "loanToken"): "Midnight market params: bound by MidnightIdLib.toId",
    ("MidnightTakerModule", "collateralToken"): "Midnight market params: bound by MidnightIdLib.toId",
    ("MidnightBorrowModule", "loanToken"): "Midnight market params: bound by MidnightIdLib.toId",
    ("LiquityV2TakerModule", "token"): "helper parameter; every caller passes a token checked by LiquityV2TroveAuth.requireColl or the immutable BOLD",
    ("FluidOperateModule", "p.fundingToken"): "value-IN floor only (returns the unused pull); a wrong token reverts in the vault",
    ("RiverOpenModule", "p.collateralToken"): "value-IN floor only; value-out is measured on the maker by RiverProceeds",
    ("FluidTakeForModule", "p.collateralToken"): "value-IN floor only (returns the unused funding); floorOf binds the pre-fund token to the descriptor",
    ("ERC4626WithdrawModule", "token"): "_restoreFloor parameter; callers pass vault.asset() and the vault share itself",
}


def _last_ident(expr: str) -> str:
    ids = re.findall(r"[A-Za-z_]\w*", expr.replace("address(", " ").replace("IERC20(", " "))
    return ids[-1] if ids else expr.strip()


def _closure(fns: dict, entry: str) -> list:
    """`entry` plus every function in `fns` it reaches by name (see {reachable_body})."""
    if entry not in fns:
        return []
    order, seen, i = [entry], {entry}, 0
    while i < len(order):
        cur = fns.get(order[i], "")
        i += 1
        for n in fns:
            if n not in seen and re.search(r"\b" + re.escape(n) + r"\s*\(", cur):
                seen.add(n)
                order.append(n)
    return order


def strip_comments(src: str) -> str:
    """`src` with every `//` and `/* */` comment blanked to spaces, newlines and
    string literals kept, so offsets into the result are offsets into `src`."""
    out = list(src)
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c in "\"'":
            i += 1
            while i < n and src[i] != c and src[i] != "\n":
                i += 2 if src[i] == "\\" else 1
            i += 1
            continue
        if src.startswith("//", i):
            while i < n and src[i] != "\n":
                out[i] = " "
                i += 1
            continue
        if src.startswith("/*", i):
            while i < n and not src.startswith("*/", i):
                if src[i] != "\n":
                    out[i] = " "
                i += 1
            if i < n:
                out[i] = out[i + 1] = " "
                i += 2
            continue
        i += 1
    return "".join(out)


def token_bound(var: str, reach: str, body: str) -> bool:
    v = re.escape(var)
    for m in re.finditer(r"(?<![\w.])" + v + r"\s*=\s*([^;=][^;]*);", reach):
        e = m.group(1)
        if "(" in e and "abi.decode" not in e and "data[" not in e:
            return True
    # tuple assignment from a call: `(asset, max) = positionOf(...)`
    for m in re.finditer(r"\(([^()]*)\)\s*=\s*([^;]*);", reach):
        if re.search(r"(?<![\w.])" + v + r"(?![\w])", m.group(1)) and "abi.decode" not in m.group(2) and "(" in m.group(2):
            return True
    if re.search(r"(?<![\w.])" + v + r"\s*!=|!=\s*" + v + r"(?![\w])", reach):
        return True
    if re.search(r"\bimmutable\s+" + re.escape(var.split(".")[-1]) + r"\b", body):
        return True
    if re.search(r"\w+\(\s*" + v + r"\s*\)\.\s*(\w+)\s*\(", reach):
        for m in re.finditer(r"\w+\(\s*" + v + r"\s*\)\.\s*(\w+)\s*\(", reach):
            if m.group(1) not in NON_VENUE_CALLS:
                return True
    for m in re.finditer(r"\.\s*(\w+)\s*\(", reach):
        if m.group(1) in NON_VENUE_CALLS:
            continue
        if re.search(r"(?<![\w.])" + v + r"(?![\w])", arg_span(reach, m.end() - 1)):
            return True
    return False


# `contract X is A, B {` — the name plus its inheritance list, up to the brace.
# ⚠ LIBRARIES TOO. This matched `contract` only, so a `library` living beside the
#   modules — `RiverProceeds`, whose `settle` does a Permit3 pull sized from a
#   computed amount — was never scanned by rules 5/6/8, while a NARROW_EXEMPT row
#   keyed to a contract that no longer exists (`RiverBorrowModule`) made it look
#   covered. Found by a dead-code sweep on 2026-09-11. The entrypoint rules (1–4, 7)
#   simply find nothing in a library and fall through.
CONTRACT = re.compile(r"\b(?:contract|library)\s+(\w+)\s*(?:is\s+([^{]*))?\{")


def function_body(body: str, fname: str) -> str:
    """The body of `fname` within a contract body, brace-matched.

    ⚠ GRANULARITY IS THE POINT. Every check below used to run `.search(body)` over
    the WHOLE contract, so a contract with several entrypoints passed if ANY ONE of
    them carried the guard — a module with a guarded `takeForOnBehalf` and an
    unguarded second entrypoint was reported clean. The CALLER PIN and the DATA-SPACE
    guards are per-entrypoint obligations and are now checked per entrypoint.

    (The balance FLOOR used to stay contract-wide, because it legitimately lives in a
    private helper the entrypoint calls, e.g. `_supply` / `_repayAndSweep`. It is now
    checked over the entrypoint's REACHABLE set instead — see {reachable_body}, which
    keeps that property while attributing the floor to the seam that actually takes
    it.)
    """
    m = re.search(r"\bfunction\s+" + re.escape(fname) + r"\s*\(", body)
    if not m:
        return ""
    i = body.find("{", m.end())
    if i == -1:
        return ""
    depth = 0
    for k in range(i, len(body)):
        if body[k] == "{":
            depth += 1
        elif body[k] == "}":
            depth -= 1
            if depth == 0:
                # From the `function` keyword, NOT the opening brace: the caller pin is
                # often a MODIFIER (`onlySettlement`), which lives in the signature.
                # Slicing from the brace made the three bridge out-modules look
                # unpinned when they are pinned exactly as intended.
                return body[m.start() : k + 1]
    return ""


# All functions declared in a contract body, brace-matched, as {name: body}.
FUNCTION_DECL = re.compile(r"\bfunction\s+(\w+)\s*\(")


def all_functions(body: str) -> dict:
    out = {}
    for m in FUNCTION_DECL.finditer(body):
        out[m.group(1)] = function_body(body, m.group(1))
    return out


def reachable_body(body: str, entry: str) -> str:
    """`entry`'s body plus every function reachable from it, concatenated.

    WHY THIS EXISTS. The balance-floor test asks "does this entrypoint spend the
    module's OWN balance?", and the floor legitimately sits in a private helper
    (`_supply`, `_repayAndSweep`, `_open`). Run per-function it missed those; run
    contract-wide it could not tell WHICH seam took the floor — and once one
    contract hosts several seams, that stopped being a rounding error.

    A module merged by GRANT hosts every op that one standing authorisation covers,
    so a pull-shaped `makeOnBehalf` now routinely sits beside a pre-funded
    `takeForOnBehalf` (`DolomiteOperatorModule`). Contract-wide, the make seam
    inherits the takeFor seam's floor and is reported unpinned for a balance it
    never touches — a false positive, and a false positive on a security check is
    how a check stops being read.

    Transitive closure by NAME, which is all that is needed here: these are single
    files with no dynamic dispatch, so an identifier appearing in a body and naming
    a function of the same contract is a call.
    """
    fns = all_functions(body)
    if entry not in fns:
        return ""
    # Declaration order, entrypoint first — deterministic, so a check that reads the
    # FIRST match in the concatenation (rule 4) gets the same answer every run.
    order = [entry]
    seen = {entry}
    i = 0
    while i < len(order):
        cur_body = fns.get(order[i], "")
        i += 1
        for name in fns:
            if name in seen:
                continue
            if re.search(r"\b" + re.escape(name) + r"\s*\(", cur_body):
                seen.add(name)
                order.append(name)
    return "\n".join(fns[n] for n in order)


def header_of(src: str, contract_start: int) -> str:
    """The comment block that documents a contract: every `//` / `///` line directly
    above its declaration (blank lines included), up to the first code line. This is
    where the module's byte map lives, and rule (9b) holds the code to it."""
    lines = src[:contract_start].split("\n")
    out = []
    for line in reversed(lines):
        t = line.strip()
        if t == "" or t.startswith("//"):
            out.append(line)
            continue
        break
    return "\n".join(reversed(out))


def contract_spans(src: str, orig: str | None = None):
    """(name, inherits, body, header) for each contract, sliced by brace depth.
    `src` may be comment-stripped; the header is then read from `orig`."""
    orig = src if orig is None else orig
    for m in CONTRACT.finditer(src):
        start = m.end() - 1
        depth = 0
        for i in range(start, len(src)):
            if src[i] == "{":
                depth += 1
            elif src[i] == "}":
                depth -= 1
                if depth == 0:
                    yield m.group(1), m.group(2) or "", src[start : i + 1], header_of(orig, m.start())
                    break


def main() -> int:
    offenders = []
    unpinned_make = []
    unpinned_prefund = []
    word0 = []
    narrow = []
    sentinels = []
    bad_ops = []
    raw_pay = []
    unbounded_full = []
    unbounded_branches = []
    unit_split = []
    header_drift = []
    filler_pulls = []
    unscaled_settle = []
    clear_after_return = []
    stale_prefund = []
    uncleared_approvals = []
    standing_approvals = []
    unbound_tokens = []
    scanned = 0
    makes = 0
    dual = 0
    # ⚠ THREE globs, and the third was a COVERAGE HOLE: `packages/modules/bridge/src`
    #   is two levels deep, so it matched neither of the original two and every bridge
    #   module went unscanned. A check with unknown coverage is worse than none.
    for path in (
        sorted(ROOT.glob("packages/*/src/**/*.sol"))
        + sorted(ROOT.glob("packages/*/*/src/**/*.sol"))
        + sorted(ROOT.glob("packages/*/*/*/src/**/*.sol"))
    ):
        try:
            src = path.read_text(encoding="utf-8")
        except OSError:
            continue
        # An interface may of course declare either; only concrete contracts can
        # be the thing a maker points an `approveTaker` at.
        if (
            "takeForOnBehalf" not in src
            and "takeOnBehalf" not in src
            and "makeOnBehalf" not in src
            and "function settle(" not in src
        ):
            continue
        rel_posix = path.relative_to(ROOT).as_posix()
        module_scope = "/modules/" in rel_posix or rel_posix.startswith("packages/lib/")
        # Comment-stripped code for every rule; headers still come from `src`.
        code = strip_comments(src)
        # Every function declared in the FILE, so rule 14 can follow a call into an
        # inherited helper (`FluidBase._returnUnused`) that lives in a base contract.
        file_fns = {}
        for _n, _i, _b, _h in contract_spans(code, src):
            for k, v in all_functions(_b).items():
                file_fns.setdefault(k, v)
        for name, inherits, body, header in contract_spans(code, src):
            # ── (7) a multi-op module rejects an op it does not implement ──
            if OP_DISPATCH.search(body) and not OP_REJECT.search(body):
                bad_ops.append((path.relative_to(ROOT), name))

            # ── (8) no raw self-balance payout ──
            if SELF_BAL_RAW_PAY.search(body):
                raw_pay.append((path.relative_to(ROOT), name, "<inline balanceOf(this) as a transfer amount>"))
            for m in SELF_BAL.finditer(body):
                var = m.group(1)
                after = body[m.end():]
                paid_raw = re.search(
                    r"(?:safeTransfer(?:From)?|\.transfer)\([^;]*?,\s*" + re.escape(var) + r"\s*\)", after
                )
                measured = re.search(
                    r"-\s*" + re.escape(var) + r"\b|\b" + re.escape(var) + r"\s*-|\b" + re.escape(var) + r"\s*[<>]=?|[<>]=?\s*" + re.escape(var) + r"\b",
                    after,
                )
                if paid_raw or not measured:
                    raw_pay.append((path.relative_to(ROOT), name, var))

            # ── (6) no venue value-IN call is handed a max sentinel ──
            for m in VALUE_IN_CALL.finditer(body):
                callee = m.group(1)
                if (name, callee) in REPAY_SENTINEL_EXEMPT:
                    continue
                args = arg_span(body, m.end() - 1)
                hit = SENTINEL.search(args)
                if hit:
                    sentinels.append((path.relative_to(ROOT), name, callee, hit.group(0)))

            # ── (5) every data-derived pull is width-checked, not truncated ──
            for m in PULL_NARROW.finditer(body):
                expr = m.group(1)
                if expr in NARROW_SAFE_EXPR:
                    continue
                if (name, expr) in NARROW_EXEMPT:
                    continue
                narrow.append((path.relative_to(ROOT), name, expr))

            # ── (2) every `makeOnBehalf` pins its dispatcher ──
            #
            # A maker module acts on a position under the maker's signature alone.
            # Settlement is its only legitimate caller, and on this seam that is one
            # comparison against `msg.sender` — no parameter, nothing to forget to
            # compare. Cheap to write, cheap to check, and the check is what keeps it
            # from being 40-odd independent chances to omit it.
            if MAKE_FN.search(body):
                makes += 1
                make_body = function_body(body, "makeOnBehalf")
                if not PIN_MAKE.search(make_body):
                    unpinned_make.append((path.relative_to(ROOT), name))
                # ── (3) a PRE-FUNDED make also pins the descriptor ──
                # The core sizes `forAmount` from the descriptor; a module that
                # funds from balance against a number the core did NOT size that
                # way is the F27/C-4 shape.
                # `_gatePreFundMake` is `requireSettlement(msg.sender) + requireLegRef`;
                # a module that does not inherit {PreFundModuleBase} (it needs no
                # Permit3 — NativeUnwrapModule) writes the same two checks inline.
                gated = "_gatePreFundMake(" in make_body or (
                    PIN_MAKE.search(make_body) and "PreFundGuard.requireLegRef(" in make_body
                )
                if not gated:
                    # ── (4) a PULL make must not be readable as a pre-fund blob ──
                    # Over what `makeOnBehalf` REACHES, not the whole contract: a
                    # module merged by grant also hosts `takeOnBehalf` /
                    # `takeForOnBehalf`, whose blobs have their own layouts, and the
                    # first `abi.decode` in the file may well belong to one of those.
                    # Scanning contract-wide read the wrong seam's map.
                    m = FIRST_FIELD.search(reachable_body(body, "makeOnBehalf")) or FIRST_FIELD.search(body)
                    # ⚠ FAIL CLOSED when no unsliced decode is visible. This used to
                    #   default to "address" — i.e. a module that reads word 0 some way
                    #   this regex cannot see (a `calldataload`, a `data[0:32]` slice, a
                    #   helper in a base contract) was silently assumed safe. No shipped
                    #   maker hits this today (verified 2026-09-11); a future one must
                    #   either open with a visible decode or take a WORD0_EXEMPT row.
                    first = m.group(1).split(",")[0].strip() if m else "<no unsliced abi.decode(data, …) reachable>"
                    if first not in SAFE_FIRST_FIELD and name not in WORD0_EXEMPT:
                        word0.append((path.relative_to(ROOT), name, first))
                # Over what `makeOnBehalf` can actually REACH, not the whole contract —
                # see {reachable_body}. A merged-by-grant module's pull `makeOnBehalf`
                # must not inherit its `takeForOnBehalf` sibling's floor.
                if PRE_FUNDED.search(reachable_body(body, "makeOnBehalf")) and not gated:
                    unpinned_prefund.append(
                        (path.relative_to(ROOT), name, "makeOnBehalf funds from balance without _gatePreFundMake")
                    )
            # ── (3) a PRE-FUNDED takeFor pins the forwarded spender ──
            #
            # `Permit3.takeFor` is PERMISSIONLESS and `approveTaker` lets a caller
            # name ITSELF spender, so without this one self-granted unit of taker
            # allowance moves the singleton's whole balance — F27/C-1, which was
            # live and PoC'd. The pull shape does not need it (the value comes out
            # of the user's own wallet), which is exactly why it must be checked
            # rather than assumed: the two shapes look identical at this seam.
            take_for_body = function_body(body, "takeForOnBehalf")
            if (
                TAKE_FOR.search(body)
                and PRE_FUNDED.search(reachable_body(body, "takeForOnBehalf"))
                and not PIN_FOR.search(take_for_body)
            ):
                unpinned_prefund.append(
                    (path.relative_to(ROOT), name, "takeForOnBehalf funds from balance without a spender pin")
                )

            # ── (9b) every literal `data` offset the code reads is in the header byte map ──
            #
            # A module's `data` blob is `abi.encode`d by an integrator against the
            # module's header comment — the SDK ships no builders, so the header IS
            # the encoder spec. Every `readAction(data, N)` / `readBalanceMode(data, N)`
            # / `requireFullFillFromData(data, N)` / `replay*(data, N)` / `data[N:M]`
            # in the code is a claim that word N means something; if the header says
            # otherwise, an honest encoder builds a blob the reader misparses. F29
            # finding 2: ExactlyRepayModule's header said `permit@160` while its fixed
            # branch read `totalAmount@160` and the permit at 192, so a permit
            # `deadline` became the slippage bound's denominator. This rule cannot
            # know what word N MEANS, but it can insist that the header mentions N
            # at all — the drift above would have failed it (`192` appeared nowhere).
            if header:
                mentioned = set(int(x) for x in re.findall(r"(?<![0-9A-Za-z_])(\d{2,3})(?![0-9])", header))
                used = set()
                for a, b in DATA_OFFSET_READ.findall(body):
                    used.update(int(x) for x in re.findall(r"(?<![A-Za-z0-9_])\d+", a or b))
                missing = sorted(n for n in used if n not in mentioned and n not in OFFSET_EXEMPT_VALUES)
                if missing and name not in OFFSET_EXEMPT:
                    header_drift.append((path.relative_to(ROOT), name, missing))

            # ── (9) a `Full`-mode leg carries the delivered bound (I-8) ──
            #
            # `requireFullFillFromData` marks a branch that withdraws the user's
            # WHOLE live position and splits it; on that branch `amount` is the
            # signed TOTAL, and without `requireDelivered(received, amount)` a
            # position short of it is silently topped up out of the MAKER'S WALLET
            # by `Core._payInputsToSolver`. The 2026-09-10 restoration reached 13
            # of 18 Full branches; the 2026-09-12 audit found the other five, and
            # the I-8b prose ("there `amount` IS a slice") that hid them was wrong
            # for exactly the branches that assert `amount == totalAmount`.
            for entry in ("takeOnBehalf", "takeForOnBehalf"):
                reach = reachable_body(body, entry)
                if "requireFullFillFromData(" in reach and "FullFillGuard.requireDelivered(" not in reach:
                    unbounded_full.append((path.relative_to(ROOT), name, entry))
                # 9, extended (L-CV2-1.v2): the plain `requireFullFill(` gate plus the
                # `min(received, amount)` forward is the same whole-item shape.
                elif (
                    "requireFullFill(" in reach
                    and CAP_FORWARD.search(reach)
                    and "FullFillGuard.requireDelivered(" not in reach
                ):
                    unbounded_full.append((path.relative_to(ROOT), name, entry + " (requireFullFill + min-forward)"))
            # 9, extended (L-CV2-1): a clamping venue's take seam carries the bound.
            if name in CLAMPING_VENUE_MODULES and TAKE.search(body):
                if not DELIVERY_BOUND.search(reachable_body(body, "takeOnBehalf")):
                    unbounded_full.append(
                        (path.relative_to(ROOT), name, "takeOnBehalf on a clamping venue: " + CLAMPING_VENUE_MODULES[name])
                    )
            # 9, per `op` branch (review 2026-10-06 M2): one bounded branch no longer
            # vouches for its siblings.
            if TAKE.search(body):
                branch_fns = dict(file_fns)
                branch_fns.update(all_functions(body))
                for label, reach in take_branches(branch_fns, "takeOnBehalf"):
                    if not forwards_measured_delta(reach) or carries_delivery_bound(reach):
                        continue
                    if (name, label) in VENUE_EXACT_BRANCHES:
                        continue
                    unbounded_branches.append((path.relative_to(ROOT), name, label))

            # ── (17) a unit-converting taker declares its proceeds asset ──
            if TAKE.search(body):
                detected = rate_scaled_venue_call(reachable_body(body, "takeOnBehalf"))
                row = UNIT_CONVERTING_TAKERS.get(name)
                if detected and row is None:
                    unit_split.append((path.relative_to(ROOT), name, "venue call takes a rate-scaled `amount` floor; add a UNIT_CONVERTING_TAKERS row naming both units"))
                elif row is not None:
                    if "IProceedsAsset" not in inherits or not PROCEEDS_FN.search(body):
                        unit_split.append((path.relative_to(ROOT), name, "does not implement IProceedsAsset.proceedsAsset (" + row[2] + ")"))
                    absent = [u for u in row[:2] if not re.search(r"(?<![A-Za-z])" + re.escape(u) + r"(?![A-Za-z])", header, re.IGNORECASE)]
                    if absent:
                        unit_split.append((path.relative_to(ROOT), name, "header does not name the conversion: missing unit(s) " + ", ".join(absent)))

            # ── (10) / (11) SETTLE modules ──
            sm = SETTLE_SIG.search(body)
            if sm:
                filler = sm.group(1)
                settle_reach = reachable_body(body, "settle")
                for pm in MEMBER_PULL.finditer(settle_reach):
                    args = [a.strip() for a in arg_span(settle_reach, pm.end() - 1).split(",")]
                    if args and args[0] == filler:
                        filler_pulls.append((path.relative_to(ROOT), name, "member transferFrom from `" + filler + "`"))
                for pm in LIB_PULL.finditer(settle_reach):
                    args = [a.strip() for a in arg_span(settle_reach, pm.end() - 1).split(",")]
                    if len(args) > 1 and args[1] == filler:
                        filler_pulls.append((path.relative_to(ROOT), name, "SafeTransferLib.safeTransferFrom from `" + filler + "`"))
                decoded = set()
                for dm in DATA_DECODE_UINTS.finditer(settle_reach):
                    for field in dm.group(1).split(","):
                        toks = field.split()
                        if len(toks) == 2 and toks[0].startswith("uint"):
                            decoded.add(toks[1])
                moves_constant = False
                for tm in TRANSFER_CALL.finditer(settle_reach):
                    args = [a.strip() for a in arg_span(settle_reach, tm.end() - 1).split(",")]
                    # The AMOUNT argument: 4th of an ERC-1155 `safeTransferFrom(from,
                    # to, id, amount, data)`, else the last (an ERC-721 `tokenId` is
                    # last too — indivisible, so it rightly needs the guard).
                    amt = args[3] if len(args) == 5 else (args[-1] if args else "")
                    if amt in decoded:
                        moves_constant = True
                if moves_constant and "FullFillGuard." not in settle_reach:
                    unscaled_settle.append((path.relative_to(ROOT), name))

            # ── (12) approval clear not behind an early return ──
            for fname, fbody in all_functions(body).items():
                for cm in APPROVE_CLEAR.finditer(fbody):
                    before = fbody[: cm.start()]
                    # the venue grant this clears: same token/venue opened earlier in the function
                    if "forceApprove(" not in before:
                        continue
                    last_open = before.rfind("forceApprove(")
                    if EARLY_RETURN.search(before[last_open:]):
                        clear_after_return.append((path.relative_to(ROOT), name, fname))

            # ── (14) every non-zero approval is cleared on the entrypoint's path ──
            # ── (15) ensureApproval only toward an allow-listed pinned spender ──
            if module_scope:
                own = all_functions(body)
                # The contract's own functions first, then helpers declared elsewhere
                # in the file (inherited bases).
                fns = dict(file_fns)
                fns.update(own)
                for fname, fbody in own.items():
                    sig = fbody[: fbody.find("{")] if "{" in fbody else fbody
                    if not re.search(r"\b(?:external|public)\b", sig):
                        continue
                    closure = _closure(fns, fname)
                    reach = "\n".join(fns[n] for n in closure)
                    clears = set()
                    opens = []
                    for g in closure:
                        gbody = fns[g]
                        gsig = gbody[: gbody.find("{")] if "{" in gbody else gbody
                        params = [x.split()[-1] for x in gsig[gsig.find("(") + 1 : gsig.find(")")].split(",") if x.split()]
                        for am in APPROVE_CALL.finditer(gbody):
                            if gbody[: am.start()].rstrip().endswith("function"):
                                continue
                            args = [a.strip() for a in arg_span(gbody, am.end() - 1).split(",")]
                            if len(args) != 3:
                                continue
                            spender = _last_ident(args[1])
                            if args[2] != "0":
                                opens.append(spender)
                                continue
                            clears.add(spender)
                            # A clear inside a helper that received the venue as a
                            # parameter clears whatever each call site passed there.
                            if spender in params:
                                idx = params.index(spender)
                                for cm in re.finditer(r"\b" + re.escape(g) + r"\s*\(", reach):
                                    cargs = [a.strip() for a in arg_span(reach, cm.end() - 1).split(",")]
                                    if len(cargs) > idx:
                                        clears.add(_last_ident(cargs[idx]))
                    for spender in opens:
                        if spender not in clears and (name, spender) not in APPROVE_EXEMPT:
                            row = (path.relative_to(ROOT), name, fname, spender)
                            if row not in uncleared_approvals:
                                uncleared_approvals.append(row)
                    for em in ENSURE_CALL.finditer(reach):
                        if reach[: em.start()].rstrip().endswith("function"):
                            continue
                        args = [a.strip() for a in arg_span(reach, em.end() - 1).split(",")]
                        spender = _last_ident(args[1]) if len(args) == 3 else "?"
                        if (name, spender) not in ENSURE_APPROVAL_OK:
                            row = (path.relative_to(ROOT), name, fname, spender)
                            if row not in standing_approvals:
                                standing_approvals.append(row)

            # ── (16) a TAKE-measured token is bound to the venue ──
            if module_scope:
                for entry in ("takeOnBehalf", "takeForOnBehalf"):
                    reach = reachable_body(body, entry)
                    if not reach:
                        continue
                    for a, b in SELF_BAL_TOKEN.findall(reach):
                        var = a or b
                        if (name, var) in MEASURED_TOKEN_EXEMPT or token_bound(var, reach, body):
                            continue
                        row = (path.relative_to(ROOT), name, entry, var)
                        if row not in unbound_tokens:
                            unbound_tokens.append(row)

            # ── (13) stale pre-fund MAKE header ──
            # Keyed on the pre-fund SHAPE, not the file name (L-CENSUS-6): a
            # `*PreFundModules.sol` glob missed ListaBrokerModule's pre-fund branch,
            # which lives in a non-PreFund file.
            if (
                ("_gatePreFundMake(" in body or "PreFundGuard.floorOf(" in body)
                and MAKE_FN.search(body)
                and not TAKE_FOR.search(body)
                and STALE_PREFUND_HEADER.search(header)
            ):
                stale_prefund.append((path.relative_to(ROOT), name))

            if not (TAKE.search(body) or TAKE_FOR.search(body)):
                continue
            scanned += 1
            both_fns = bool(TAKE.search(body) and TAKE_FOR.search(body))
            both_ifaces = "ITakerModule" in inherits and "ITakerForModule" in inherits
            if not (both_fns or both_ifaces):
                continue
            # Dual-shape is allowed, but only when each entrypoint pins its own half
            # of the data space so the two can never collide on `ref`.
            missing = []
            if not GUARD_FOR.search(take_for_body):
                missing.append("PreFundGuard.requireLegRef or requireFundingDescriptor in takeForOnBehalf")
            if not GUARD_TAKE.search(function_body(body, "takeOnBehalf")):
                missing.append("PreFundGuard.requirePlainTake in takeOnBehalf")
            if missing:
                offenders.append((path.relative_to(ROOT), name, missing))
            else:
                dual += 1

    if unpinned_make:
        print(f"{len(unpinned_make)} maker module(s) do NOT pin their dispatcher:\n", file=sys.stderr)
        for rel, name in unpinned_make:
            print(f"  {rel}: contract {name}", file=sys.stderr)
        print(
            "\n`makeOnBehalf` is dispatched by Settlement DIRECTLY, so the caller pin is\n"
            "`msg.sender == settlement` — one comparison, asserted by the EVM. Without it\n"
            "anyone can drive the module against any position the maker has approved it for.",
            file=sys.stderr,
        )
        return 1

    if unpinned_prefund:
        print(f"{len(unpinned_prefund)} pre-funded entrypoint(s) are UNPINNED:\n", file=sys.stderr)
        for rel, name, why in unpinned_prefund:
            print(f"  {rel}: contract {name}\n      {why}", file=sys.stderr)
        print(
            "\nA module that spends its OWN balance is only as safe as the number it is\n"
            "handed and the caller that hands it over. On MAKE that is `_gatePreFundMake`;\n"
            "on TAKE_FOR it is requireSettlement(spender, ...), because\n"
            "`Permit3.takeFor` is permissionless and `approveTaker` lets a caller name\n"
            "itself spender (F27/C-1).",
            file=sys.stderr,
        )
        return 1

    if header_drift:
        print(f"{len(header_drift)} module(s) read a `data` offset their header byte map never mentions:\n", file=sys.stderr)
        for rel, name, missing in header_drift:
            print(f"  {rel}: contract {name}\n      offsets read but undocumented: {missing}", file=sys.stderr)
        print(
            "\nThe header comment above a module is the ENCODER SPEC for its `data` blob (the SDK\n"
            "ships no builders). Every literal offset the code reads — `readAction(data, N)`,\n"
            "`requireFullFillFromData(data, N)`, `replay*(data, N)`, `data[N:M]` — must appear\n"
            "in that header as the byte it names. F29 finding 2 was a header that placed the\n"
            "permit at the offset the code read as `totalAmount`. Document the offset (e.g.\n"
            "`total@160`, `permit@192`) or, for an offset that is genuinely internal, add the\n"
            "contract to OFFSET_EXEMPT with the reason.",
            file=sys.stderr,
        )
        return 1

    if unbounded_full:
        print(f"{len(unbounded_full)} `Full`-mode leg(s) lack the delivered bound (I-8):\n", file=sys.stderr)
        for rel, name, entry in unbounded_full:
            print(f"  {rel}: contract {name} ({entry})", file=sys.stderr)
        print(
            "\nA branch gated by `FullFillGuard.requireFullFillFromData` withdraws the WHOLE\n"
            "live position and forwards `min(received, amount)`. There `amount` is the signed\n"
            "TOTAL, so `FullFillGuard.requireDelivered(received, amount)` is safe — and\n"
            "without it a position short of the total (partial liquidation, a prior fill)\n"
            "delivers less and `Core._payInputsToSolver` bills the shortfall to the MAKER'S\n"
            "WALLET. Add the bound right after `received` is measured.",
            file=sys.stderr,
        )
        return 1

    if unbounded_branches:
        print(f"{len(unbounded_branches)} take branch(es) forward a measured delta without the delivered bound:\n", file=sys.stderr)
        for rel, name, label in unbounded_branches:
            print(f"  {rel}: contract {name} (op branch `{label}`)", file=sys.stderr)
        print(
            "\nRule 9 per `op` branch (review 2026-10-06 M2). This branch measures what the\n"
            "venue delivered and forwards `min(received, amount)` — so a short delivery is\n"
            "forwarded short and {Core._payInputsToSolver} bills the gap to the MAKER'S\n"
            "WALLET. A bounded SIBLING branch does not cover it. Add\n"
            "`FullFillGuard.requireDelivered(received, amount)` after the measurement, or —\n"
            "only if the venue call is exact-or-revert — add (contract, branch) to\n"
            "VENUE_EXACT_BRANCHES with the venue code that makes it so.",
            file=sys.stderr,
        )
        return 1

    if unit_split:
        print(f"{len(unit_split)} unit-converting taker module(s) are not declared:\n", file=sys.stderr)
        for rel, name, why in unit_split:
            print(f"  {rel}: contract {name}\n      {why}", file=sys.stderr)
        print(
            "\nRule 17 (review 2026-10-06 M3). The core prices the leg in the PROCEEDS token;\n"
            "this module's `amount` is in another unit. Implement `IProceedsAsset` so the\n"
            "lens preflight can see the proceeds token, and name both units (the row in\n"
            "UNIT_CONVERTING_TAKERS) in the contract header, so the maker signing the\n"
            "conversion floor knows it must cover the leg's `owed`.",
            file=sys.stderr,
        )
        return 1

    if filler_pulls:
        print(f"{len(filler_pulls)} SETTLE module(s) pull FROM the filler (X-SPEC-1):\n", file=sys.stderr)
        for rel, name, why in filler_pulls:
            print(f"  {rel}: contract {name}\n      {why}", file=sys.stderr)
        print(
            "\n`settle` receives the filler so the module can route the MAKER's asset TO it.\n"
            "Pulling from the filler under its standing approval lets any maker sign an order\n"
            "naming this module and an asset the filler owns, and take it. A purchase belongs\n"
            "on the fungible legs plus a maker-side invariant.",
            file=sys.stderr,
        )
        return 1

    if unscaled_settle:
        print(f"{len(unscaled_settle)} SETTLE module(s) move an unscaled data amount without FullFillGuard:\n", file=sys.stderr)
        for rel, name in unscaled_settle:
            print(f"  {rel}: contract {name}", file=sys.stderr)
        print(
            "\nThe core pro-rates `amount`; a constant decoded from `data` moves whole on every\n"
            "slice. Gate the item whole-fill with `FullFillGuard` (X-ARITH-3).",
            file=sys.stderr,
        )
        return 1

    if clear_after_return:
        print(f"{len(clear_after_return)} approval clear(s) sit behind an early return:\n", file=sys.stderr)
        for rel, name, fname in clear_after_return:
            print(f"  {rel}: contract {name}.{fname}", file=sys.stderr)
        print(
            "\nAn `if (...) return;` between `forceApprove(token, venue, X)` and its\n"
            "`forceApprove(token, venue, 0)` skips the clear exactly when the venue consumed\n"
            "everything, leaving a standing grant to an order-decoded venue (X-STATIC-1.v1).\n"
            "Clear the approval before the early return.",
            file=sys.stderr,
        )
        return 1

    if stale_prefund:
        print(f"{len(stale_prefund)} pre-fund MAKE module header(s) describe the retired TAKE_FOR shape:\n", file=sys.stderr)
        for rel, name in stale_prefund:
            print(f"  {rel}: contract {name}", file=sys.stderr)
        print(
            "\nThe one-sided pre-fund modules are PUSH-funded MAKE items: Settlement delivers\n"
            "the funding leg to the module, which spends it. There is no TAKE_FOR item and no\n"
            "taker allowance — describe the pre-funded MAKE shape (L-LRG-4c).",
            file=sys.stderr,
        )
        return 1

    if uncleared_approvals:
        print(f"{len(uncleared_approvals)} non-zero approval(s) are never cleared on the entrypoint's path:\n", file=sys.stderr)
        for rel, name, fname, spender in uncleared_approvals:
            print(f"  {rel}: contract {name}.{fname} -> spender `{spender}`", file=sys.stderr)
        print(
            "\nA module singleton must not leave a venue approval standing: the next caller's\n"
            "venue (often order-decoded) inherits a claim on whatever the module holds\n"
            "(L-LIB-1 / L-CENSUS-7). Add `forceApprove(token, spender, 0)` after the venue\n"
            "call on every path, or add (contract, spender) to APPROVE_EXEMPT with the reason\n"
            "the venue provably consumes the whole approval in the same call.",
            file=sys.stderr,
        )
        return 1

    if standing_approvals:
        print(f"{len(standing_approvals)} `ensureApproval` (standing max approval) site(s) outside the allow-list:\n", file=sys.stderr)
        for rel, name, fname, spender in standing_approvals:
            print(f"  {rel}: contract {name}.{fname} -> spender `{spender}`", file=sys.stderr)
        print(
            "\n`ensureApproval` leaves `type(uint256).max` standing. It is safe only toward a\n"
            "pinned immutable that can pull solely from its own caller. Use a scoped\n"
            "`forceApprove(…, amount)` + clear, or add (contract, spender) to\n"
            "ENSURE_APPROVAL_OK with that reason.",
            file=sys.stderr,
        )
        return 1

    if unbound_tokens:
        print(f"{len(unbound_tokens)} TAKE-measured token(s) are not bound to the venue:\n", file=sys.stderr)
        for rel, name, entry, var in unbound_tokens:
            print(f"  {rel}: contract {name}.{entry} measures `{var}`", file=sys.stderr)
        print(
            "\nA take seam that measures a `data`-named token the venue does not pay out\n"
            "measures 0 and strands the real proceeds (L-CV2-4 / G-BYTE_MAP-7). Derive the\n"
            "token from the venue, compare it with a revert, or add (contract, var) to\n"
            "MEASURED_TOKEN_EXEMPT with the reason it is bound.",
            file=sys.stderr,
        )
        return 1

    if sentinels:
        print(f"{len(sentinels)} venue value-IN call(s) handed a max sentinel:\n", file=sys.stderr)
        for rel, name, callee, tok in sentinels:
            print(f"  {rel}: contract {name}\n      `{callee}(... {tok} ...)`", file=sys.stderr)
        print(
            "\nI-15, the repay mirror of I-10. A venue resolves a max sentinel against ONE of\n"
            "two actors, and the call site cannot tell you which: against `onBehalfOf`'s debt\n"
            "(aave/euler/compound-v2 — merely redundant with our own clamp), or against the\n"
            "CALLER'S BALANCE (comet's `supplyTo(dst, asset, max)` does a `doTransferIn` of\n"
            "the MODULE's whole balance of `asset`). On a shared singleton the second is a\n"
            "silent cross-order fund transfer, not a revert.\n\n"
            "Pass a clamped local (`toRepay`) or the core-sized `amount`/`forAmount`. For\n"
            "\"repay everything\", use the venue's dedicated entrypoint that names the actor\n"
            "and takes no amount (`repayAll(onBehalfOf)`, `repayLoanFull(bidId)`). If the\n"
            "sentinel really does resolve against the USER, add (contract, callee) to\n"
            "REPAY_SENTINEL_EXEMPT with that reason.",
            file=sys.stderr,
        )
        return 1

    if narrow:
        print(f"{len(narrow)} data-derived pull(s) truncate to uint160 instead of Narrow160:\n", file=sys.stderr)
        for rel, name, expr in narrow:
            print(f"  {rel}: contract {name}\n      `permit3.transferFrom(..., uint160({expr}))`", file=sys.stderr)
        print(
            "\nPermit3's book is uint160. `uint160(X)` on a DATA-DERIVED amount wraps silently\n"
            "when X exceeds 2^160, so the module pulls `X mod 2^160` while a paired\n"
            "`forceApprove(token, venue, X)` approves the full X to an order-decoded venue —\n"
            "the F-2 drain. Use `Narrow160.to160(X)` (reverts on overflow), or add\n"
            "(contract, expr) to NARROW_EXEMPT with the reason X cannot exceed 2^160.",
            file=sys.stderr,
        )
        return 1

    if word0:
        print(f"{len(word0)} pull-MAKE module(s) may collide with the pre-fund data space:\n", file=sys.stderr)
        for rel, name, first in word0:
            print(f"  {rel}: contract {name}\n      `data` word 0 decodes as `{first}`, not `address`", file=sys.stderr)
        print(
            "\n`Base._runItem` classifies a MAKE item as PRE-FUNDED by testing word 0 of\n"
            "`item.data` for `>> 253 == 5`. An `address` is structurally below 2^160 and can\n"
            "never reach it; a `bytes32` id or hash reaches it 1 time in 8, and the settler\n"
            "then sizes the item from the funding descriptor instead of from `item.amount`.\n"
            "Either open the blob with an address / a dynamic struct, or add the contract to\n"
            "WORD0_EXEMPT with the reason its word 0 is bounded.",
            file=sys.stderr,
        )
        return 1

    if offenders:
        print(f"{len(offenders)} contract(s) implement BOTH taker shapes UNGUARDED:\n", file=sys.stderr)
        for rel, name, missing in offenders:
            print(f"  {rel}: contract {name}", file=sys.stderr)
            for m in missing:
                print(f"      missing {m}", file=sys.stderr)
        print(
            "\nThe taker book keys on (user, spender, module, ref) and cannot tell the two\n"
            "dispatches apart, so one approveTaker would authorise either. A dual-shape\n"
            "contract must make the two data spaces disjoint at word 0: add the guards\n"
            "above, or split the contract.",
            file=sys.stderr,
        )
        return 1

    if raw_pay:
        print(f"{len(raw_pay)} self-balance read(s) are paid out RAW or never measured:\n", file=sys.stderr)
        for rel, name, var in raw_pay:
            print(f"  {rel}: contract {name}\n      `{var}`", file=sys.stderr)
        print(
            "\nA module's own balance is SHARED across every fill that transits it. Paying\n"
            "it out raw hands the next caller whatever the last one stranded (H-3, F-3) —\n"
            "and it is the one shape an interleaved call could exploit, which is why the\n"
            "module-level reentrancy guards could be dropped: every payout is a same-call\n"
            "delta. Measure `bal - floor` / `received - snapshot`, cap at `amount`, and pay\n"
            "THAT.",
            file=sys.stderr,
        )
        return 1

    if bad_ops:
        print(f"{len(bad_ops)} multi-op module(s) do not reject an unknown op:\n", file=sys.stderr)
        for rel, name in bad_ops:
            print(f"  {rel}: contract {name}", file=sys.stderr)
        print(
            "\nOps share a contract so a maker hands over ONE standing grant. That is sound\n"
            "only because the op lives inside `data`, hence inside `ref = keccak256(data)`,\n"
            "so a grant signed for one op cannot be replayed as another. A dispatcher with\n"
            "no reject branch breaks exactly that: every unknown op falls through to the\n"
            "last one, and the module runs an op the grant did not name. Add a final\n"
            "`else revert BadOp(op);` — and a `test_*_revertsOnUnknownOp` to prove it is\n"
            "reachable.",
            file=sys.stderr,
        )
        return 1

    note = f"; {dual} dual-shape, each with both data-space guards" if dual else ""
    print(f"{scanned} taker contract(s) scanned{note}")
    print(f"{makes} maker contract(s) scanned; all pin their dispatcher")
    return 0


if __name__ == "__main__":
    sys.exit(main())
