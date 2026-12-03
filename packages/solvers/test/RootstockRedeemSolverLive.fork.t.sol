// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";

import {PackedEncode} from "@coretest/shared/PackedEncode.sol";
import {Order, Settlement} from "@core/settlement/Settlement.sol";
import {
    RootstockRedeemSolver,
    FillLeg,
    MakerPermit,
    MocOp,
    RedeemSwapLeg
} from "@solvers/inventory/RootstockRedeemSolver.sol";

import {RootstockSolverSetup} from "../script/DeployRootstockInventorySolver.s.sol";
import {RootstockRedeemSetup} from "../script/DeployRootstockRedeemSolver.s.sol";

interface ILiveLensV2 {
    function hashOrder(Order calldata order) external pure returns (bytes32);
}

interface IMocLiveV2 {
    function getPACtp(address tp) external view returns (uint256);
    function getExecFee(uint8 operType) external view returns (uint256);
    function firstOperId() external view returns (uint256);
    function execute() external;
}

interface IPermitToken {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function nonces(address owner) external view returns (uint256);
}

/// @notice The redeem solver v2 against the LIVE Rootstock beta core (Settlement `0xe6ED…ddf5`,
///         Permit3, MoC), deployed and configured by the deploy script's own library, at a
///         block right after the first v1 redemption-backed fill (2026-12-03). The app's
///         market order shape (pull, fill-once, decaying), a gasless maker, the operator's
///         real wallet as the treasury. Task 34, launch gate D (fork half).
contract RootstockRedeemSolverLiveForkTest is Test {
    uint256 internal constant PIN = 9_465_400;
    uint256 internal constant MIN_GAS_PRICE = 23_696_000;
    Settlement internal constant SETTLEMENT = Settlement(payable(RootstockSolverSetup.SETTLEMENT));
    ILiveLensV2 internal constant LENS = ILiveLensV2(0xF9e905EdCC376FDaBF62Ca0966624611721C5206);
    address internal constant DEPLOYER = 0x00001d4754680958E7f8fe42D60842Ebde4Cb30D;
    address internal constant MOC_GUARD = 0x0237Ad1f0831b479a344E56646BC48B0885cF46F;
    address internal constant PEGGED_PROVIDER = 0x6A343488338b944C6FcC89906646FaC1e8E91cE5;
    /// @dev Token faucets: Oku USDRIF/USD₮0 0.05 % and RIF/USD₮0 0.3 %.
    address internal constant USDRIF_POOL = 0xD845702af381f0405661747a6a20bde0401A19d6;
    address internal constant RIF_POOL = 0x57079B2d3071EB06CCE6dbAFb9b0306BCC49B020;
    address internal constant USDRIF = RootstockSolverSetup.USDRIF;
    address internal constant USDT0 = RootstockSolverSetup.USDT0;
    address internal constant RIF = RootstockSolverSetup.RIF;
    address internal constant OPERATOR = RootstockSolverSetup.OPERATOR;
    bytes32 internal constant PERMIT_TH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    uint256 internal makerPk = 0xA11CE6;
    address internal maker;
    RootstockRedeemSolver internal inv;
    bool internal live;

    function setUp() public {
        live = _fork();
        if (!live) return;
        vm.fee(MIN_GAS_PRICE);
        maker = vm.addr(makerPk);
        RootstockRedeemSetup.Params memory p = RootstockRedeemSetup.defaults();
        vm.startPrank(DEPLOYER);
        inv = RootstockRedeemSetup.deploy();
        RootstockRedeemSetup.configure(inv, p);
        vm.stopPrank();
        RootstockRedeemSetup.check(inv, p, DEPLOYER);

        // The treasury: the operator's real wallet, topped up from the pools, approved.
        vm.startPrank(USDRIF_POOL);
        IERC20(USDT0).transfer(OPERATOR, 500e6);
        IERC20(USDRIF).transfer(OPERATOR, 500e18);
        vm.stopPrank();
        vm.prank(RIF_POOL);
        IERC20(RIF).transfer(OPERATOR, 20_000e18);
        vm.deal(OPERATOR, 0.01 ether);
        vm.startPrank(OPERATOR);
        IERC20(USDT0).approve(address(inv), type(uint256).max);
        IERC20(USDRIF).approve(address(inv), type(uint256).max);
        IERC20(RIF).approve(address(inv), type(uint256).max);
        vm.stopPrank();
    }

    function _fork() internal returns (bool) {
        string[4] memory urls = [
            vm.envOr("RSK_FORK_URL", string("")),
            vm.envOr("RSK_RPC_URL", string("")),
            "https://public-node.rsk.co",
            "https://rootstock.drpc.org"
        ];
        for (uint256 i; i < urls.length; i++) {
            if (bytes(urls[i]).length == 0) continue;
            try vm.createSelectFork(urls[i], PIN) {
                return true;
            } catch {}
        }
        return false;
    }

    /// @dev The app's MARKET ticket: decaying output over 60 s, expiry +300 s, fill-once, pull.
    function _market(address tokenIn, uint256 amountIn, address tokenOut, uint256 outStart, uint256 outFloor)
        internal
        view
        returns (Order memory)
    {
        uint256 timing = uint256(block.timestamp) | (uint256(60) << 32) | (uint256(1) << 100)
            | (uint256(uint48(block.timestamp + 300)) << 160);
        return Order({
            params: 0,
            pricingModule: address(0),
            maker: maker,
            nonce: nonceSeq,
            legsIn: PackedEncode.oneLegIn(tokenIn, amountIn, 0),
            legsOut: PackedEncode.oneLegOut(tokenOut, outStart, outFloor, address(0)),
            timing: timing,
            exclusiveFiller: address(0),
            minFillAnchor: 0,
            curve: PackedEncode.noCurve(),
            items: PackedEncode.noItems(),
            validators: PackedEncode.noValidators(),
            invariants: PackedEncode.noValidators(),
            fillModule: address(0),
            fillTotal: 0
        });
    }

    function _sign(Order memory o) internal view returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", SETTLEMENT.DOMAIN_SEPARATOR(), LENS.hashOrder(o)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev The gasless maker's one other signature: USD₮0's ERC-2612 permit to Settlement.
    function _permit(uint256 value) internal view returns (MakerPermit[] memory ps) {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                IPermitToken(USDT0).DOMAIN_SEPARATOR(),
                keccak256(abi.encode(PERMIT_TH, maker, address(SETTLEMENT), value, IPermitToken(USDT0).nonces(maker), deadline))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, digest);
        ps = new MakerPermit[](1);
        ps[0] = MakerPermit(USDT0, maker, value, deadline, v, r, s);
    }

    function _assertEmpty() internal view {
        assertEq(IERC20(USDT0).balanceOf(address(inv)), 0, "no USD0 left");
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), 0, "no USDRIF left");
        assertEq(IERC20(RIF).balanceOf(address(inv)), 0, "no RIF left");
        assertEq(address(inv).balance, 0, "no RBTC left");
    }

    function _executeQueue(uint256 opId) internal {
        vm.mockCall(PEGGED_PROVIDER, abi.encodeWithSignature("peek()"), abi.encode(bytes32(uint256(1e18)), true));
        vm.roll(block.number + 10);
        IMocLiveV2(MOC_GUARD).execute();
        assertGt(IMocLiveV2(RootstockSolverSetup.MOC_QUEUE).firstOperId(), opId, "op executed");
    }

    /// The M1 path as the app signs it, gasless: a $70 USD₮0 → RIF market ticket, one tx:
    /// the permit, the RIF from the operator's wallet, the operator's USDRIF redeemed, the
    /// USD₮0 to the operator, the contract empty; the refill lands and is swept back.
    uint256 internal rifStart;
    uint256 internal opRif;
    uint256 internal nonceSeq = (uint256(1) << 8) | 9;

    /// Gas: the first fill on a fresh contract pays cold first-writes (its outflow windows);
    /// the second, a different maker nonce in a later block, is the steady state.
    function test_live_gas_steadyState() public {
        if (!live) return vm.skip(true);
        _gaslessRifBuy(70e6);
        vm.roll(block.number + 1);
        nonceSeq += 1;
        _gaslessRifBuy(70e6);
    }

    function test_live_gaslessRifBuy_redemptionBacked_oneTx() public {
        if (!live) return vm.skip(true);
        uint256 opId = _gaslessRifBuy(70e6);
        _executeQueue(opId);
        uint256 landed = IERC20(RIF).balanceOf(address(inv));
        assertGe(landed, rifStart, "the refill covers the payout");
        address[] memory ts = new address[](3);
        (ts[0], ts[1], ts[2]) = (RIF, USDRIF, USDT0);
        vm.prank(OPERATOR);
        inv.sweepToFunder(ts);
        assertEq(IERC20(RIF).balanceOf(OPERATOR), opRif - rifStart + landed, "refill back in the treasury");
        _assertEmpty();
    }

    /// @dev The M1 path as the app signs it, gasless: a USD₮0 → RIF market ticket, one tx —
    ///      the permit, the RIF from the operator's wallet, the operator's USDRIF redeemed,
    ///      the USD₮0 to the operator, the contract empty.
    function _gaslessRifBuy(uint256 usd) internal returns (uint256 opId) {
        uint256 pACtp = IMocLiveV2(RootstockSolverSetup.MOC_CORE).getPACtp(USDRIF);
        rifStart = (usd * 1e30 / pACtp) * 9_950 / 10_000;
        Order memory o = _market(USDT0, usd, RIF, rifStart, rifStart * 9_959 / 10_000);
        vm.prank(USDRIF_POOL);
        IERC20(USDT0).transfer(maker, usd);
        FillLeg[] memory fs = new FillLeg[](1);
        fs[0] = FillLeg(o, _sign(o), usd, rifStart, 0, rifStart, RedeemSwapLeg(address(0), address(0), 0, ""));
        uint256 qTP = rifStart * pACtp / 1e18 * 10_000 / 9_960 + 1;
        MocOp memory op = MocOp(1, qTP, rifStart, qTP);
        MakerPermit[] memory ps = _permit(usd);
        uint256 fee = IMocLiveV2(RootstockSolverSetup.MOC_QUEUE).getExecFee(4);
        opRif = IERC20(RIF).balanceOf(OPERATOR);
        uint256 opUsd0 = IERC20(USDT0).balanceOf(OPERATOR);
        uint256 makerRif = IERC20(RIF).balanceOf(maker);

        vm.prank(OPERATOR);
        uint256 g = gasleft();
        uint256[][] memory paid;
        (paid, opId) = inv.fill{value: fee}(fs, ps, op);
        emit log_named_uint("live v2 gasless RIF buy + redemption, solver call gas", g - gasleft());

        assertEq(paid[0][0], rifStart, "decay not started: the maker gets the quote");
        assertEq(IERC20(RIF).balanceOf(maker), makerRif + rifStart, "maker holds the RIF");
        assertEq(IERC20(USDT0).balanceOf(OPERATOR), opUsd0 + usd, "maker's USD0 in the treasury");
        assertEq(IERC20(RIF).balanceOf(OPERATOR), opRif - rifStart, "RIF from the treasury");
        _assertEmpty();
    }

    /// A USDRIF sell: USD₮0 from the treasury, the maker's USDRIF redeemed in the same tx.
    function test_live_usdrifSell_redeemsTheMakers() public {
        if (!live) return vm.skip(true);
        Order memory o = _market(USDRIF, 100e18, USDT0, 99.4e6, 99e6);
        vm.prank(USDRIF_POOL);
        IERC20(USDRIF).transfer(maker, 100e18);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 100e18);
        FillLeg[] memory fs = new FillLeg[](1);
        fs[0] = FillLeg(o, _sign(o), 100e18, 99.4e6, 0, 99.4e6, RedeemSwapLeg(address(0), address(0), 0, ""));
        uint256 fee = IMocLiveV2(RootstockSolverSetup.MOC_QUEUE).getExecFee(4);
        vm.prank(OPERATOR);
        (, uint256 opId) = inv.fill{value: fee}(fs, new MakerPermit[](0), MocOp(1, type(uint256).max, 0, 0));
        assertGt(opId, 0, "redemption queued");
        assertEq(IERC20(USDT0).balanceOf(maker), 99.4e6);
        _assertEmpty();
    }
}
