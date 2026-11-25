// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";

import {PackedEncode} from "@coretest/shared/PackedEncode.sol";
import {Order, Settlement} from "@core/settlement/Settlement.sol";
import {UsdrifInventorySolver} from "@solvers/inventory/UsdrifInventorySolver.sol";

import {UsdrifSolverSetup} from "../script/DeployUsdrifInventorySolver.s.sol";

interface ILiveLens {
    function hashOrder(Order calldata order) external pure returns (bytes32);
}

interface IMocCorePrice {
    function getPACtp(address tp) external view returns (uint256);
}

interface IMocQueueLive {
    function firstOperId() external view returns (uint256);
    function getExecFee(uint8 operType) external view returns (uint256);
}

interface IMocGuardLive {
    function execute() external;
}

/// @title UsdrifInventorySolverLiveForkTest
/// @notice Task 32 Part 1, A.1–A.2: the {UsdrifInventorySolver} against the LIVE
///         Rootstock beta core — Settlement `0xe6ED…ddf5` (built from b23ec90, still
///         the deployed one), its lens for the order hash and the live MoC — rather
///         than a fresh Settlement compiled from this tree, which is what the
///         older suites (`UsdrifInventorySolver.t.sol`, `…Audit.t.sol`, block
///         8,920,000) fill against. Proves the solver's `fill` / packed-`Order` ABI
///         and its Permit3 pull grant work against the deployed bytecode.
///
///         The instance is deployed and configured by the SAME library the deploy
///         script broadcasts ({UsdrifSolverSetup}), from the recorded deployer.
///
///         The orders are the two the app signs on the `rsk-30-usdrif-usd0` market
///         (`marketSolvers: "pull"`, packages/app/.env.production): PLAIN PULL
///         delivery, `exclusiveFiller = 0`, one USDRIF input leg, one USD₮0 output leg
///         to the maker, no items, funded by a DIRECT `approve(Settlement, exact)`
///         (lib/funding.ts) — a MARKET ticket (decaying output, 60 s decay, 300 s TTL,
///         fill-once, word-packed nonce: lib/plan.ts, lib/nonces.ts) and a LIMIT order
///         (fixed legs, 1-day TTL, partial fills allowed).
///
///      Pinned block 9,443,000 (2026-11-25; pACtp 4.8455e16, exec fee 121,491 +
///      255,000 gas × 23.696 Mwei). Runs against `RSK_FORK_URL` / `RSK_RPC_URL`, else
///      the public node; SKIPPED when no RPC answers:
///        FOUNDRY_PROFILE=solvers forge test --match-path '*UsdrifInventorySolverLive*' -vv
contract UsdrifInventorySolverLiveForkTest is Test {
    uint256 internal constant PIN = 9_443_000;
    /// @dev The pinned block's `minimumGasPrice` — what BASEFEE returns on Rootstock
    ///      (RSKIP-412). Forge forks read no basefee from an RSK header, so the MoC exec
    ///      fee would be 0 without it.
    uint256 internal constant MIN_GAS_PRICE = 23_696_000;

    Settlement internal constant SETTLEMENT = Settlement(payable(UsdrifSolverSetup.SETTLEMENT));
    ILiveLens internal constant LENS = ILiveLens(0xF9e905EdCC376FDaBF62Ca0966624611721C5206);
    address internal constant DEPLOYER = 0x00001d4754680958E7f8fe42D60842Ebde4Cb30D;
    address internal constant MOC_GUARD = 0x0237Ad1f0831b479a344E56646BC48B0885cF46F;
    /// @dev Oku USDRIF/USD₮0 0.05 % — the market's pool, used as a token faucet only.
    address internal constant USDRIF_POOL = 0xD845702af381f0405661747a6a20bde0401A19d6;

    address internal constant USDRIF = UsdrifSolverSetup.USDRIF;
    address internal constant USDT0 = UsdrifSolverSetup.USDT0;
    address internal constant RIF = UsdrifSolverSetup.RIF;

    uint8 internal constant OPER_REDEEM_TP = 4;
    /// @dev MoC's 0.2 % redeem fee and the filler's default REDEEM_SLIPPAGE_BPS — the
    ///      `qACmin` the `redeem` strategy (packages/beta-filler) computes.
    uint256 internal constant MOC_FEE_BPS = 20;
    uint256 internal constant SLIPPAGE_BPS = 50;

    uint256 internal constant FLOAT_USDT0 = 2_000e6;

    uint256 internal makerPk = 0xA11CE5;
    address internal maker;
    UsdrifInventorySolver internal inv;
    UsdrifSolverSetup.Params internal p;
    bool internal live;

    function setUp() public {
        live = _fork();
        if (!live) return;
        vm.fee(MIN_GAS_PRICE);
        maker = vm.addr(makerPk);
        p = UsdrifSolverSetup.defaults();

        // Deploy + configure exactly as the script does, as the recorded deployer.
        vm.startPrank(DEPLOYER);
        inv = UsdrifSolverSetup.deploy();
        UsdrifSolverSetup.configure(inv, p);
        vm.stopPrank();
        UsdrifSolverSetup.check(inv, p, DEPLOYER);

        // Fund it (A.6): the USD₮0 float and an RBTC float for exec fees.
        vm.prank(USDRIF_POOL);
        IERC20(USDT0).transfer(address(inv), FLOAT_USDT0);
        vm.deal(address(inv), 0.001 ether);

        // The maker: USDRIF, and the app's DIRECT funding approval of exactly the input.
        vm.prank(USDRIF_POOL);
        IERC20(USDRIF).transfer(maker, 2_000e18);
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

    // ──────────────────── The app's two order shapes ────────────────────

    /// @dev MARKET ticket (lib/plan.ts): SELL, decaying output `start → end` over 60 s
    ///      from now, expiry now + 300 s, fill-once (bit 100), word-packed nonce.
    function _marketOrder(uint256 usdrifIn, uint256 outStart, uint256 outFloor) internal view returns (Order memory o) {
        uint256 timing = uint256(block.timestamp) | (uint256(60) << 32) // decay start, duration
            | (uint256(1) << 100) // fill-once
            | (uint256(uint48(block.timestamp + 300)) << 160); // expiry
        o = _order(usdrifIn, outStart, outFloor, timing, (uint256(1) << 8) | 7);
    }

    /// @dev LIMIT order: fixed output (`end == 0`), 1-day expiry, random nonce.
    function _limitOrder(uint256 usdrifIn, uint256 out) internal view returns (Order memory o) {
        o = _order(usdrifIn, out, 0, uint256(uint48(block.timestamp + 1 days)) << 160, 0x5eed_1234_5678);
    }

    function _order(uint256 usdrifIn, uint256 outStart, uint256 outEnd, uint256 timing, uint256 nonce)
        internal
        view
        returns (Order memory)
    {
        return Order({
            params: 0,
            pricingModule: address(0),
            maker: maker,
            nonce: nonce,
            legsIn: PackedEncode.oneLegIn(USDRIF, usdrifIn, 0),
            legsOut: PackedEncode.oneLegOut(USDT0, outStart, outEnd, address(0)),
            timing: timing,
            exclusiveFiller: address(0), // plain pull: the "pull" market names no filler
            minFillAnchor: 0,
            curve: PackedEncode.noCurve(),
            items: PackedEncode.noItems(),
            validators: PackedEncode.noValidators(),
            invariants: PackedEncode.noValidators(),
            fillModule: address(0),
            fillTotal: 0
        });
    }

    /// @dev Signed against the LIVE domain and the LIVE lens's struct hash — the
    ///      deployed encoding, not this tree's.
    function _sign(Order memory o) internal view returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", SETTLEMENT.DOMAIN_SEPARATOR(), LENS.hashOrder(o)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev The filler's `qACmin`: RIF at MoC's EXECUTION price (`getPACtp`, not the
    ///      provider's `peek()`), less the 0.2 % fee and the slippage allowance.
    function _qACmin(uint256 qTP) internal view returns (uint256) {
        uint256 pACtp = IMocCorePrice(UsdrifSolverSetup.MOC_CORE).getPACtp(USDRIF);
        return (qTP * 1e18 / pACtp) * (10_000 - MOC_FEE_BPS - SLIPPAGE_BPS) / 10_000;
    }

    struct Initiated {
        bool seen;
        uint256 opId;
        uint256 qTP;
        uint256 qACmin;
        uint256 execFee;
    }

    function _initiated(Vm.Log[] memory logs) internal view returns (Initiated memory r) {
        bytes32 sig = UsdrifInventorySolver.RedemptionInitiated.selector;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(inv) || logs[i].topics[0] != sig) continue;
            r.seen = true;
            r.opId = uint256(logs[i].topics[1]);
            (r.qTP, r.qACmin, r.execFee) = abi.decode(logs[i].data, (uint256, uint256, uint256));
        }
    }

    /// @dev Fill + redeem in ONE call (one tx), then every Part 1 A.2 assertion.
    function _fillAndRedeem(Order memory o, uint256 fillIn, uint256 maxSpent, uint256 floor)
        internal
        returns (uint256 paid, uint256 opId)
    {
        bytes memory sig = _sign(o);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), fillIn);
        uint256 makerUsdt0 = IERC20(USDT0).balanceOf(maker);
        uint256 qACmin = _qACmin(fillIn);
        uint256 fee = IMocQueueLive(UsdrifSolverSetup.MOC_QUEUE).getExecFee(OPER_REDEEM_TP);
        assertEq(fee, (121_491 + 255_000) * MIN_GAS_PRICE, "exec fee = (execCost + 255,000) x basefee");
        uint256 rbtc = address(inv).balance;

        vm.recordLogs();
        vm.prank(p.operator);
        uint256[] memory paidArr;
        uint256 g0 = gasleft();
        (paidArr, opId) = inv.executeFillAndRedeem(o, sig, fillIn, maxSpent, qACmin);
        emit log_named_uint("executeFillAndRedeem execution gas (same-tx, warm test account)", g0 - gasleft());
        Initiated memory ev = _initiated(vm.getRecordedLogs());
        paid = paidArr[0];

        assertGe(IERC20(USDT0).balanceOf(maker) - makerUsdt0, floor, "maker paid at least the signed floor");
        assertEq(IERC20(USDT0).balanceOf(maker) - makerUsdt0, paid, "maker received exactly what the fill paid");
        assertTrue(ev.seen, "RedemptionInitiated emitted in the fill's own tx");
        assertEq(ev.opId, opId, "event opId = returned opId");
        assertEq(ev.qTP, fillIn, "the whole received USDRIF is redeemed");
        assertEq(ev.qACmin, qACmin, "qACmin as sent");
        assertEq(ev.execFee, fee, "exec fee paid");
        assertEq(rbtc - address(inv).balance, fee, "exactly the exec fee left the RBTC float");
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), 0, "solver holds 0 USDRIF after the fill");
        assertGe(opId, IMocQueueLive(UsdrifSolverSetup.MOC_QUEUE).firstOperId(), "op queued, not yet executed");
    }

    /// @dev Roll (no warp: the oracles stay fresh) and drive the queue through the
    ///      PERMISSIONLESS guard entry, as anyone could. The floor is 3 blocks in the
    ///      steady state, but on a fork the guard measures from the OLDEST price
    ///      publication, which stops moving once the fork freezes the oracles: at this
    ///      pin +4 blocks executed nothing (the call returns quietly), +10 executes.
    function _executeQueue(uint256 opId) internal {
        vm.roll(block.number + 10);
        IMocGuardLive(MOC_GUARD).execute();
        assertGt(IMocQueueLive(UsdrifSolverSetup.MOC_QUEUE).firstOperId(), opId, "op executed (dequeued)");
    }

    // ──────────────────── Tests ────────────────────

    /// MARKET ticket, filled at the start of its decay (the maker gets the ambition).
    function test_live_marketTicket_fillAndRedeem_deliversRif() public {
        if (!live) return vm.skip(true);
        uint256 usdrifIn = 100e18;
        Order memory o = _marketOrder(usdrifIn, 99.6e6, 99.1e6);
        (uint256 paid, uint256 opId) = _fillAndRedeem(o, usdrifIn, 99.6e6, 99.1e6);
        assertEq(paid, 99.6e6, "decay not started yet: the ambition is paid");
        uint256 qACmin = _qACmin(usdrifIn);
        _executeQueue(opId);
        assertGe(IERC20(RIF).balanceOf(address(inv)), qACmin, "queue delivered RIF to the solver, above qACmin");
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), 0, "nothing refunded: the op succeeded");
    }

    /// The same ticket 45 s into its decay: the core prices it down the curve, the
    /// maker still receives at least the floor, and `maxSpent` (the operator's quote)
    /// bounds what leaves inventory.
    function test_live_marketTicket_midDecay() public {
        if (!live) return vm.skip(true);
        uint256 usdrifIn = 250e18;
        Order memory o = _marketOrder(usdrifIn, 249e6, 247.5e6);
        vm.warp(block.timestamp + 45);
        (uint256 paid,) = _fillAndRedeem(o, usdrifIn, 249e6, 247.5e6);
        assertLt(paid, 249e6, "priced down the decay");
    }

    /// LIMIT order (fixed legs), filled partially — the strategy fills what the
    /// maker's balance and the per-fill cap allow.
    function test_live_limitOrder_partialFillAndRedeem() public {
        if (!live) return vm.skip(true);
        Order memory o = _limitOrder(1_000e18, 997e6);
        (uint256 paid, uint256 opId) = _fillAndRedeem(o, 400e18, 398.8e6, 398.8e6);
        assertEq(paid, 398.8e6, "pro-rata of the fixed limit price");
        _executeQueue(opId);
        assertGt(IERC20(RIF).balanceOf(address(inv)), 0, "RIF delivered");
    }

    /// A DIRECT (delta-verify, timing bit 104) order naming the solver — the shape a
    /// `marketSolvers: "<solver address>"` market would sign. Exercises the OTHER
    /// entry of the live core, `fillWithCallback(…, CallbackMode.PreDeliveryTyped)`,
    /// with the solver's delivery callback run by the live executor.
    function test_live_directOrder_fillWithCallbackAndRedeem() public {
        if (!live) return vm.skip(true);
        Order memory o = _limitOrder(150e18, 149.5e6);
        o.timing |= uint256(1) << 104;
        o.exclusiveFiller = address(inv);
        (uint256 paid,) = _fillAndRedeem(o, 150e18, 149.5e6, 149.5e6);
        assertEq(paid, 149.5e6, "delivered by the solver's callback, verified by the core's delta");
    }

    /// The $1k per-fill cap (`setMaxOutflowPerFill`) refuses a larger payout even
    /// at a fine price: the beta cap holds on the contract, not only in the filler.
    function test_live_aboveTheBetaCap_reverts() public {
        if (!live) return vm.skip(true);
        Order memory o = _limitOrder(1_200e18, 1_196e6);
        bytes memory sig = _sign(o);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 1_200e18);
        uint256 qACmin = _qACmin(1_200e18);
        vm.prank(p.operator);
        vm.expectRevert(
            abi.encodeWithSelector(UsdrifInventorySolver.OutflowCapExceeded.selector, USDT0, 1_196e6, p.maxFillUsdt0)
        );
        inv.executeFillAndRedeem(o, sig, 1_200e18, type(uint256).max, qACmin);
    }

    /// The operator's `maxSpent` (the quoted payout) is a hard bound on the live core too.
    function test_live_operatorBound_reverts() public {
        if (!live) return vm.skip(true);
        Order memory o = _limitOrder(100e18, 99.7e6);
        bytes memory sig = _sign(o);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 100e18);
        uint256 qACmin = _qACmin(100e18);
        vm.prank(p.operator);
        vm.expectRevert(
            abi.encodeWithSelector(UsdrifInventorySolver.SpentAboveOperatorBound.selector, 99.7e6, 99.6e6)
        );
        inv.executeFillAndRedeem(o, sig, 100e18, 99.6e6, qACmin);
    }

    /// The RIF lands in the solver; option (a) of B.4 moves it to the EOA (the RIF
    /// rail's inventory) with the OWNER's `withdraw` — an operator cannot.
    function test_live_rifWithdrawIsOwnerOnly() public {
        if (!live) return vm.skip(true);
        uint256 usdrifIn = 100e18;
        (, uint256 opId) = _fillAndRedeem(_marketOrder(usdrifIn, 99.6e6, 99.1e6), usdrifIn, 99.6e6, 99.1e6);
        _executeQueue(opId);
        uint256 rif = IERC20(RIF).balanceOf(address(inv));
        vm.prank(p.operator);
        vm.expectRevert(UsdrifInventorySolver.NotOwner.selector);
        inv.withdraw(RIF, rif, p.operator);
        vm.prank(DEPLOYER);
        inv.withdraw(RIF, rif, p.operator);
        assertEq(IERC20(RIF).balanceOf(p.operator) >= rif, true, "RIF moved to the operator EOA");
    }
}
