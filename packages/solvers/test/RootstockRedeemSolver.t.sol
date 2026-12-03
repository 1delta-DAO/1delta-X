// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PackedEncode} from "@coretest/shared/PackedEncode.sol";

import {IERC20} from "forge-std/interfaces/IERC20.sol";

import {Order} from "@core/settlement/Settlement.sol";
import {
    RootstockRedeemSolver,
    FillLeg,
    MakerPermit,
    MocOp,
    RedeemSwapLeg
} from "@solvers/inventory/RootstockRedeemSolver.sol";

import {RootstockInventorySolver} from "@solvers/inventory/RootstockInventorySolver.sol";
import {IMocQueue} from "../../modules/redeem/usdrif/src/interfaces/IMoc.sol";
import {UsdrifForkBase} from "../../modules/redeem/usdrif/test/shared/UsdrifForkBase.t.sol";

interface IMocPrice {
    function getPACtp(address tp_) external view returns (uint256);
}

interface IMocFees {
    function getExecFee(uint8 operType_) external view returns (uint256);
}

interface IErc2612 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function nonces(address owner) external view returns (uint256);
}

interface ISwapRouter02V2 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256);
}

/// @notice Redeem solver v2 (task 34) on a Rootstock fork: the funder is the only treasury,
///         the redemption is decoupled from the maker's token (and optional / batched), a
///         gasless maker's permit runs inside the fill, and the contract ends every call
///         empty.
contract RootstockRedeemSolverTest is UsdrifForkBase {
    address internal constant SWAP_ROUTER_02 = 0x0B14ff67f0014046b4b99057Aec4509640b3947A;
    uint256 internal constant WAD = 1e18;
    uint256 internal constant NO_BOUND = type(uint256).max;
    bytes32 internal constant PERMIT_TH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    RootstockRedeemSolver inv;
    address operator = makeAddr("operator");
    address funder = makeAddr("funder");
    uint256 maker2Pk = 0xB0B;
    address maker2 = vm.addr(maker2Pk);

    uint256 pACtp;
    uint256 fee;

    function setUp() public override {
        super.setUp();
        inv = new RootstockRedeemSolver(address(permit3), address(settlement), SWAP_ROUTER_02, MOC_CORE, MOC_QUEUE, USDRIF, USDT0);
        inv.setOperator(operator, true);
        inv.setFunder(funder);
        // The routes: RIF and USDRIF out for USD₮0 (MoC's price binds), USD₮0 out for USDRIF.
        inv.setFillRoute(RIF, USDT0, 1);
        inv.setFillRoute(RIF, USDRIF, 1);
        inv.setFillRoute(USDRIF, RIF, 1);
        inv.setFillRoute(USDT0, USDRIF, 1e30); // ≥ 1 USDRIF per USD₮0 paid
        inv.setFillRoute(USDT0, RIF, 1);
        for (uint256 i; i < 3; ++i) {
            address t = [USDT0, USDRIF, RIF][i];
            inv.setMaxOutflowPerFill(t, type(uint96).max);
            inv.setOutflowLimit(t, type(uint96).max);
        }
        vm.label(address(inv), "redeemSolverV2");
        vm.label(funder, "funder");

        // The treasury: every payout lives here, approved to the solver.
        deal(USDT0, funder, 10_000e6);
        deal(USDRIF, funder, 10_000e18);
        deal(RIF, funder, 1_000_000e18);
        vm.startPrank(funder);
        IERC20(USDT0).approve(address(inv), type(uint256).max);
        IERC20(USDRIF).approve(address(inv), type(uint256).max);
        IERC20(RIF).approve(address(inv), type(uint256).max);
        vm.stopPrank();

        vm.fee(0.024 gwei); // RSK's minimumGasPrice; forge forks default basefee to 0
        pACtp = IMocPrice(MOC_CORE).getPACtp(USDRIF);
        fee = IMocFees(MOC_QUEUE).getExecFee(4);
        vm.deal(operator, 1 ether);
    }

    // ──────────────────── helpers ────────────────────

    function _order(address who, uint256 nonce, address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut)
        internal
        view
        returns (Order memory)
    {
        return Order({
            params: 0,
            pricingModule: address(0),
            maker: who,
            nonce: nonce,
            legsIn: _legsIn1(tokenIn, amountIn),
            legsOut: _legsOut1(tokenOut, amountOut),
            timing: _expiryBits(block.timestamp + 1 hours),
            exclusiveFiller: address(0),
            minFillAnchor: 0,
            curve: _noCurve(),
            items: PackedEncode.noItems(),
            validators: PackedEncode.noValidators(),
            invariants: PackedEncode.noValidators(),
            fillModule: address(0),
            fillTotal: 0
        });
    }

    function _signAs(uint256 pk, Order memory o) internal view returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", settlement.DOMAIN_SEPARATOR(), _hashOrder(o)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev The maker funds the order the classic way: Permit3 + a Settlement grant.
    function _fund(address who, address token, uint256 amount) internal {
        deal(token, who, amount);
        vm.startPrank(who);
        IERC20(token).approve(address(permit3), type(uint256).max);
        permit3.approveToken(address(settlement), token, uint160(amount), 0);
        vm.stopPrank();
    }

    function _leg(Order memory o, uint256 pk, uint256 fillIn, uint256 draw) internal view returns (FillLeg memory) {
        return FillLeg({
            order: o,
            sig: _signAs(pk, o),
            fillAmountIn: fillIn,
            maxSpent: NO_BOUND,
            kind: 0,
            draw: draw,
            swap: RedeemSwapLeg(address(0), address(0), 0, "")
        });
    }

    function _one(FillLeg memory f) internal pure returns (FillLeg[] memory fs) {
        fs = new FillLeg[](1);
        fs[0] = f;
    }

    function _noPermits() internal pure returns (MakerPermit[] memory) {
        return new MakerPermit[](0);
    }

    function _noOp() internal pure returns (MocOp memory) {
        return MocOp(0, 0, 0, 0);
    }

    /// @dev RIF worth `usd6` USD₮0 at MoC's price, less `bps`.
    function _rifFor(uint256 usd6, uint256 bps) internal view returns (uint256) {
        return (usd6 * 1e12 * WAD / pACtp) * (10_000 - bps) / 10_000;
    }

    function _assertEmpty() internal view {
        assertEq(IERC20(USDT0).balanceOf(address(inv)), 0, "no USD0 left");
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), 0, "no USDRIF left");
        assertEq(IERC20(RIF).balanceOf(address(inv)), 0, "no RIF left");
        assertEq(address(inv).balance, 0, "no native left");
    }

    // ──────────────────── the M1 path ────────────────────

    /// A RIF buy paid in USD₮0: the RIF is borrowed from the funder, the funder's USDRIF is
    /// redeemed in the same tx (no swap), the maker's USD₮0 goes to the funder, nothing stays.
    function test_rifBuy_redeemsFunderUsdrif_inOneTx_contractEmpty() public {
        uint256 rifOut = _rifFor(100e6, 50);
        Order memory o = _order(maker, 1, USDT0, 100e6, RIF, rifOut);
        _fund(maker, USDT0, 100e6);
        uint256 funderUsd0 = IERC20(USDT0).balanceOf(funder);
        uint256 funderRif = IERC20(RIF).balanceOf(funder);

        vm.prank(operator);
        (uint256[][] memory paid, uint256 opId) =
            inv.fill{value: fee}(_one(_leg(o, makerPk, 100e6, rifOut)), _noPermits(), MocOp(1, 100e18, rifOut, 100e18));

        assertEq(paid[0][0], rifOut, "maker paid");
        assertEq(IERC20(RIF).balanceOf(maker), rifOut, "maker holds the RIF");
        assertEq(IERC20(USDT0).balanceOf(funder), funderUsd0 + 100e6, "the maker's USD0 is the funder's");
        assertEq(IERC20(RIF).balanceOf(funder), funderRif - rifOut, "the RIF came from the funder");
        assertGt(opId, 0, "redemption queued in the fill tx");
        _assertEmpty();

        // MoC executes: the RIF lands on the contract; the next sweep returns it.
        _executeQueue();
        uint256 landed = IERC20(RIF).balanceOf(address(inv));
        assertGe(landed, rifOut, "the redemption refills at least what was paid");
        address[] memory ts = new address[](1);
        ts[0] = RIF;
        vm.prank(operator);
        inv.sweepToFunder(ts);
        assertEq(IERC20(RIF).balanceOf(funder), funderRif - rifOut + landed, "refill back in the treasury");
        _assertEmpty();
    }

    /// A gasless maker: no Permit3, no approval, only an ERC-2612 permit on USD₮0 to
    /// Settlement, run inside the same fill (one tx, no relay).
    function test_gaslessMaker_permitRunsInTheFill() public {
        uint256 rifOut = _rifFor(50e6, 50);
        Order memory o = _order(maker, 2, USDT0, 50e6, RIF, rifOut);
        deal(USDT0, maker, 50e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                IErc2612(USDT0).DOMAIN_SEPARATOR(),
                keccak256(abi.encode(PERMIT_TH, maker, address(settlement), 50e6, IErc2612(USDT0).nonces(maker), deadline))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, digest);
        MakerPermit[] memory ps = new MakerPermit[](1);
        ps[0] = MakerPermit(USDT0, maker, 50e6, deadline, v, r, s);

        vm.prank(operator);
        inv.fill{value: fee}(_one(_leg(o, makerPk, 50e6, rifOut)), ps, MocOp(1, 50e18, rifOut, 50e18));
        assertEq(IERC20(RIF).balanceOf(maker), rifOut, "filled in one tx");
        _assertEmpty();
    }

    /// A permit whose owner is not one of the call's makers is refused.
    function test_permitOwnerMustBeAMaker() public {
        Order memory o = _order(maker, 3, USDT0, 50e6, RIF, _rifFor(50e6, 50));
        _fund(maker, USDT0, 50e6);
        MakerPermit[] memory ps = new MakerPermit[](1);
        ps[0] = MakerPermit(USDT0, maker2, 1, block.timestamp, 27, bytes32(0), bytes32(0));
        FillLeg[] memory fs = _one(_leg(o, makerPk, 50e6, 0));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(RootstockRedeemSolver.PermitOwnerNotMaker.selector, maker2));
        inv.fill(fs, ps, _noOp());
    }

    /// Two makers in one call, one redemption for both: one exec fee, one tx.
    function test_batch_twoMakers_oneRedemption() public {
        uint256 a = _rifFor(30e6, 50);
        uint256 b = _rifFor(70e6, 50);
        Order memory o1 = _order(maker, 4, USDT0, 30e6, RIF, a);
        Order memory o2 = _order(maker2, 1, USDT0, 70e6, RIF, b);
        _fund(maker, USDT0, 30e6);
        _fund(maker2, USDT0, 70e6);
        FillLeg[] memory fs = new FillLeg[](2);
        fs[0] = _leg(o1, makerPk, 30e6, a);
        fs[1] = _leg(o2, maker2Pk, 70e6, b);

        vm.recordLogs();
        vm.prank(operator);
        (, uint256 opId) = inv.fill{value: fee}(fs, _noPermits(), MocOp(1, 100e18, a + b, 100e18));
        assertGt(opId, 0);
        assertEq(IERC20(RIF).balanceOf(maker), a);
        assertEq(IERC20(RIF).balanceOf(maker2), b);
        _assertEmpty();
    }

    /// Batch policy: fill now with no op (no fee), redeem later in a call with no fills.
    function test_noOpFill_thenStandaloneBatchRedemption() public {
        uint256 rifOut = _rifFor(40e6, 50);
        Order memory o = _order(maker, 5, USDT0, 40e6, RIF, rifOut);
        _fund(maker, USDT0, 40e6);
        vm.prank(operator);
        (, uint256 none) = inv.fill(_one(_leg(o, makerPk, 40e6, rifOut)), _noPermits(), _noOp());
        assertEq(none, 0, "no op");
        _assertEmpty();

        vm.prank(operator);
        (, uint256 opId) = inv.fill{value: fee}(new FillLeg[](0), _noPermits(), MocOp(1, 500e18, 0, 500e18));
        assertGt(opId, 0, "batch redemption from the treasury");
        _assertEmpty();
    }

    // ──────────────────── the other directions ────────────────────

    /// A USDRIF sell: USD₮0 borrowed from the funder, the maker's USDRIF redeemed in the fill.
    function test_usdrifSell_redeemsTheMakersUsdrif() public {
        Order memory o = _order(maker, 6, USDRIF, 100e18, USDT0, 99e6);
        _fund(maker, USDRIF, 100e18);
        vm.prank(operator);
        (, uint256 opId) = inv.fill{value: fee}(_one(_leg(o, makerPk, 100e18, 99e6)), _noPermits(), MocOp(1, type(uint256).max, 0, 0));
        assertGt(opId, 0);
        assertEq(IERC20(USDT0).balanceOf(maker), 99e6);
        _assertEmpty();
    }

    /// A RIF sell for USDRIF: USDRIF borrowed, the maker's RIF minted at MoC in the fill.
    function test_rifSell_mintsTheMakersRif() public {
        uint256 rifIn = _rifFor(100e6, 0);
        uint256 usdrifOut = 99e18;
        Order memory o = _order(maker, 7, RIF, rifIn, USDRIF, usdrifOut);
        _fund(maker, RIF, rifIn);
        uint256 mintFee = IMocFees(MOC_QUEUE).getExecFee(3);
        vm.prank(operator);
        (, uint256 opId) =
            inv.fill{value: mintFee}(_one(_leg(o, makerPk, rifIn, usdrifOut)), _noPermits(), MocOp(2, 99e18, type(uint256).max, 0));
        assertGt(opId, 0);
        assertEq(IERC20(USDRIF).balanceOf(maker), usdrifOut);
        _assertEmpty();
    }

    /// Kind 2: a RIF buy whose USD₮0 is swapped to USDRIF after the fill (v1's float shape).
    function test_swapProceeds_rifBuyPaidInUsd0() public {
        uint256 rifOut = _rifFor(100e6, 150);
        Order memory o = _order(maker, 8, USDT0, 100e6, RIF, rifOut);
        _fund(maker, USDT0, 100e6);
        FillLeg memory f = _leg(o, makerPk, 100e6, rifOut);
        f.kind = 2;
        f.swap = RedeemSwapLeg(
            SWAP_ROUTER_02,
            USDT0,
            0,
            abi.encodeCall(
                ISwapRouter02V2.exactInputSingle,
                (ISwapRouter02V2.ExactInputSingleParams(USDT0, USDRIF, 500, address(inv), 100e6, 0, 0))
            )
        );
        vm.prank(operator);
        inv.fill{value: fee}(_one(f), _noPermits(), MocOp(1, type(uint256).max, rifOut, 0));
        assertEq(IERC20(RIF).balanceOf(maker), rifOut);
        _assertEmpty();
    }

    // ──────────────────── the bounds ────────────────────

    /// RIF out worth more than what came in, at MoC's price: refused.
    function test_rifPayoutAboveMocValue_reverts() public {
        uint256 rifOut = _rifFor(100e6, 0) * 101 / 100;
        Order memory o = _order(maker, 9, USDT0, 100e6, RIF, rifOut);
        _fund(maker, USDT0, 100e6);
        FillLeg[] memory fs = _one(_leg(o, makerPk, 100e6, rifOut));
        vm.prank(operator);
        vm.expectPartialRevert(RootstockRedeemSolver.BelowMocValue.selector);
        inv.fill(fs, _noPermits(), _noOp());
    }

    function test_maxSpent_bounds_theOperatorsQuote() public {
        uint256 rifOut = _rifFor(100e6, 50);
        Order memory o = _order(maker, 10, USDT0, 100e6, RIF, rifOut);
        _fund(maker, USDT0, 100e6);
        FillLeg memory f = _leg(o, makerPk, 100e6, rifOut);
        f.maxSpent = rifOut - 1;
        FillLeg[] memory fs = _one(f);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(RootstockRedeemSolver.SpentAboveOperatorBound.selector, rifOut, rifOut - 1));
        inv.fill(fs, _noPermits(), _noOp());
    }

    function test_windowBudget_bindsAcrossFills() public {
        inv.setOutflowLimit(RIF, _rifFor(150e6, 0));
        uint256 rifOut = _rifFor(100e6, 50);
        _fund(maker, USDT0, 200e6);
        FillLeg[] memory first = _one(_leg(_order(maker, 11, USDT0, 100e6, RIF, rifOut), makerPk, 100e6, rifOut));
        FillLeg[] memory second = _one(_leg(_order(maker, 12, USDT0, 100e6, RIF, rifOut), makerPk, 100e6, rifOut));
        vm.startPrank(operator);
        inv.fill(first, _noPermits(), _noOp());
        vm.expectPartialRevert(RootstockRedeemSolver.OutflowWindowExceeded.selector);
        inv.fill(second, _noPermits(), _noOp());
        vm.stopPrank();
    }

    function test_unpricedPair_reverts() public {
        Order memory o = _order(maker, 13, USDRIF, 10e18, RIF, 1);
        _fund(maker, USDRIF, 10e18);
        inv.setFillRoute(RIF, USDRIF, 0);
        FillLeg[] memory fs = _one(_leg(o, makerPk, 10e18, 1));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(RootstockRedeemSolver.FillRouteNotAllowed.selector, RIF, USDRIF));
        inv.fill(fs, _noPermits(), _noOp());
    }

    function test_onlyOperator_and_owner() public {
        vm.prank(maker2);
        vm.expectRevert(RootstockRedeemSolver.NotOperator.selector);
        inv.fill(new FillLeg[](0), _noPermits(), _noOp());
        vm.prank(operator);
        vm.expectRevert(RootstockRedeemSolver.NotOwner.selector);
        inv.setFunder(operator);
        vm.prank(operator);
        vm.expectRevert(RootstockRedeemSolver.NotOwner.selector);
        inv.withdraw(RIF, 1, operator);
    }

    /// Overpaying the exec fee: the rest goes to the funder with the tokens.
    function test_leftoverNative_sweptToFunder() public {
        uint256 before = funder.balance;
        vm.prank(operator);
        inv.fill{value: fee + 1 gwei}(new FillLeg[](0), _noPermits(), MocOp(1, 10e18, 0, 10e18));
        assertEq(funder.balance, before + 1 gwei);
        _assertEmpty();
    }

    function test_noFunder_noDraw() public {
        inv.setFunder(address(0));
        Order memory o = _order(maker, 14, USDT0, 10e6, RIF, _rifFor(10e6, 50));
        _fund(maker, USDT0, 10e6);
        FillLeg[] memory fs = _one(_leg(o, makerPk, 10e6, 1));
        vm.prank(operator);
        vm.expectRevert(RootstockRedeemSolver.NoFunder.selector);
        inv.fill(fs, _noPermits(), _noOp());
    }
    // ──────────────────── gas: v1 vs v2 on the same RIF buy ────────────────────

    /// The same $100 USD₮0 → RIF buy, redemption-backed, on v1 (`executeFillSwapAndRedeem`:
    /// the RIF borrowed, the maker's USD₮0 swapped to USDRIF and redeemed) and on v2 (the RIF
    /// borrowed, the funder's USDRIF redeemed, no swap, all swept back). Execution gas of the
    /// solver call only (no 21k base, no calldata), both warm on the same fork state.
    function test_gas_v1_vs_v2_rifBuy() public {
        uint256 rifOut = _rifFor(100e6, 150);
        uint256 gasV1 = _gasV1(rifOut);
        uint256 gasV2 = _gasV2(rifOut, true);
        uint256 gasV2NoOp = _gasV2(rifOut, false);
        emit log_named_uint("v1 fill + swap + redeem", gasV1);
        emit log_named_uint("v2 fill + redeem (funder USDRIF)", gasV2);
        emit log_named_uint("v2 fill, no op (batch policy)", gasV2NoOp);
        assertLt(gasV2, gasV1, "v2 is cheaper than v1 for the same redemption-backed fill");
    }

    /// @dev v1, configured as live: funder = the operator's wallet, the RIF float lent.
    function _gasV1(uint256 rifOut) internal returns (uint256) {
        RootstockInventorySolver v1 =
            new RootstockInventorySolver(address(permit3), address(settlement), SWAP_ROUTER_02, MOC_CORE, MOC_QUEUE, USDRIF, USDT0);
        v1.setOperator(operator, true);
        v1.setFunder(funder);
        v1.setupTokenApproval(RIF);
        v1.setFillRoute(RIF, USDRIF, 1);
        v1.setMaxOutflowPerFill(RIF, type(uint96).max);
        v1.setOutflowLimit(RIF, type(uint96).max);
        vm.deal(address(v1), 1 ether);
        vm.prank(funder);
        IERC20(RIF).approve(address(v1), type(uint256).max);
        Order memory o = _order(maker, 100, USDT0, 100e6, RIF, rifOut);
        _fund(maker, USDT0, 100e6);
        bytes memory sig = _signAs(makerPk, o);
        RootstockInventorySolver.SwapLeg memory sw = RootstockInventorySolver.SwapLeg(
            SWAP_ROUTER_02,
            USDT0,
            0,
            abi.encodeCall(
                ISwapRouter02V2.exactInputSingle,
                (ISwapRouter02V2.ExactInputSingleParams(USDT0, USDRIF, 500, address(v1), 100e6, 99e18, 0))
            )
        );
        vm.prank(operator);
        uint256 g = gasleft();
        v1.executeFillSwapAndRedeem(o, sig, 100e6, NO_BOUND, rifOut, rifOut, sw);
        return g - gasleft();
    }

    function _gasV2(uint256 rifOut, bool redeem) internal returns (uint256) {
        uint256 nonce = redeem ? 100 : 101;
        _fund(maker2, USDT0, 100e6);
        FillLeg[] memory fs = _one(_leg(_order(maker2, nonce, USDT0, 100e6, RIF, rifOut), maker2Pk, 100e6, rifOut));
        MocOp memory op = redeem ? MocOp(1, 100e18, rifOut, 100e18) : _noOp();
        uint256 value = redeem ? fee : 0;
        vm.prank(operator);
        uint256 g = gasleft();
        inv.fill{value: value}(fs, _noPermits(), op);
        return g - gasleft();
    }
}
