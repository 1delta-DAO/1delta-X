// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PackedEncode} from "../shared/PackedEncode.sol";
import {CoreSettlementBase} from "../shared/CoreSettlementBase.t.sol";

import {IERC20} from "forge-std/interfaces/IERC20.sol";

import {Order, CallbackMode, Item, LegIn, OrderSide} from "@core/settlement/Settlement.sol";
import {Proportional} from "@core/settlement/Proportional.sol";
import {OrderState} from "@core/settlement/OrderState.sol";
import {DutchAuction} from "@core/settlement/DutchAuction.sol";

/// @dev Balance-relative ({Proportional}) input legs — "sell 100% of whatever I
///      hold, capped at N". The marker lives in the TOP of `legsIn[0].start`, so
///      none of this changes the EIP-712 typehash; {HashGoldenTest} is the
///      standing proof of that.
///
///      The three properties that matter, and which every test below is an
///      instance of:
///        1. the anchor is resolved from the maker's LIVE balance, once,
///        2. the fill is always WHOLE (a live denominator cannot measure partial
///           progress), and
///        3. `end` caps it, so the maker is never worse off than the absolute
///           order they would otherwise have signed.
contract ProportionalLegTest is CoreSettlementBase {
    uint256 constant WETH_OUT = 1 ether;

    function _approveMaker(uint256 usdcCap) internal {
        vm.prank(maker);
        permit3.approveToken(address(settlement), USDC, uint160(usdcCap), 0);
    }

    /// @dev A SELL order whose input anchor is `bps` of the maker's USDC balance,
    ///      capped at `cap` (0 = uncapped), against a fixed `WETH_OUT`.
    function _propOrder(uint256 nonce, uint256 bps, uint256 cap) internal view returns (Order memory o) {
        o = _order(maker, nonce, USDC, WETH, 1, WETH_OUT, new Item[](0));
        o.legsIn = PackedEncode.setLegInStart(o.legsIn, 0, Proportional.encode(bps));
        o.legsIn = PackedEncode.setLegInEnd(o.legsIn, 0, cap);
    }

    /// @dev Stage a maker holding `bal` USDC and a solver holding the output, with
    ///      both sides' approvals in place.
    function _stage(uint256 bal) internal {
        deal(USDC, maker, bal);
        deal(WETH, solver, WETH_OUT);
        _approveMaker(type(uint160).max); // the cap under test is the LEG's, not the allowance's
        _approveSolverSide(WETH_OUT, WETH);
    }

    // ──────────────────── The happy path ────────────────────

    /// The headline case: the maker signed "all of it" and never had to know the
    /// amount. Everything they hold moves; they are paid the full signed output.
    function test_prop_fullSweep_sellsEntireBalance() public {
        uint256 bal = 2_000e6;
        _stage(bal);

        Order memory order = _propOrder(0, 10_000, bal);
        bytes memory sig = _sign(order);
        vm.prank(solver);
        uint256 paid = settlement.fill(order, sig, bal)[0];

        assertEq(paid, WETH_OUT, "maker paid the full signed output");
        assertEq(IERC20(USDC).balanceOf(maker), 0, "maker swept to zero");
        assertEq(IERC20(USDC).balanceOf(solver), bal, "solver received the whole balance");
        assertEq(IERC20(WETH).balanceOf(maker), WETH_OUT, "maker received WETH");
        assertEq(IERC20(USDC).balanceOf(address(settlement)), 0, "settlement holds nothing");
    }

    /// Drift DOWN — the balance shrank after signing. The maker sells what they
    /// actually have and is still paid in full, which is strictly better for them
    /// than the absolute order (which would simply have failed to fund) — and
    /// strictly WORSE for the solver, so it happens only when the solver opts in with
    /// the `type(uint256).max` "any size" sentinel (re-audit 2026-09-29).
    function test_prop_balanceBelowCap_sellsBalance_stillPaidInFull() public {
        uint256 bal = 1_500e6;
        _stage(bal);

        Order memory order = _propOrder(0, 10_000, 2_000e6); // cap above the balance
        bytes memory sig = _sign(order);
        vm.prank(solver);
        (, , uint256[] memory paidLegs) = settlement.fillUpTo(order, sig, type(uint256).max, address(0), 0, "");
        uint256 paid = paidLegs[0];

        assertEq(paid, WETH_OUT, "output does not shrink with the input");
        assertEq(IERC20(USDC).balanceOf(maker), 0, "sold exactly the balance");
        assertEq(IERC20(USDC).balanceOf(solver), bal, "solver got the balance, not the cap");
    }

    /// Drift UP — the balance grew after signing. THE cap test: without `end` the
    /// maker would hand over the extra 1,000 USDC for the same 1 WETH.
    function test_prop_balanceAboveCap_clampsToCap() public {
        _stage(3_000e6);

        uint256 cap = 2_000e6;
        Order memory order = _propOrder(0, 10_000, cap);
        bytes memory sig = _sign(order);
        vm.prank(solver);
        settlement.fill(order, sig, cap);

        assertEq(IERC20(USDC).balanceOf(solver), cap, "solver capped at the signed maximum");
        assertEq(IERC20(USDC).balanceOf(maker), 1_000e6, "maker keeps everything above the cap");
    }

    /// A fractional sweep — "sell half of whatever I hold".
    function test_prop_partialBps_sellsThatFraction() public {
        _stage(2_000e6);

        Order memory order = _propOrder(0, 5_000, 2_000e6); // 50%, cap above the half
        bytes memory sig = _sign(order);
        vm.prank(solver);
        settlement.fill(order, sig, 1_000e6);

        assertEq(IERC20(USDC).balanceOf(solver), 1_000e6, "solver received half");
        assertEq(IERC20(USDC).balanceOf(maker), 1_000e6, "maker kept half");
    }

    // ──────────────────── Anchor leg only ────────────────────

    /// A marker on `legsIn[1..n]` — the multi-token sweep, "take all my USDC AND
    /// all my WETH". It is SOUND (nothing but the charge itself consumes a
    /// non-anchor leg, so a late balance read is self-consistent) and was fully
    /// implemented and tested; it is rejected purely because
    /// `Proportional.resolve` inlines a `balanceOf` staticcall at every
    /// `inputOwed` site and cost **+2,161 bytes** against ~1,473 of EIP-170
    /// headroom. Express it as a MAKE item on a sweep module instead — the
    /// settler's byte budget is permanent, a module's is not.
    function test_prop_onNonAnchorInputLeg_reverts() public {
        _stage(2_000e6);
        deal(WETH, maker, 1 ether);

        Order memory order = _order(maker, 0, USDC, WETH, 2_000e6, WETH_OUT, new Item[](0));
        LegIn[] memory legs = new LegIn[](2);
        legs[0] = LegIn({token: USDC, start: 2_000e6, end: 0});
        legs[1] = LegIn({token: WETH, start: Proportional.encode(10_000), end: 1 ether});
        order.legsIn = PackedEncode.legsIn(legs);
        bytes memory sig = _sign(order);

        vm.prank(solver);
        vm.expectRevert(Proportional.InvalidProportionalLeg.selector);
        settlement.fill(order, sig, 2_000e6);
    }

    // ──────────────────── The solver's staleness bound ────────────────────

    /// `fillAmount` is the SOLVER's ceiling, and `fillUpTo`'s clamp never raises
    /// it. A maker balance that grew past the quote therefore arrives as a partial
    /// fill and is refused — the solver is never made to buy more than it priced.
    function test_prop_balanceGrewPastSolverCeiling_reverts() public {
        _stage(2_500e6);

        Order memory order = _propOrder(0, 10_000, 3_000e6); // cap above the grown balance
        bytes memory sig = _sign(order);

        vm.prank(solver);
        vm.expectRevert(Proportional.ProportionalNeedsFullFill.selector);
        settlement.fillUpTo(order, sig, 2_000e6, address(0), 0, "");
    }

    /// "Give me only part of it" is not expressible: a live-balance denominator
    /// cannot measure progress across fills, so anything short of the whole sweep
    /// is refused rather than silently rounded.
    function test_prop_partialRequest_reverts() public {
        _stage(2_000e6);

        Order memory order = _propOrder(0, 10_000, 2_000e6);
        bytes memory sig = _sign(order);

        vm.prank(solver);
        vm.expectRevert(Proportional.ProportionalNeedsFullFill.selector);
        settlement.fill(order, sig, 500e6);
    }

    /// A maker holding nothing resolves to a zero anchor. It must revert rather
    /// than "succeed" moving nothing — otherwise anyone could brick a fill-once
    /// proportional order by filling it during a momentary zero balance. The
    /// over-fill cap catches it: any non-zero request exceeds a zero denominator.
    function test_prop_zeroBalance_reverts() public {
        _stage(0);

        Order memory order = _propOrder(0, 10_000, 2_000e6);
        bytes memory sig = _sign(order);

        vm.prank(solver);
        vm.expectRevert(OrderState.OverFill.selector);
        settlement.fill(order, sig, 2_000e6);
    }

    /// `minFillAnchor` is the matching FLOOR and needs no new machinery — the
    /// anti-dust check already runs against the resolved delta.
    function test_prop_minFillAnchor_actsAsFloor() public {
        _stage(100e6);

        Order memory order = _propOrder(0, 10_000, 2_000e6);
        order.minFillAnchor = 500e6; // "do not bother unless I hold at least 500"
        bytes memory sig = _sign(order);

        vm.prank(solver);
        vm.expectRevert(OrderState.FillTooSmall.selector);
        settlement.fillUpTo(order, sig, type(uint256).max, address(0), 0, "");
    }

    /// THE FINDING (re-audit 2026-09-29, lens A). A proportional fill pays every
    /// output in full whatever the anchor resolves to. `fillUpTo` used to trim a
    /// solver's QUOTED size down to the live balance silently, so a maker who moved
    /// out all but 1 wei just before inclusion was paid the full output for dust.
    /// Now an oversized request is not trimmed on a proportional anchor, and the fill
    /// reverts `OverFill` exactly as plain `fill` does.
    function test_prop_fillUpTo_shrunkBalance_quotedSize_reverts() public {
        uint256 quoted = 2_000e6;
        _stage(quoted);
        Order memory order = _propOrder(0, 10_000, quoted);
        bytes memory sig = _sign(order);

        // The maker front-runs the solver's fill: everything but 1 wei leaves.
        vm.prank(maker);
        IERC20(USDC).transfer(address(0xdead), quoted - 1);

        uint256 solverWethBefore = IERC20(WETH).balanceOf(solver);
        vm.prank(solver);
        vm.expectRevert(OrderState.OverFill.selector);
        settlement.fillUpTo(order, sig, quoted, address(0), 0, "");
        assertEq(IERC20(WETH).balanceOf(solver), solverWethBefore, "solver paid nothing for dust");
    }

    /// A NON-proportional order keeps its ordinary clamp: an oversized request is
    /// still trimmed to the remaining size.
    function test_prop_fillUpTo_absoluteOrderStillClamps() public {
        uint256 amt = 2_000e6;
        _stage(amt);
        Order memory order = _propOrder(0, 10_000, amt);
        order.legsIn = _legsIn1(USDC, amt); // absolute anchor, same size
        bytes memory sig = _sign(order);
        vm.prank(solver);
        (uint256 delta,,) = settlement.fillUpTo(order, sig, amt * 5, address(0), 0, "");
        assertEq(delta, amt, "absolute order trimmed to its remaining size");
    }

    // ──────────────────── Only ever the SELL anchor ────────────────────

    function test_prop_uncappedLeg_reverts() public {
        _stage(2_000e6);

        // `end == 0` is what an unset field holds, so the dangerous mode must not be
        // the default one. An unbounded sweep is still expressible as SENTINEL_FLOOR.
        Order memory order = _propOrder(0, 10_000, 0);
        bytes memory sig = _sign(order);

        vm.prank(solver);
        vm.expectRevert(Proportional.ProportionalNeedsCap.selector);
        settlement.fill(order, sig, 2_000e6);
    }

    /// A deliberately unbounded sweep: the largest value that is not itself a
    /// marker. Costs no expressiveness — it just cannot be reached by accident.
    function test_prop_sentinelFloorCap_isEffectivelyUnbounded() public {
        _stage(2_000e6);

        Order memory order = _propOrder(0, 10_000, Proportional.SENTINEL_FLOOR);
        bytes memory sig = _sign(order);
        vm.prank(solver);
        settlement.fill(order, sig, 2_000e6);

        assertEq(IERC20(USDC).balanceOf(solver), 2_000e6, "swept in full");
    }

    function test_prop_onBuyOrderOutputAnchor_reverts() public {
        _stage(2_000e6);

        Order memory order = _propOrder(0, 10_000, 2_000e6);
        order.timing |= uint256(1) << 101; // BUY (timing bit 101)
        // BUY resolves its anchor from legsOut[0]; put the marker there.
        order.legsIn = PackedEncode.setLegInStart(order.legsIn, 0, 2_000e6);
        order.legsIn = PackedEncode.setLegInEnd(order.legsIn, 0, 0);
        order.legsOut = PackedEncode.setLegOutStart(order.legsOut, 0, Proportional.encode(10_000));
        bytes memory sig = _sign(order);

        vm.prank(solver);
        vm.expectRevert(Proportional.InvalidProportionalLeg.selector);
        settlement.fill(order, sig, WETH_OUT);
    }

    function test_prop_withSignedFillTotal_reverts() public {
        _stage(2_000e6);

        Order memory order = _propOrder(0, 10_000, 2_000e6);
        // A `fillTotal` order never reaches the anchor resolution, so the marker
        // would never be resolved — `ctx.anchor` would hold the signed total.
        order.fillTotal = 2_000e6;
        bytes memory sig = _sign(order);

        vm.prank(solver);
        vm.expectRevert(Proportional.InvalidProportionalLeg.selector);
        settlement.fill(order, sig, 2_000e6);
    }

    // ──────────────────── The aggregator entry ────────────────────

    /// `fillUpTo` with the `type(uint256).max` sentinel clamps to the remaining
    /// size, which for an unfilled proportional order IS the resolved anchor — so an
    /// aggregator asking for "as much as possible" gets the whole sweep. Any OTHER
    /// oversized request is not trimmed; see the front-run test below.
    function test_prop_fillUpTo_clampsToResolvedAnchor() public {
        uint256 bal = 2_000e6;
        _stage(bal);

        Order memory order = _propOrder(0, 10_000, bal);
        bytes memory sig = _sign(order);
        vm.prank(solver);
        (uint256 delta, uint256[] memory received,) =
            settlement.fillUpTo(order, sig, type(uint256).max, address(0), 0, "");

        assertEq(delta, bal, "clamped to the live balance");
        assertEq(received[0], bal, "receipts report the swept amount");
        assertEq(IERC20(USDC).balanceOf(maker), 0, "maker swept");
    }

    // ──────────────────── The encoding boundary ────────────────────

    /// The marker range must not be reachable by an ordinary amount. `SENTINEL_FLOOR`
    /// itself is absolute; one above it is the smallest proportional value (1 bp).
    function test_prop_sentinelBoundary_isExact() public pure {
        assertFalse(Proportional.isProportional(0), "zero is absolute");
        assertFalse(Proportional.isProportional(type(uint128).max), "an ordinary amount is absolute");
        assertFalse(Proportional.isProportional(Proportional.SENTINEL_FLOOR), "the floor itself is absolute");
        assertTrue(Proportional.isProportional(Proportional.SENTINEL_FLOOR + 1), "one above is a marker");
        assertEq(Proportional.bps(Proportional.SENTINEL_FLOOR + 1), 1, "and it carries 1 bp");
        assertTrue(Proportional.isProportional(type(uint256).max), "max is the 100% marker");
        assertEq(Proportional.bps(type(uint256).max), Proportional.BPS, "which decodes to BPS");
    }

    /// {Proportional} declares its own `BPS` rather than importing {DutchAuction}'s,
    /// to keep the import graph acyclic. That is the exact duplication this codebase
    /// has been bitten by before ({OrderGates}' contract note), so it is pinned here
    /// instead of trusted to a comment.
    function test_prop_bpsMatchesDutchAuction() public pure {
        assertEq(Proportional.BPS, DutchAuction.BPS, "Proportional.BPS drifted from DutchAuction.BPS");
    }

    function testFuzz_prop_encodeRoundTrips(uint256 bps) public pure {
        bps = bound(bps, 1, Proportional.BPS);
        uint256 marker = Proportional.encode(bps);
        assertTrue(Proportional.isProportional(marker), "encoded value is a marker");
        assertEq(Proportional.bps(marker), bps, "round trip");
    }

    /// An absolute amount below the floor must keep decoding as itself — this is
    /// the property that lets the marker share the field with no format change.
    function testFuzz_prop_absoluteAmountsUnaffected(uint256 amount) public {
        amount = bound(amount, 1e6, 100_000e6);
        _stage(amount);

        Order memory order = _order(maker, 0, USDC, WETH, amount, WETH_OUT, new Item[](0));
        bytes memory sig = _sign(order);
        vm.prank(solver);
        settlement.fill(order, sig, amount);

        assertEq(IERC20(USDC).balanceOf(solver), amount, "absolute leg unchanged");
    }

    // ════════ The proportional anchor through the BATCH entry — M3/G10 ════════
    //
    //  WHY THIS PATH GETS ITS OWN CASES. A proportional anchor is the one order
    //  shape whose denominator is not in the order at all: {OrderGates.anchorTotal}
    //  resolves it with a live `balanceOf` STATICCALL on a MAKER-CHOSEN token. That
    //  makes it the only fill gate that hands control to an arbitrary address, and
    //  the ordering around it is explicitly load-bearing — {OrderState._gateFillState}
    //  carries a "do not flip these two lines" note, because the `filled` read must
    //  come AFTER that external call or it could be stale.
    //
    //  `batchFill` reaches that resolution through `this.fillSelf`, i.e. across a
    //  fresh external call frame and a re-armed guard, and nothing exercised it. The
    //  interesting part is not that it works but the two-sided failure mode: a batch
    //  must neither strand a legal sweep nor let one order's balance read be
    //  answered with another order's state.

    /// @dev A sweep settles inside a batch, denominated at the balance the maker
    ///      holds when the batch runs — not at any amount written in the order.
    function test_prop_batchFill_resolvesTheAnchorPerOrder() public {
        uint256 bal = 2_000e6;
        _stage(bal);

        Order memory order = _propOrder(40, 10_000, bal);
        Order[] memory orders = new Order[](1);
        orders[0] = order;
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _sign(order);
        uint256[] memory amts = new uint256[](1);
        amts[0] = bal; // the resolved anchor — a batch has no clamp of its own

        vm.prank(solver);
        (, bool[] memory ok) = settlement.batchFill(orders, sigs, amts, true, new uint256[](orders.length), new bytes[](orders.length));
        assertTrue(ok[0], "the sweep settled in a batch");
        assertEq(IERC20(USDC).balanceOf(maker), 0, "the whole balance moved");
        assertEq(IERC20(WETH).balanceOf(maker), WETH_OUT, "and was paid for in full");
    }

    /// @dev THE PATH-SPECIFIC HAZARD, and the reason a batch is not just "fill in a
    ///      loop" for this shape. `batchFill` has NO clamp — `fillUpTo` is what
    ///      clamps a request down to the resolved anchor. So a solver that quoted
    ///      against a balance which then GREW arrives with a request below the new
    ///      anchor, and that is a partial fill of an order that can only fill whole.
    ///      It must fail softly, leaving the order intact and fillable at the right
    ///      size, rather than half-settling or being stranded.
    function test_prop_batchFill_staleQuoteAfterBalanceGrows_failsSoftly() public {
        uint256 quoted = 2_000e6;
        _stage(quoted);

        Order memory order = _propOrder(41, 10_000, type(uint256).max - 10_000); // effectively uncapped
        Order[] memory orders = new Order[](1);
        orders[0] = order;
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _sign(order);
        uint256[] memory amts = new uint256[](1);
        amts[0] = quoted;

        // Someone tops the maker up between quote and inclusion — anyone can, which
        // is exactly why an uncapped sweep is a footgun and the cap exists.
        deal(USDC, maker, quoted * 2);

        vm.prank(solver);
        (, bool[] memory ok) = settlement.batchFill(orders, sigs, amts, false, new uint256[](orders.length), new bytes[](orders.length));
        assertFalse(ok[0], "a stale request is a partial, and a partial is refused");
        assertEq(IERC20(USDC).balanceOf(maker), quoted * 2, "nothing moved");
        assertEq(settlement.filled(_hashOrder(order)), 0, "and the order is untouched");

        // Asked for at the NEW anchor, the same order settles.
        Order[] memory again = new Order[](1);
        again[0] = order;
        uint256[] memory amts2 = new uint256[](1);
        amts2[0] = quoted * 2;
        deal(WETH, solver, WETH_OUT);
        _approveSolverSide(WETH_OUT, WETH);

        vm.prank(solver);
        (, bool[] memory ok2) = settlement.batchFill(again, sigs, amts2, true, new uint256[](again.length), new bytes[](again.length));
        assertTrue(ok2[0], "re-sized to the live balance, it fills");
        assertEq(IERC20(USDC).balanceOf(maker), 0, "swept at the balance that actually existed");
    }

    /// @dev Two sweeps for DIFFERENT makers in one batch, so each anchor is read
    ///      against its own maker's balance. A shared or cached denominator would
    ///      pay one of them the other's amount; this is the case that would catch it.
    function test_prop_batchFill_twoMakersResolveIndependently() public {
        uint256 aliceBal = 2_000e6;
        uint256 bobBal = 500e6;
        uint256 bobPk = 0xB0B;
        address bob = vm.addr(bobPk);

        _stage(aliceBal);
        deal(USDC, bob, bobBal);
        deal(WETH, solver, WETH_OUT * 2);
        _approveSolverSide(WETH_OUT * 2, WETH);
        vm.startPrank(bob);
        IERC20(USDC).approve(address(permit3), type(uint256).max);
        permit3.approveToken(address(settlement), USDC, type(uint160).max, 0);
        vm.stopPrank();

        Order memory a = _propOrder(42, 10_000, aliceBal);
        Order memory b = _propOrder(43, 10_000, bobBal);
        b.maker = bob;

        Order[] memory orders = new Order[](2);
        (orders[0], orders[1]) = (a, b);
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(a);
        sigs[1] = _signAsPk(b, bobPk);
        uint256[] memory amts = new uint256[](2);
        (amts[0], amts[1]) = (aliceBal, bobBal);

        vm.prank(solver);
        (, bool[] memory ok) = settlement.batchFill(orders, sigs, amts, true, new uint256[](orders.length), new bytes[](orders.length));
        assertTrue(ok[0] && ok[1], "both sweeps settled");
        assertEq(IERC20(USDC).balanceOf(maker), 0, "alice swept her own balance");
        assertEq(IERC20(USDC).balanceOf(bob), 0, "bob swept his");
        assertEq(IERC20(USDC).balanceOf(solver), aliceBal + bobBal, "and the amounts differ, as the balances did");
    }

    function _signAsPk(Order memory o, uint256 pk) internal view returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", settlement.DOMAIN_SEPARATOR(), _hashOrder(o)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// `fillWithCallback` honours the same `type(uint256).max` sentinel (2026-09-29):
    /// the whole remaining anchor, whatever it resolved to. For a callback filler
    /// that funds the output from the input it measured (a routed swap), so a
    /// stranger's 1-wei transfer to the maker no longer reverts its exact-size fill.
    function test_prop_fillWithCallback_maxSentinel_fillsResolvedAnchor() public {
        uint256 bal = 1_500e6;
        _stage(bal);
        Order memory order = _propOrder(0, 10_000, 2_000e6);
        bytes memory sig = _sign(order);
        deal(USDC, maker, bal + 1); // the stranger's wei

        vm.prank(solver);
        uint256[] memory outs =
            settlement.fillWithCallback(order, sig, type(uint256).max, address(0), "", CallbackMode.PreDelivery);
        assertEq(outs[0], WETH_OUT, "full output");
        assertEq(IERC20(USDC).balanceOf(solver), bal + 1, "swept the drifted balance");
        assertEq(IERC20(USDC).balanceOf(maker), 0, "maker swept");
    }
}
