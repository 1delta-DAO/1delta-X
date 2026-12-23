// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PackedEncode} from "@coretest/shared/PackedEncode.sol";
import {MockSettlementBase} from "@coretest/shared/MockSettlementBase.t.sol";

import {Order, Item, ItemOp, LegOut, Validator} from "@core/settlement/Structs.sol";
import {IMakerModule} from "@core/interfaces/IMakerModule.sol";

import {MinBalanceInvariant} from "@validators/MinBalanceInvariant.sol";
import {InvariantReceiptGuard} from "@validators/InvariantReceiptGuard.sol";

/// @dev A MAKE module that does nothing; only its ADDRESS matters here.
contract ReceiptLegNoopMaker is IMakerModule {
    function makeOnBehalf(address, uint256, bytes calldata) external override {}
}

/// @title ReceiptLegGuardTest
/// @notice 2026-12 external report: the invariant-receipt named-filler rule
///         ({InvariantReceiptGuard}, audit 2026-09-30 VAL-1) tested `legsOut` for
///         EMPTINESS, so a zero-amount leg, or a non-zero leg paying only a third
///         party (a 1-wei fee), lifted it while the maker still received nothing —
///         an open filler collected the whole payment against an end state the
///         maker had reached some other way. The rule now asks for a RECEIPT leg
///         ({ReceiptLegs}).
contract ReceiptLegGuardTest is MockSettlementBase {
    uint256 constant PAY = 1_000e18;
    uint256 constant WANT = 5e18;
    address constant FEE = address(0xFEE);

    MinBalanceInvariant inv;
    address named = makeAddr("named");

    function setUp() public override {
        super.setUp();
        inv = new MinBalanceInvariant();
    }

    /// @dev "Pay PAY tA; receipt = `account` holds >= WANT tB afterwards."
    function _purchase(uint256 nonce, address account, bytes memory legsOut) internal view returns (Order memory o) {
        o = _blank(nonce);
        o.legsIn = _legsIn1(address(tA), PAY);
        Validator[] memory vs = new Validator[](1);
        vs[0] = Validator({target: address(inv), data: abi.encode(address(tB), account, WANT)});
        o.invariants = PackedEncode.validators(vs);
        o.legsOut = legsOut;
    }

    function _arm(address account) internal {
        tA.mint(maker, PAY);
        _makerApprove(address(settlement), address(tA), PAY);
        tB.mint(account, WANT); // the end state is ALREADY true: nothing needs delivering
        tB.mint(solver, 1e18);
        _solverApprove(address(settlement), address(tB), 1e18);
    }

    function _expectRefused(Order memory o) internal {
        bytes memory sig = _sign(o);
        vm.prank(solver);
        // The guard reverts inside the invariant's staticcall; the settler surfaces
        // that as its own invariant failure or bubbles it — either way nothing moves.
        vm.expectRevert();
        settlement.fill(o, sig, PAY);
        assertEq(tA.balanceOf(solver), 0, "the open filler collected nothing");
        assertEq(tA.balanceOf(maker), PAY, "maker's payment untouched");
    }

    // ── the two reported shapes, end to end ──

    function test_feeOnlyLeg_doesNotLiftNamedFillerRule() public {
        _arm(maker);
        _expectRefused(_purchase(1, maker, PackedEncode.oneLegOut(address(tB), 1, 0, FEE)));
    }

    function test_zeroAmountLeg_doesNotLiftNamedFillerRule() public {
        _arm(maker);
        _expectRefused(_purchase(2, maker, PackedEncode.oneLegOut(address(tB), 0, 0, address(0))));
    }

    /// @dev A zero leg to the maker beside a real fee leg is still no receipt.
    function test_zeroMakerLegPlusFeeLeg_doesNotLift() public {
        _arm(maker);
        LegOut[] memory legs = new LegOut[](2);
        legs[0] = LegOut({token: address(tB), start: 0, end: 0, recipient: address(0)});
        legs[1] = LegOut({token: address(tB), start: 1, end: 0, recipient: FEE});
        _expectRefused(_purchase(3, maker, PackedEncode.legsOut(legs)));
    }

    /// @dev The named filler still fills the fee-only shape.
    function test_feeOnlyLeg_namedFillerStillFills() public {
        _arm(maker);
        Order memory o = _purchase(4, maker, PackedEncode.oneLegOut(address(tB), 1, 0, FEE));
        o.exclusiveFiller = solver;
        bytes memory sig = _sign(o);
        vm.prank(solver);
        settlement.fill(o, sig, PAY);
        assertEq(tA.balanceOf(solver), PAY, "named filler paid");
        assertEq(tB.balanceOf(FEE), 1, "fee leg delivered");
    }

    // ── what still counts as a receipt (no regression for open fillers) ──

    function test_makerLeg_openFillerUnaffected() public {
        _arm(maker);
        LegOut[] memory legs = new LegOut[](2);
        legs[0] = LegOut({token: address(tB), start: 1, end: 0, recipient: FEE});
        legs[1] = LegOut({token: address(tB), start: 1e17, end: 0, recipient: maker});
        Order memory o = _purchase(5, maker, PackedEncode.legsOut(legs));
        bytes memory sig = _sign(o);
        vm.prank(solver);
        settlement.fill(o, sig, PAY);
        assertEq(tB.balanceOf(maker), WANT + 1e17, "maker leg delivered");
    }

    /// @dev A leg delivered to the account the invariant itself watches is that
    ///      invariant's receipt, even though it is not the maker.
    function test_watchedAccountLeg_isReceipt() public {
        address cold = makeAddr("cold");
        _arm(cold);
        Order memory o = _purchase(6, cold, PackedEncode.oneLegOut(address(tB), 1e17, 0, cold));
        assertTrue(inv.validate(o, solver, abi.encode(address(tB), cold, WANT), ""));
        // ... but a leg to an account the invariant does NOT watch is not.
        Order memory other = _purchase(7, maker, PackedEncode.oneLegOut(address(tB), 1e17, 0, cold));
        vm.expectRevert(InvariantReceiptGuard.ReceiptNeedsNamedFiller.selector);
        inv.validate(other, solver, abi.encode(address(tB), maker, WANT), "");
    }

    /// @dev A pre-funded MAKE leg is delivered to its module, which credits the
    ///      maker's position: a receipt. The same leg with no item running that
    ///      module is a payment to a stranger.
    function test_positionModuleLeg_isReceipt_onlyWithItsItem() public {
        address module = address(new ReceiptLegNoopMaker());
        tB.mint(maker, WANT); // the balance floor itself holds throughout
        bytes memory data = abi.encode(address(tB), maker, WANT);
        Order memory o = _purchase(8, maker, PackedEncode.oneLegOut(address(tB), 1e17, 0, module));
        vm.expectRevert(InvariantReceiptGuard.ReceiptNeedsNamedFiller.selector);
        inv.validate(o, solver, data, "");

        Item[] memory its = new Item[](1);
        its[0] = Item({op: ItemOp.MAKE, module: module, amount: 1e17, recipient: address(0), data: ""});
        o.items = PackedEncode.items(its);
        assertTrue(inv.validate(o, solver, data, ""), "module leg + its MAKE item: receipt");

        // A SETTLE item moves the maker's asset OUT; its module is no receipt address.
        its[0].op = ItemOp.SETTLE;
        o.items = PackedEncode.items(its);
        vm.expectRevert(InvariantReceiptGuard.ReceiptNeedsNamedFiller.selector);
        inv.validate(o, solver, data, "");
    }
}
