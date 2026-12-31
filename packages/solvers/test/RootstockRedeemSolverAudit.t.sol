// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PackedEncode} from "@coretest/shared/PackedEncode.sol";

import {IERC20} from "forge-std/interfaces/IERC20.sol";

import {Order, Item, ItemOp} from "@core/settlement/Settlement.sol";
import {
    RootstockRedeemSolver,
    FillLeg,
    MakerPermit,
    MocOp,
    RedeemSwapLeg
} from "@solvers/inventory/RootstockRedeemSolver.sol";

import {IMocQueue} from "../../modules/redeem/usdrif/src/interfaces/IMoc.sol";
import {ISwapRouter02V2, RootstockRedeemSolverTest} from "./RootstockRedeemSolver.t.sol";
import {AuditGuardKickerModule, AuditQueueHookToken, AuditQueueOffsetVenue} from "./shared/MocQueueMocks.sol";

/// @dev A whitelisted venue that is ALSO an operator and calls back into the solver from
///      inside its own swap: only the storage lock stands in its way.
contract ReenteringVenue {
    function reenter(RootstockRedeemSolver solver, address[] calldata tokens) external {
        solver.sweepToFunder(tokens);
    }
}

/// @title RootstockRedeemSolverAuditTest
/// @notice The 2026-09-30 audit findings on the inventory solver v1 (RIF-1, RIF-2, RIF-4)
///         held against v2 ({RootstockRedeemSolver}, the live one), plus the swap-funded
///         kind and the lock, which v2's own suite did not drive.
contract RootstockRedeemSolverAuditTest is RootstockRedeemSolverTest {
    address internal constant WRBTC = 0x542fDA317318eBF1d3DEAf76E0b632741A7e677d;
    uint256 internal constant DELTA_VERIFY = uint256(1) << 104;

    address internal attacker = makeAddr("attacker");

    /// @dev Queue a redemption of the FUNDER's USDRIF. MoC pays its RIF — or, when
    ///      `qACmin` cannot be met, refunds the USDRIF — to the solver, and anyone may run
    ///      the queue from the next block on.
    function _queueOwnRedemption(uint256 usdrifAmount, uint256 qACmin) internal returns (uint256 opId) {
        vm.prank(operator);
        (, opId) = inv.fill{value: fee}(
            new FillLeg[](0), new MakerPermit[](0), MocOp(1, usdrifAmount, qACmin, usdrifAmount)
        );
        // Executable at queuedBlk + 1; roll without warping so MoC's oracle stays fresh.
        vm.roll(block.number + 2);
    }

    function _divertingVenue() internal returns (AuditQueueOffsetVenue venue) {
        venue = new AuditQueueOffsetVenue(MOC_GUARD, RIF);
        inv.setAggregator(address(venue), true);
    }

    function _swapWrbtc(uint256 usd6) internal view returns (RedeemSwapLeg memory) {
        return RedeemSwapLeg(
            SWAP_ROUTER_02,
            USDT0,
            usd6,
            abi.encodeCall(
                ISwapRouter02V2.exactInputSingle,
                (ISwapRouter02V2.ExactInputSingleParams(USDT0, WRBTC, 3000, address(inv), usd6, 0, 0))
            )
        );
    }

    /// @dev A 100 USDRIF → WRBTC sell paid by swapping 99 of the funder's USD₮0.
    function _swapFundedLeg(uint256 nonce, uint256 wrbtcOut) internal returns (FillLeg memory f) {
        inv.setupTokenApproval(WRBTC);
        _fund(maker, USDRIF, 100e18);
        f = _leg(_order(maker, nonce, USDRIF, 100e18, WRBTC, wrbtcOut), makerPk, 100e18, 99e6);
        f.kind = 1;
        f.swap = _swapWrbtc(99e6);
    }

    // ═══════════════════════════ RIF-1 / RIF-2: the venue call ═══════════════════════════

    /// RIF-1 on kind 1: the venue takes the RIF drawn for the swap and lets the queue pay
    /// the solver its own redemption RIF, which would net the measured spend to zero.
    function test_audit_RIF_1_swapFundedSpendOffsetByQueueDelivery_reverts() public {
        uint256 opId = _queueOwnRedemption(1_000e18, 0);
        AuditQueueOffsetVenue venue = _divertingVenue();

        _fund(maker, USDRIF, 100e18);
        FillLeg memory f = _leg(_order(maker, 201, USDRIF, 100e18, USDT0, 1e6), makerPk, 100e18, 1_000e18);
        f.kind = 1;
        f.swap = RedeemSwapLeg(
            address(venue),
            RIF,
            1_000e18,
            abi.encodeCall(AuditQueueOffsetVenue.divert, (RIF, 1_000e18, address(inv), attacker))
        );
        FillLeg[] memory fs = _one(f);

        vm.prank(operator);
        vm.expectRevert(RootstockRedeemSolver.QueueMovedDuringMeasurement.selector);
        inv.fill(fs, _noPermits(), _noOp());

        assertEq(IERC20(RIF).balanceOf(attacker), 0, "no RIF left");
        assertLe(IMocQueue(MOC_QUEUE).firstOperId(), opId, "the redemption is still queued");
    }

    /// RIF-2 on kind 2: a deliberately failing redemption refunds USDRIF inside the swap of
    /// the maker's USD₮0 and would count as the swap's proceeds.
    function test_audit_RIF_2_swapProceedsInflatedByFailedOpRefund_reverts() public {
        _queueOwnRedemption(1_000e18, 1e30); // unmeetable floor: the op fails and refunds
        AuditQueueOffsetVenue venue = _divertingVenue();

        uint256 rifOut = _rifFor(100e6, 150);
        _fund(maker, USDT0, 100e6);
        FillLeg memory f = _leg(_order(maker, 202, USDT0, 100e6, RIF, rifOut), makerPk, 100e6, rifOut);
        f.kind = 2;
        f.swap = RedeemSwapLeg(
            address(venue),
            USDT0,
            0,
            abi.encodeCall(AuditQueueOffsetVenue.divert, (USDT0, 100e6, address(inv), attacker))
        );
        FillLeg[] memory fs = _one(f);

        vm.prank(operator);
        vm.expectRevert(RootstockRedeemSolver.QueueMovedDuringMeasurement.selector);
        inv.fill(fs, _noPermits(), _noOp());

        assertEq(IERC20(USDT0).balanceOf(attacker), 0, "no USDT0 left for the refunded escrow");
        assertEq(IERC20(RIF).balanceOf(maker), 0, "the fill was undone with it");
    }

    /// The bracket costs honest swaps nothing: a redemption queued but not executed inside
    /// the call leaves a real SwapRouter02 fill alone.
    function test_audit_RIF_1_honestSwapWithQueuedOpStillWorks() public {
        uint256 opId = _queueOwnRedemption(1_000e18, 0);
        FillLeg[] memory fs = _one(_swapFundedLeg(203, 1e12));
        vm.prank(operator);
        inv.fill(fs, _noPermits(), _noOp());
        assertEq(IERC20(WRBTC).balanceOf(maker), 1e12, "filled");
        assertLe(IMocQueue(MOC_QUEUE).firstOperId(), opId, "queue untouched");
    }

    // ═══════════════════════════ RIF-2: the settlement call ═══════════════════════════

    /// RIF-2, the PoC shape: a MAKE item whose module runs the queue mid-fill. Item-bearing
    /// orders are refused before anything moves.
    function test_audit_RIF_2_itemOrderCannotTriggerQueueRefundInsideFill() public {
        _queueOwnRedemption(2_000e18, 1e30);
        Item[] memory items = new Item[](1);
        items[0] = Item({
            op: ItemOp.MAKE,
            module: address(new AuditGuardKickerModule(MOC_GUARD)),
            amount: 1,
            recipient: address(0),
            data: ""
        });
        Order memory rug = _order(maker, 204, USDRIF, 1, USDT0, 10_000e6);
        rug.items = PackedEncode.items(items);
        FillLeg[] memory fs = _one(_leg(rug, makerPk, 1, 10_000e6));
        uint256 treasury = IERC20(USDT0).balanceOf(funder);

        vm.prank(operator);
        vm.expectRevert(RootstockRedeemSolver.UnsupportedFillShape.selector);
        inv.fill(fs, _noPermits(), _noOp());

        assertEq(IERC20(USDT0).balanceOf(funder), treasury, "treasury intact");
    }

    /// RIF-2 defence in depth: with NO item, a hook on the received token that runs the
    /// queue makes the measurement non-exclusive, so the fill is refused.
    function test_audit_RIF_2_fillRefusedWhenQueueMovesInsideIt() public {
        _queueOwnRedemption(1_000e18, 1e30);
        AuditQueueHookToken hook = new AuditQueueHookToken(MOC_GUARD);
        inv.setFillRoute(USDT0, address(hook), 1e30);
        hook.mint(maker, 100e18);
        vm.startPrank(maker);
        hook.approve(address(permit3), type(uint256).max);
        permit3.approveToken(address(settlement), address(hook), type(uint160).max, 0);
        vm.stopPrank();
        hook.arm(true);
        FillLeg[] memory fs = _one(_leg(_order(maker, 205, address(hook), 100e18, USDT0, 99e6), makerPk, 100e18, 99e6));

        vm.prank(operator);
        vm.expectRevert(RootstockRedeemSolver.QueueMovedDuringMeasurement.selector);
        inv.fill(fs, _noPermits(), _noOp());
    }

    // ═══════════════════════════ RIF-4: delta-verify ═══════════════════════════

    /// RIF-4: a delta-verify order naming the solver is delivered by its own callback,
    /// measured and capped exactly like a pull.
    function test_audit_RIF_4_deltaVerifyOrderNamingTheSolverFills() public {
        Order memory o = _order(maker, 206, USDRIF, 100e18, USDT0, 99e6);
        o.timing |= DELTA_VERIFY;
        o.exclusiveFiller = address(inv);
        _fund(maker, USDRIF, 100e18);
        FillLeg[] memory fs = _one(_leg(o, makerPk, 100e18, 99e6));
        uint256 treasury = IERC20(USDT0).balanceOf(funder);

        vm.prank(operator);
        (uint256[][] memory paid,) = inv.fill(fs, _noPermits(), _noOp());

        assertEq(paid[0][0], 99e6, "priced amount delivered");
        assertEq(IERC20(USDT0).balanceOf(maker), 99e6, "maker received USDT0");
        assertEq(IERC20(USDT0).balanceOf(funder), treasury - 99e6, "drawn by exactly the leg");
        (, uint96 used,) = inv.outflowBudget(USDT0);
        assertEq(used, 99e6, "the callback delivery is charged to the window like a pull");
        _assertEmpty();
    }

    /// RIF-4: the delivery callback is not a payout primitive — only the executor, only
    /// while a fill this contract started is in flight.
    function test_audit_RIF_4_deliveryCallbackIsGated() public {
        uint256[] memory amts = new uint256[](1);
        amts[0] = 1_000e6;
        address[] memory to = new address[](1);
        to[0] = attacker;
        bytes memory data = abi.encode(USDT0, to);
        deal(USDT0, address(inv), 1_000e6);

        vm.expectRevert(RootstockRedeemSolver.OnlyExecutor.selector);
        inv.onSettlementFill(bytes32(0), 0, 0, 0, amts, amts, data);

        vm.prank(inv.EXECUTOR());
        vm.expectRevert(RootstockRedeemSolver.NotArmed.selector);
        inv.onSettlementFill(bytes32(0), 0, 0, 0, amts, amts, data);

        assertEq(IERC20(USDT0).balanceOf(attacker), 0, "nothing paid out");
    }

    // ═══════════════════════════ kind 1: swap-funded ═══════════════════════════

    /// The filler's USDRIF → WRBTC shape: USD₮0 drawn and swapped to WRBTC, the maker paid
    /// from it, the maker's USDRIF redeemed, the rest of the WRBTC swept to the funder.
    function test_swapFunded_usdrifSellPaidInWrbtc() public {
        FillLeg[] memory fs = _one(_swapFundedLeg(207, 1e14));
        uint256 treasury = IERC20(USDT0).balanceOf(funder);

        vm.prank(operator);
        (, uint256 opId) = inv.fill{value: fee}(fs, _noPermits(), MocOp(1, type(uint256).max, 0, 0));

        assertGt(opId, 0, "the maker's USDRIF is redeemed");
        assertEq(IERC20(WRBTC).balanceOf(maker), 1e14, "maker paid");
        assertGt(IERC20(WRBTC).balanceOf(funder), 0, "the swap's rest is the funder's");
        assertEq(IERC20(USDT0).balanceOf(funder), treasury - 99e6, "the swap spent what was drawn");
        assertEq(IERC20(WRBTC).balanceOf(address(inv)), 0, "no WRBTC left");
        _assertEmpty();
    }

    /// The payout may not exceed what the swap bought, even when the contract holds more.
    function test_swapFunded_payoutAboveTheSwap_reverts() public {
        FillLeg[] memory fs = _one(_swapFundedLeg(208, 1e18));
        deal(WRBTC, address(inv), 10e18);
        vm.prank(operator);
        vm.expectPartialRevert(RootstockRedeemSolver.SwapShortOfFill.selector);
        inv.fill(fs, _noPermits(), _noOp());
    }

    // ═══════════════════════════ the lock ═══════════════════════════

    function test_venueCannotReenter_evenAsOperator() public {
        ReenteringVenue venue = new ReenteringVenue();
        inv.setAggregator(address(venue), true);
        inv.setOperator(address(venue), true);
        address[] memory tokens = new address[](1);
        tokens[0] = USDT0;
        FillLeg memory f = _swapFundedLeg(209, 1e12);
        f.swap = RedeemSwapLeg(address(venue), USDT0, 99e6, abi.encodeCall(ReenteringVenue.reenter, (inv, tokens)));
        FillLeg[] memory fs = _one(f);
        vm.prank(operator);
        vm.expectRevert(RootstockRedeemSolver.Reentered.selector);
        inv.fill(fs, _noPermits(), _noOp());
    }
}
