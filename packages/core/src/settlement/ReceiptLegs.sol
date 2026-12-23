// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Order, ItemOp} from "./Structs.sol";
import {PackedArrays} from "./PackedArrays.sol";

/// @title ReceiptLegs
/// @notice The one definition of "this order signs an output leg that is the MAKER'S
///         RECEIPT" — shared by {InvariantReceiptGuard} (on-chain, the shipped
///         invariants) and {SettlementLensChecks} (advisory), and mirrored by the
///         SDK's `assertInvariantConsideration`.
///
///  Why "has an output leg" is not the test
///  ───────────────────────────────────────
///  The named-filler rule for invariant-receipt orders (audit 2026-09-30 VAL-1) was
///  first keyed on `legsOut` being EMPTY. Two shapes have a leg and still deliver
///  the maker nothing (2026-12 external report):
///
///    • a ZERO-AMOUNT leg (`start == 0` prices to 0 on either side);
///    • a FEE-ONLY leg — non-zero, but addressed to a third party (a relayer or
///      order-sourcing fee is exactly this shape, and is added mechanically).
///
///  Either one lifted the rule, so an open filler could again collect the maker's
///  payment against an end state the maker reached some other way.
///
///  The rule
///  ────────
///  A leg is a receipt iff its `start` is non-zero AND it is addressed to
///    • the maker (`recipient` 0 or the maker itself), or
///    • `beneficiary` — the account the calling invariant watches, when that is not
///      the maker (pass 0 for none), or
///    • the module of one of the order's own position items (`MAKE` / `TAKE` /
///      `TAKE_FOR`): a pre-funded MAKE leg is delivered to its module, which
///      credits the maker's position.
///
///  It says nothing about whether the amount is ADEQUATE — a maker who signs a
///  1-wei leg to themselves has priced the order at 1 wei.
///
/// @dev Internal-only, never linked. Not used by Settlement itself (which has no
///      bytecode to spare for the item walk; see {SettlementBase._runInvariants}).
library ReceiptLegs {
    function has(Order calldata order, address beneficiary) internal pure returns (bool) {
        uint256 n = PackedArrays.validateFixed(order.legsOut, PackedArrays.LEG_OUT_STRIDE);
        address maker = order.maker;
        for (uint256 j; j < n; ++j) {
            (, uint256 start,, address to) = PackedArrays.legOut(order.legsOut, j);
            if (start == 0) continue;
            if (to == address(0) || to == maker || to == beneficiary || _isPositionModule(order, to)) return true;
        }
        return false;
    }

    function _isPositionModule(Order calldata order, address to) private pure returns (bool) {
        uint256 nItems = PackedArrays.validateRecords(order.items, PackedArrays.ITEM_HEAD);
        uint256 cur = PackedArrays.recordsStart();
        for (uint256 i; i < nItems; ++i) {
            (uint256 op, address module,,,, uint256 nxt) = PackedArrays.itemAt(order.items, cur);
            if (op != uint256(ItemOp.SETTLE) && module == to) return true;
            cur = nxt;
        }
        return false;
    }
}
