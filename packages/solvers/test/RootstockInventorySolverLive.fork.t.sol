// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";

import {PackedEncode} from "@coretest/shared/PackedEncode.sol";
import {Order, Settlement} from "@core/settlement/Settlement.sol";
import {RootstockInventorySolver} from "@solvers/inventory/RootstockInventorySolver.sol";

import {RootstockSolverSetup} from "../script/DeployRootstockInventorySolver.s.sol";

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

/// @dev Oku SwapRouter02 (no `deadline` field in the 02 structs).
interface ISwapRouter02Live {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    struct ExactOutputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountOut;
        uint256 amountInMaximum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256);
    function exactOutputSingle(ExactOutputSingleParams calldata p) external payable returns (uint256);
}

/// @title RootstockInventorySolverLiveForkTest
/// @notice Task 32 Part 1, A.1–A.2: the {RootstockInventorySolver} against the LIVE
///         Rootstock beta core — Settlement `0xe6ED…ddf5` (built from b23ec90, still
///         the deployed one), its lens for the order hash and the live MoC — rather
///         than a fresh Settlement compiled from this tree, which is what the
///         older suites (`RootstockInventorySolver.t.sol`, `…Audit.t.sol`, block
///         8,920,000) fill against. Proves the solver's `fill` / packed-`Order` ABI
///         and its Permit3 pull grant work against the deployed bytecode.
///
///         The instance is deployed and configured by the SAME library the deploy
///         script broadcasts ({RootstockSolverSetup}), from the recorded deployer.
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
///        FOUNDRY_PROFILE=solvers forge test --match-path '*RootstockInventorySolverLive*' -vv
contract RootstockInventorySolverLiveForkTest is Test {
    uint256 internal constant PIN = 9_443_000;
    /// @dev The pinned block's `minimumGasPrice` — what BASEFEE returns on Rootstock
    ///      (RSKIP-412). Forge forks read no basefee from an RSK header, so the MoC exec
    ///      fee would be 0 without it.
    uint256 internal constant MIN_GAS_PRICE = 23_696_000;

    Settlement internal constant SETTLEMENT = Settlement(payable(RootstockSolverSetup.SETTLEMENT));
    ILiveLens internal constant LENS = ILiveLens(0xF9e905EdCC376FDaBF62Ca0966624611721C5206);
    address internal constant DEPLOYER = 0x00001d4754680958E7f8fe42D60842Ebde4Cb30D;
    address internal constant MOC_GUARD = 0x0237Ad1f0831b479a344E56646BC48B0885cF46F;
    /// @dev Oku USDRIF/USD₮0 0.05 % — the market's pool, used as a token faucet only.
    address internal constant USDRIF_POOL = 0xD845702af381f0405661747a6a20bde0401A19d6;

    /// @dev See {_executeQueue}.
    address internal constant PEGGED_PROVIDER = 0x6A343488338b944C6FcC89906646FaC1e8E91cE5;
    address internal constant USDRIF = RootstockSolverSetup.USDRIF;
    address internal constant USDT0 = RootstockSolverSetup.USDT0;
    address internal constant RIF = RootstockSolverSetup.RIF;

    uint8 internal constant OPER_REDEEM_TP = 4;
    /// @dev MoC's 0.2 % redeem fee and the filler's default REDEEM_SLIPPAGE_BPS — the
    ///      `qACmin` the `redeem` strategy (packages/beta-filler) computes.
    uint256 internal constant MOC_FEE_BPS = 20;
    uint256 internal constant SLIPPAGE_BPS = 50;

    uint256 internal constant FLOAT_USDT0 = 2_000e6;

    uint256 internal makerPk = 0xA11CE5;
    address internal maker;
    RootstockInventorySolver internal inv;
    RootstockSolverSetup.Params internal p;
    bool internal live;

    function setUp() public {
        live = _fork();
        if (!live) return;
        vm.fee(MIN_GAS_PRICE);
        maker = vm.addr(makerPk);
        p = RootstockSolverSetup.defaults();

        // Deploy + configure exactly as the script does, as the recorded deployer.
        vm.startPrank(DEPLOYER);
        inv = RootstockSolverSetup.deploy();
        RootstockSolverSetup.configure(inv, p);
        vm.stopPrank();
        RootstockSolverSetup.check(inv, p, DEPLOYER);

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
        uint256 pACtp = IMocCorePrice(RootstockSolverSetup.MOC_CORE).getPACtp(USDRIF);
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
        bytes32 sig = RootstockInventorySolver.RedemptionInitiated.selector;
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
        uint256 fee = IMocQueueLive(RootstockSolverSetup.MOC_QUEUE).getExecFee(OPER_REDEEM_TP);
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
        assertGe(opId, IMocQueueLive(RootstockSolverSetup.MOC_QUEUE).firstOperId(), "op queued, not yet executed");
    }

    /// @dev Roll (no warp: the oracles stay fresh) and drive the queue through the
    ///      PERMISSIONLESS guard entry, as anyone could. The floor is 3 blocks in the
    ///      steady state, but on a fork the guard measures from the OLDEST price
    ///      publication, which stops moving once the fork freezes the oracles: at this
    ///      pin +4 blocks executed nothing (the call returns quietly), +10 executes.
    ///
    ///      A mint also reads the 1e18-pegged provider `0x6a34…1ce5`, whose `peek()` goes
    ///      invalid on the frozen fork by +10 (live it is republished; valid at the pin
    ///      and +10, checked 2026-12-01) — MoC fails the op with `MissingProviderPrice`
    ///      and refunds. It is pinned to its live value, as the fork freezes it.
    function _executeQueue(uint256 opId) internal {
        vm.mockCall(PEGGED_PROVIDER, abi.encodeWithSignature("peek()"), abi.encode(bytes32(uint256(1e18)), true));
        vm.roll(block.number + 10);
        IMocGuardLive(MOC_GUARD).execute();
        assertGt(IMocQueueLive(RootstockSolverSetup.MOC_QUEUE).firstOperId(), opId, "op executed (dequeued)");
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
            abi.encodeWithSelector(RootstockInventorySolver.OutflowCapExceeded.selector, USDT0, 1_196e6, p.maxFillUsdt0)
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
            abi.encodeWithSelector(RootstockInventorySolver.SpentAboveOperatorBound.selector, 99.7e6, 99.6e6)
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
        vm.expectRevert(RootstockInventorySolver.NotOwner.selector);
        inv.withdraw(RIF, rif, p.operator);
        vm.prank(DEPLOYER);
        inv.withdraw(RIF, rif, p.operator);
        assertEq(IERC20(RIF).balanceOf(p.operator) >= rif, true, "RIF moved to the operator EOA");
    }

    // ──────────────────── Swap-funded fills (USDRIF → any token) ────────────────────

    address internal constant WRBTC = RootstockSolverSetup.WRBTC;
    address internal constant ROUTER = RootstockSolverSetup.SWAP_ROUTER_02;
    /// @dev Oku USD₮0/WRBTC and USD₮0/RIF, both 0.3 % (the 0.05 % WRBTC pool is empty).
    uint24 internal constant FEE_WRBTC = 3000;
    uint24 internal constant FEE_RIF = 3000;

    /// @dev What `usdt0In` buys of `tokenOut` right now (a swap run and rolled back).
    function _quoteOut(address tokenOut, uint24 fee, uint256 usdt0In) internal returns (uint256 out) {
        uint256 snap = vm.snapshotState();
        vm.startPrank(address(inv));
        IERC20(USDT0).approve(ROUTER, usdt0In);
        out = ISwapRouter02Live(ROUTER).exactInputSingle(
            ISwapRouter02Live.ExactInputSingleParams(USDT0, tokenOut, fee, address(inv), usdt0In, 0, 0)
        );
        vm.stopPrank();
        vm.revertToState(snap);
    }

    /// @dev The swap leg the filler would build: buy EXACTLY `out` with at most `maxIn` USD₮0.
    function _exactOut(address tokenOut, uint24 fee, uint256 out, uint256 maxIn)
        internal
        view
        returns (RootstockInventorySolver.SwapLeg memory)
    {
        return RootstockInventorySolver.SwapLeg({
            venue: ROUTER,
            tokenIn: USDT0,
            amountIn: maxIn,
            data: abi.encodeCall(
                ISwapRouter02Live.exactOutputSingle,
                (ISwapRouter02Live.ExactOutputSingleParams(USDT0, tokenOut, fee, address(inv), out, maxIn, 0))
            )
        });
    }

    function _usdrifFor(Order memory o, address tokenOut, uint256 out) internal pure {
        o.legsOut = PackedEncode.oneLegOut(tokenOut, out, 0, address(0));
    }

    function _swapFillAndRedeem(Order memory o, uint256 fillIn, uint256 maxSpent, RootstockInventorySolver.SwapLeg memory leg)
        internal
        returns (uint256 paid, uint256 opId)
    {
        bytes memory sig = _sign(o);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), fillIn);
        uint256 qACmin = _qACmin(fillIn);
        vm.prank(p.operator);
        uint256 g0 = gasleft();
        uint256[] memory paidArr;
        (paidArr, opId) = inv.executeSwapFillAndRedeem(o, sig, fillIn, maxSpent, qACmin, leg);
        emit log_named_uint("executeSwapFillAndRedeem execution gas", g0 - gasleft());
        paid = paidArr[0];
    }

    /// PULL order selling USDRIF for WRBTC: the solver buys the WRBTC with USD₮0 in the
    /// fill tx (exact output: no dust), pays the maker, and redeems the USDRIF.
    function test_live_swapFill_usdrifToWrbtc_pull() public {
        if (!live) return vm.skip(true);
        uint256 usdrifIn = 100e18;
        uint256 out = _quoteOut(WRBTC, FEE_WRBTC, 99e6); // the maker asks ~99 USD₮0 worth
        Order memory o = _limitOrder(usdrifIn, 0);
        _usdrifFor(o, WRBTC, out);
        uint256 usdt0Before = IERC20(USDT0).balanceOf(address(inv));

        (uint256 paid, uint256 opId) = _swapFillAndRedeem(o, usdrifIn, out, _exactOut(WRBTC, FEE_WRBTC, out, 100e6));

        assertEq(paid, out, "maker paid the signed WRBTC");
        assertEq(IERC20(WRBTC).balanceOf(maker), out, "maker received WRBTC");
        assertEq(IERC20(WRBTC).balanceOf(address(inv)), 0, "exact output: no WRBTC left on the solver");
        uint256 spent = usdt0Before - IERC20(USDT0).balanceOf(address(inv));
        assertLe(spent, 100e6, "USD0 spend within the swap allowance");
        assertGt(spent, 98e6, "priced at market");
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), 0, "the whole USDRIF redeemed in the fill tx");
        _executeQueue(opId);
        assertGe(IERC20(RIF).balanceOf(address(inv)), _qACmin(usdrifIn), "RIF delivered");
    }

    /// DIRECT (delta-verify) order selling USDRIF for RIF, paid by the callback out of
    /// the swap's proceeds (no Settlement grant needed on the callback path).
    function test_live_swapFill_usdrifToRif_direct() public {
        if (!live) return vm.skip(true);
        uint256 usdrifIn = 150e18;
        uint256 out = _quoteOut(RIF, FEE_RIF, 148e6);
        Order memory o = _limitOrder(usdrifIn, 0);
        _usdrifFor(o, RIF, out);
        o.timing |= uint256(1) << 104;
        o.exclusiveFiller = address(inv);
        (uint256 paid,) = _swapFillAndRedeem(o, usdrifIn, out, _exactOut(RIF, FEE_RIF, out, 150e6));
        assertEq(paid, out, "delivered by the callback");
        assertEq(IERC20(RIF).balanceOf(maker), out, "maker received RIF");
    }

    /// The fill may not draw on inventory the swap did not buy: with WRBTC already on
    /// the solver, a swap buying less than the payout reverts.
    function test_live_swapFill_shortSwap_reverts() public {
        if (!live) return vm.skip(true);
        uint256 out = _quoteOut(WRBTC, FEE_WRBTC, 99e6);
        deal(WRBTC, address(inv), out); // pre-existing WRBTC the fill could otherwise use
        Order memory o = _limitOrder(100e18, 0);
        _usdrifFor(o, WRBTC, out);
        bytes memory sig = _sign(o);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 100e18);
        RootstockInventorySolver.SwapLeg memory leg = _exactOut(WRBTC, FEE_WRBTC, out / 2, 100e6);
        uint256 qACmin = _qACmin(100e18);
        vm.prank(p.operator);
        vm.expectRevert(abi.encodeWithSelector(RootstockInventorySolver.SwapShortOfFill.selector, out / 2, out));
        inv.executeSwapFillAndRedeem(o, sig, 100e18, out, qACmin, leg);
    }

    /// The owner's USD₮0 → USDRIF rate holds on the whole swap-funded fill: a swap that
    /// spends more USD₮0 than the USDRIF the fill brings in reverts.
    function test_live_swapFill_overspend_failsRate() public {
        if (!live) return vm.skip(true);
        uint256 out = _quoteOut(WRBTC, FEE_WRBTC, 99e6);
        Order memory o = _limitOrder(100e18, 0);
        _usdrifFor(o, WRBTC, out);
        bytes memory sig = _sign(o);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 100e18);
        // Exact INPUT of 300 USD₮0: buys far more WRBTC than the payout.
        RootstockInventorySolver.SwapLeg memory leg = RootstockInventorySolver.SwapLeg({
            venue: ROUTER,
            tokenIn: USDT0,
            amountIn: 300e6,
            data: abi.encodeCall(
                ISwapRouter02Live.exactInputSingle,
                (ISwapRouter02Live.ExactInputSingleParams(USDT0, WRBTC, FEE_WRBTC, address(inv), 300e6, 0, 0))
            )
        });
        uint256 qACmin = _qACmin(100e18);
        vm.prank(p.operator);
        vm.expectRevert(
            abi.encodeWithSelector(RootstockInventorySolver.FillRateTooLow.selector, 100e18, 300e6, p.fillMinRateWad)
        );
        inv.executeSwapFillAndRedeem(o, sig, 100e18, out, qACmin, leg);
    }

    /// Only whitelisted venues, and the output token must differ from the spend token.
    function test_live_swapFill_guards() public {
        if (!live) return vm.skip(true);
        Order memory o = _limitOrder(100e18, 0);
        _usdrifFor(o, WRBTC, 1e12);
        bytes memory sig = _sign(o);
        RootstockInventorySolver.SwapLeg memory leg = _exactOut(WRBTC, FEE_WRBTC, 1e12, 1e6);
        leg.venue = address(0xBEEF);
        vm.startPrank(p.operator);
        vm.expectRevert(RootstockInventorySolver.AggregatorNotAllowed.selector);
        inv.executeSwapFillAndRedeem(o, sig, 100e18, type(uint256).max, 0, leg);
        leg.venue = ROUTER;
        leg.tokenIn = WRBTC;
        vm.expectRevert(RootstockInventorySolver.UnsupportedFillShape.selector);
        inv.executeSwapFillAndRedeem(o, sig, 100e18, type(uint256).max, 0, leg);
        vm.stopPrank();
        vm.expectRevert(RootstockInventorySolver.NotOperator.selector);
        inv.executeSwapFill(o, sig, 100e18, type(uint256).max, leg);
    }

    // ──────────── RIF out of the float, refilled by swap → redeem (any → RIF) ────────────

    /// @dev Oku USDRIF/USD₮0 0.05 % — the refill swap's pool.
    uint24 internal constant FEE_USDRIF = 500;

    /// @dev A BUY-RIF order: the maker pays `tokenIn` and receives `rifOut` RIF.
    function _buyRif(address tokenIn, uint256 amountIn, uint256 rifOut) internal view returns (Order memory o) {
        o = _limitOrder(amountIn, 0);
        o.legsIn = PackedEncode.oneLegIn(tokenIn, amountIn, 0);
        o.legsOut = PackedEncode.oneLegOut(RIF, rifOut, 0, address(0));
    }

    /// @dev RIF that `usdrif` redeems to at MoC's execution price, less the 0.2 % fee.
    function _rifFor(uint256 usdrif) internal view returns (uint256) {
        uint256 pACtp = IMocCorePrice(RootstockSolverSetup.MOC_CORE).getPACtp(USDRIF);
        return (usdrif * 1e18 / pACtp) * (10_000 - MOC_FEE_BPS) / 10_000;
    }

    function _toUsdrif(uint256 usdt0In) internal view returns (RootstockInventorySolver.SwapLeg memory) {
        return RootstockInventorySolver.SwapLeg({
            venue: ROUTER,
            tokenIn: USDT0,
            amountIn: 0,
            data: abi.encodeCall(
                ISwapRouter02Live.exactInputSingle,
                (ISwapRouter02Live.ExactInputSingleParams(USDT0, USDRIF, FEE_USDRIF, address(inv), usdt0In, 0, 0))
            )
        });
    }

    RootstockInventorySolver.SwapLeg internal noSwap;

    function _fillRif(Order memory o, uint256 fillIn, uint256 rifOut, uint256 qACmin, RootstockInventorySolver.SwapLeg memory leg)
        internal
        returns (uint256 opId)
    {
        bytes memory sig = _sign(o);
        address tokenIn = _legInToken(o);
        deal(tokenIn, maker, fillIn);
        vm.prank(maker);
        IERC20(tokenIn).approve(address(SETTLEMENT), fillIn);
        vm.prank(p.operator);
        uint256 g0 = gasleft();
        (, opId) = inv.executeFillSwapAndRedeem(o, sig, fillIn, rifOut, qACmin, 0, leg);
        emit log_named_uint("executeFillSwapAndRedeem execution gas", g0 - gasleft());
    }

    function _legInToken(Order memory o) internal pure returns (address t) {
        bytes memory b = o.legsIn;
        assembly {
            t := shr(96, mload(add(b, 33))) // [count:1][token:20]…
        }
    }

    /// USD₮0 → RIF: paid from the RIF float, the USD₮0 swapped to USDRIF and redeemed in
    /// the same tx; once the queue runs the float is back at least where it was.
    function test_live_rifFill_usdt0ToRif_refills() public {
        if (!live) return vm.skip(true);
        deal(RIF, address(inv), 30_000e18);
        uint256 usdt0In = 200e6;
        uint256 rifOut = _rifFor(198e18) * 99 / 100; // ~1 % under the MoC refill
        Order memory o = _buyRif(USDT0, usdt0In, rifOut);
        uint256 rifBefore = IERC20(RIF).balanceOf(address(inv));
        uint256 usdt0Before = IERC20(USDT0).balanceOf(address(inv));
        uint256 opId = _fillRif(o, usdt0In, rifOut, rifOut, _toUsdrif(usdt0In));
        assertEq(IERC20(RIF).balanceOf(maker), rifOut, "maker received the RIF");
        assertEq(IERC20(USDT0).balanceOf(address(inv)), usdt0Before, "the maker's USD0 all went to the swap");
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), 0, "the swapped USDRIF all redeemed");
        _executeQueue(opId);
        assertGe(IERC20(RIF).balanceOf(address(inv)), rifBefore, "redemption refilled the RIF float");
    }

    /// USDRIF → RIF needs no swap: the maker's USDRIF is redeemed straight back into RIF.
    function test_live_rifFill_usdrifToRif_noSwap() public {
        if (!live) return vm.skip(true);
        deal(RIF, address(inv), 30_000e18);
        uint256 rifOut = _rifFor(100e18) * 995 / 1000;
        Order memory o = _buyRif(USDRIF, 100e18, rifOut);
        uint256 rifBefore = IERC20(RIF).balanceOf(address(inv));
        uint256 opId = _fillRif(o, 100e18, rifOut, rifOut, noSwap);
        _executeQueue(opId);
        assertGe(IERC20(RIF).balanceOf(address(inv)), rifBefore, "refilled");
    }

    /// The refill must cover the payout: `qACmin` below the RIF paid reverts.
    function test_live_rifFill_qACminBelowPayout_reverts() public {
        if (!live) return vm.skip(true);
        deal(RIF, address(inv), 30_000e18);
        uint256 rifOut = _rifFor(100e18) * 995 / 1000;
        Order memory o = _buyRif(USDRIF, 100e18, rifOut);
        bytes memory sig = _sign(o);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 100e18);
        vm.prank(p.operator);
        vm.expectRevert(abi.encodeWithSelector(RootstockInventorySolver.RefillBelowPayout.selector, rifOut - 1, rifOut));
        inv.executeFillSwapAndRedeem(o, sig, 100e18, rifOut, rifOut - 1, 0, noSwap);
    }

    /// The swap gets an allowance of exactly the fill's input: calldata spending the
    /// solver's own USD₮0 float on top cannot pull it.
    function test_live_rifFill_swapCannotSpendFloat() public {
        if (!live) return vm.skip(true);
        deal(RIF, address(inv), 30_000e18);
        uint256 rifOut = _rifFor(198e18) * 99 / 100;
        Order memory o = _buyRif(USDT0, 200e6, rifOut);
        bytes memory sig = _sign(o);
        deal(USDT0, maker, 200e6);
        vm.prank(maker);
        IERC20(USDT0).approve(address(SETTLEMENT), 200e6);
        RootstockInventorySolver.SwapLeg memory leg = _toUsdrif(1_200e6); // 1,000 USD0 of float on top
        vm.prank(p.operator);
        vm.expectRevert(); // the router's transferFrom: allowance is the 200 USD0 brought
        inv.executeFillSwapAndRedeem(o, sig, 200e6, rifOut, rifOut, 0, leg);
    }

    /// The RIF per-fill cap holds on this path too.
    function test_live_rifFill_aboveCap_reverts() public {
        if (!live) return vm.skip(true);
        deal(RIF, address(inv), 60_000e18);
        uint256 rifOut = p.maxFillRif + 1e18;
        Order memory o = _buyRif(USDRIF, 1_200e18, rifOut);
        bytes memory sig = _sign(o);
        deal(USDRIF, maker, 1_200e18);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 1_200e18);
        vm.prank(p.operator);
        vm.expectRevert(
            abi.encodeWithSelector(RootstockInventorySolver.OutflowCapExceeded.selector, RIF, rifOut, p.maxFillRif)
        );
        inv.executeFillSwapAndRedeem(o, sig, 1_200e18, rifOut, rifOut, 0, noSwap);
    }

    // ──────────── The RIF float shared with the funder (the operator EOA) ────────────

    /// The float sits on the EOA: the fill draws the shortfall from it in the same tx
    /// (under the EOA's allowance), and the refill lands on the solver.
    function test_live_rifFill_drawsShortfallFromFunder() public {
        if (!live) return vm.skip(true);
        uint256 rifOut = _rifFor(100e18) * 995 / 1000;
        deal(RIF, address(inv), rifOut / 3); // a third on the solver
        deal(RIF, p.operator, 30_000e18); //    the rest on the EOA
        vm.prank(p.operator);
        IERC20(RIF).approve(address(inv), type(uint256).max);
        Order memory o = _buyRif(USDRIF, 100e18, rifOut);
        bytes memory sig = _sign(o);
        deal(USDRIF, maker, 100e18);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 100e18);
        uint256 shortfall = rifOut - rifOut / 3;
        vm.prank(p.operator);
        (, uint256 opId) = inv.executeFillSwapAndRedeem(o, sig, 100e18, rifOut, rifOut, shortfall, noSwap);
        assertEq(IERC20(RIF).balanceOf(maker), rifOut, "maker paid");
        assertEq(IERC20(RIF).balanceOf(p.operator), 30_000e18 - shortfall, "exactly the shortfall drawn");
        assertEq(IERC20(RIF).balanceOf(address(inv)), 0, "solver float used up");
        _executeQueue(opId);
        assertGe(IERC20(RIF).balanceOf(address(inv)), rifOut, "refill on the solver");
    }

    /// The draw is not consideration: the outflow caps still measure the payout.
    function test_live_rifFill_drawDoesNotDodgeCaps() public {
        if (!live) return vm.skip(true);
        deal(RIF, p.operator, 60_000e18);
        vm.prank(p.operator);
        IERC20(RIF).approve(address(inv), type(uint256).max);
        uint256 rifOut = p.maxFillRif + 1e18;
        Order memory o = _buyRif(USDRIF, 1_200e18, rifOut);
        bytes memory sig = _sign(o);
        deal(USDRIF, maker, 1_200e18);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 1_200e18);
        vm.prank(p.operator);
        vm.expectRevert(
            abi.encodeWithSelector(RootstockInventorySolver.OutflowCapExceeded.selector, RIF, rifOut, p.maxFillRif)
        );
        inv.executeFillSwapAndRedeem(o, sig, 1_200e18, rifOut, rifOut, rifOut, noSwap);
    }

    /// The operator pays the funder back what it lent — no more, and with no window
    /// charge (review 2026-12-01 F-1/F-4): redemption RIF that was never lent stays.
    function test_live_returnToFunder_onlyWhatWasLent() public {
        if (!live) return vm.skip(true);
        deal(RIF, address(inv), 5_000e18); // e.g. redemption proceeds: never lent
        vm.prank(address(0xBAD));
        vm.expectRevert(RootstockInventorySolver.NotOperator.selector);
        inv.returnToFunder(RIF, 1);
        vm.prank(p.operator);
        vm.expectRevert(abi.encodeWithSelector(RootstockInventorySolver.ReturnAboveLent.selector, RIF, 1, 0));
        inv.returnToFunder(RIF, 1);

        // A fill borrows 3,000 RIF from the funder (it draws more than the shortfall).
        deal(RIF, p.operator, 30_000e18);
        vm.prank(p.operator);
        IERC20(RIF).approve(address(inv), type(uint256).max);
        uint256 rifOut = _rifFor(100e18) * 995 / 1000;
        Order memory o = _buyRif(USDRIF, 100e18, rifOut);
        bytes memory sig = _sign(o);
        deal(USDRIF, maker, 100e18);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 100e18);
        vm.prank(p.operator);
        inv.executeFillSwapAndRedeem(o, sig, 100e18, rifOut, rifOut, 3_000e18, noSwap);
        assertEq(inv.owedToFunder(p.operator, RIF), 3_000e18, "the loan is recorded");
        (, uint96 usedBefore,) = inv.outflowBudget(RIF);

        uint256 before = IERC20(RIF).balanceOf(p.operator);
        vm.prank(p.operator);
        inv.returnToFunder(RIF, type(uint256).max);
        assertEq(IERC20(RIF).balanceOf(p.operator) - before, 3_000e18, "exactly the loan back");
        assertEq(inv.owedToFunder(p.operator, RIF), 0, "loan cleared");
        (, uint96 usedAfter,) = inv.outflowBudget(RIF);
        assertEq(usedAfter, usedBefore, "a repayment is not charged to the window");
        vm.prank(p.operator);
        vm.expectRevert(abi.encodeWithSelector(RootstockInventorySolver.ReturnAboveLent.selector, RIF, 1, 0));
        inv.returnToFunder(RIF, 1);
    }

    /// RIF can leave in a fill only through the MoC-price-checked path (review F-2):
    /// a self-signed plain order paying RIF for little USDRIF is refused, as is a swap
    /// leg spending RIF.
    function test_live_rifCannotLeaveThroughThePlainPaths() public {
        if (!live) return vm.skip(true);
        deal(RIF, address(inv), 30_000e18);
        Order memory o = _buyRif(USDRIF, 600e18, 20_000e18); // 0.03 USDRIF/RIF: the loose floor
        bytes memory sig = _sign(o);
        deal(USDRIF, maker, 600e18);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 600e18);
        vm.startPrank(p.operator);
        vm.expectRevert(RootstockInventorySolver.UnsupportedFillShape.selector);
        inv.executeFill(o, sig, 600e18, type(uint256).max);
        vm.expectRevert(RootstockInventorySolver.UnsupportedFillShape.selector);
        inv.executeFillAndRedeem(o, sig, 600e18, type(uint256).max, 0);
        Order memory w = _limitOrder(100e18, 0);
        _usdrifFor(w, WRBTC, 1e12);
        RootstockInventorySolver.SwapLeg memory leg = _exactOut(WRBTC, FEE_WRBTC, 1e12, 1e6);
        leg.tokenIn = RIF;
        bytes memory wsig = _sign(w);
        vm.expectRevert(RootstockInventorySolver.UnsupportedFillShape.selector);
        inv.executeSwapFill(w, wsig, 100e18, type(uint256).max, leg);
        vm.stopPrank();
    }

    /// The RIF path itself: the USDRIF brought in must be worth the RIF paid at MoC's
    /// price — `qACmin ≥ paid` alone would let the op fail later and refund short.
    function test_live_rifFill_belowMocValue_reverts() public {
        if (!live) return vm.skip(true);
        deal(RIF, address(inv), 30_000e18);
        uint256 rifOut = _rifFor(100e18) * 102 / 100; // 2 % more RIF than 100 USDRIF is worth
        Order memory o = _buyRif(USDRIF, 100e18, rifOut);
        bytes memory sig = _sign(o);
        deal(USDRIF, maker, 100e18);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 100e18);
        vm.prank(p.operator);
        vm.expectPartialRevert(RootstockInventorySolver.BelowMocValue.selector);
        inv.executeFillSwapAndRedeem(o, sig, 100e18, rifOut, rifOut, 0, noSwap);
    }

    // ──────────── Mint-backed fills (RIF → any, any → USDRIF) ────────────

    function _pACtp() internal view returns (uint256) {
        return IMocCorePrice(RootstockSolverSetup.MOC_CORE).getPACtp(USDRIF);
    }

    /// @dev USDRIF (18 dec) that `rif` is worth at MoC's price, before fees.
    function _usdrifValue(uint256 rif) internal view returns (uint256) {
        return rif * _pACtp() / 1e18;
    }

    /// @dev A SELL-RIF order: the maker pays `rifIn` RIF and receives `out` of `tokenOut`.
    function _sellRif(uint256 rifIn, address tokenOut, uint256 out) internal view returns (Order memory o) {
        o = _limitOrder(rifIn, 0);
        o.legsIn = PackedEncode.oneLegIn(RIF, rifIn, 0);
        o.legsOut = PackedEncode.oneLegOut(tokenOut, out, 0, address(0));
    }

    /// @dev A BUY-USDRIF order: the maker pays `tokenIn` and receives `usdrifOut` USDRIF.
    function _buyUsdrif(address tokenIn, uint256 amountIn, uint256 usdrifOut) internal view returns (Order memory o) {
        o = _limitOrder(amountIn, 0);
        o.legsIn = PackedEncode.oneLegIn(tokenIn, amountIn, 0);
        o.legsOut = PackedEncode.oneLegOut(USDRIF, usdrifOut, 0, address(0));
    }

    function _toRif(uint256 usdt0In) internal view returns (RootstockInventorySolver.SwapLeg memory) {
        return RootstockInventorySolver.SwapLeg({
            venue: ROUTER,
            tokenIn: USDT0,
            amountIn: 0,
            data: abi.encodeCall(
                ISwapRouter02Live.exactInputSingle,
                (ISwapRouter02Live.ExactInputSingleParams(USDT0, RIF, FEE_RIF, address(inv), usdt0In, 0, 0))
            )
        });
    }

    struct Minted {
        bool seen;
        uint256 opId;
        uint256 qTP;
        uint256 qACmax;
    }

    function _minted(Vm.Log[] memory logs) internal view returns (Minted memory r) {
        bytes32 sig = RootstockInventorySolver.MintInitiated.selector;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(inv) || logs[i].topics[0] != sig) continue;
            r.seen = true;
            r.opId = uint256(logs[i].topics[1]);
            (r.qTP, r.qACmax,) = abi.decode(logs[i].data, (uint256, uint256, uint256));
        }
    }

    /// @dev Fund the maker with `amount` of the order's input token and approve it.
    function _signFunded(Order memory o, uint256 amount) internal returns (bytes memory sig) {
        sig = _sign(o);
        address tokenIn = _legInToken(o);
        deal(tokenIn, maker, amount);
        vm.prank(maker);
        IERC20(tokenIn).approve(address(SETTLEMENT), amount);
    }

    /// RIF → USD₮0: paid from the USD₮0 float, the maker's RIF minted to USDRIF in the
    /// same tx — the RIF exits at MoC's price; the USDRIF lands as the mint float.
    function test_live_mintFill_rifToUsdt0() public {
        if (!live) return vm.skip(true);
        uint256 rifIn = 2_000e18;
        uint256 value = _usdrifValue(rifIn);
        uint256 out = value / 1e12 * 98 / 100; // 2 % under MoC value
        Order memory o = _sellRif(rifIn, USDT0, out);
        bytes memory sig = _signFunded(o, rifIn);
        uint256 qTP = value * 99 / 100;
        vm.recordLogs();
        uint256 opId = _fillAndMint(o, sig, rifIn, out, qTP);
        Minted memory ev = _minted(vm.getRecordedLogs());
        assertEq(IERC20(USDT0).balanceOf(maker), out, "maker paid");
        assertTrue(ev.seen && ev.opId == opId, "MintInitiated in the fill tx");
        assertEq(ev.qTP, qTP, "qTP as sent");
        assertEq(ev.qACmax, rifIn, "the mint's RIF ceiling is exactly what the fill brought");
        assertEq(IERC20(RIF).balanceOf(address(inv)), 0, "the RIF is escrowed in MoC");
        _executeQueue(opId);
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), qTP, "minted USDRIF delivered");
        assertGt(IERC20(RIF).balanceOf(address(inv)), 0, "unused RIF refunded");
    }

    function _fillAndMint(Order memory o, bytes memory sig, uint256 rifIn, uint256 out, uint256 qTP)
        internal
        returns (uint256 opId)
    {
        vm.prank(p.operator);
        uint256 g0 = gasleft();
        (, opId) = inv.executeFillAndMint(o, sig, rifIn, out, qTP);
        emit log_named_uint("executeFillAndMint execution gas", g0 - gasleft());
    }

    /// Paying more USD₮0 than the RIF is worth at MoC's price reverts — the owner's
    /// static RIF floor alone could not catch it.
    function test_live_mintFill_aboveMocValue_reverts() public {
        if (!live) return vm.skip(true);
        uint256 rifIn = 2_000e18;
        uint256 out = _usdrifValue(rifIn) / 1e12 * 102 / 100;
        Order memory o = _sellRif(rifIn, USDT0, out);
        bytes memory sig = _signFunded(o, rifIn);
        vm.prank(p.operator);
        vm.expectPartialRevert(RootstockInventorySolver.BelowMocValue.selector);
        inv.executeFillAndMint(o, sig, rifIn, out, 1);
    }

    /// RIF → WRBTC: the WRBTC bought with USD₮0 in the fill, the RIF minted.
    function test_live_swapFillAndMint_rifToWrbtc() public {
        if (!live) return vm.skip(true);
        uint256 rifIn = 2_000e18;
        uint256 value = _usdrifValue(rifIn);
        uint256 out = _quoteOut(WRBTC, FEE_WRBTC, value / 1e12 * 92 / 100);
        uint256 opId = _swapFillAndMint(_sellRif(rifIn, WRBTC, out), rifIn, out, value * 99 / 100, _exactOut(WRBTC, FEE_WRBTC, out, value / 1e12 * 95 / 100));
        assertEq(IERC20(WRBTC).balanceOf(maker), out, "maker received WRBTC");
        _executeQueue(opId);
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), value * 99 / 100, "minted");
    }

    function _swapFillAndMint(
        Order memory o,
        uint256 rifIn,
        uint256 out,
        uint256 qTP,
        RootstockInventorySolver.SwapLeg memory leg
    ) internal returns (uint256 opId) {
        bytes memory sig = _signFunded(o, rifIn);
        vm.prank(p.operator);
        uint256 g0 = gasleft();
        (, opId) = inv.executeSwapFillAndMint(o, sig, rifIn, out, qTP, leg);
        emit log_named_uint("executeSwapFillAndMint execution gas", g0 - gasleft());
    }

    /// Fills that buy RIF must pay USD₮0 (the par the MoC check needs).
    function test_live_mintFill_onlyAgainstUsdt0() public {
        if (!live) return vm.skip(true);
        deal(WRBTC, address(inv), 1e18);
        vm.prank(DEPLOYER);
        inv.setFillRoute(WRBTC, RIF, 1);
        vm.prank(DEPLOYER);
        inv.setMaxOutflowPerFill(WRBTC, 1e18);
        vm.prank(DEPLOYER);
        inv.setOutflowLimit(WRBTC, 1e18);
        Order memory o = _sellRif(2_000e18, WRBTC, 1e12);
        bytes memory sig = _signFunded(o, 2_000e18);
        vm.prank(p.operator);
        vm.expectRevert(RootstockInventorySolver.UnsupportedFillShape.selector);
        inv.executeFillAndMint(o, sig, 2_000e18, type(uint256).max, 1);
    }

    /// A redemption escrows only what its fill brought in: the USDRIF float stays.
    function test_live_redeemLeavesTheFloat() public {
        if (!live) return vm.skip(true);
        deal(USDRIF, address(inv), 300e18);
        Order memory o = _limitOrder(100e18, 99e6);
        bytes memory sig = _sign(o);
        vm.prank(maker);
        IERC20(USDRIF).approve(address(SETTLEMENT), 100e18);
        uint256 qACmin = _qACmin(100e18);
        vm.recordLogs();
        vm.prank(p.operator);
        inv.executeFillAndRedeem(o, sig, 100e18, 99e6, qACmin);
        assertEq(_initiated(vm.getRecordedLogs()).qTP, 100e18, "only the fill's USDRIF redeemed");
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), 300e18, "float untouched");
    }

    /// USD₮0 → USDRIF: paid from the USDRIF float, the USD₮0 swapped to RIF and minted
    /// back to USDRIF in the same tx; once the queue runs the float is back.
    function test_live_floatMint_usdt0ToUsdrif_refills() public {
        if (!live) return vm.skip(true);
        deal(USDRIF, address(inv), 500e18);
        uint256 usdt0In = 200e6;
        uint256 rifGot = _quoteOut(RIF, FEE_RIF, usdt0In);
        uint256 usdrifOut = _usdrifValue(rifGot) * 98 / 100;
        Order memory o = _buyUsdrif(USDT0, usdt0In, usdrifOut);
        bytes memory sig = _signFunded(o, usdt0In);
        uint256 before = IERC20(USDRIF).balanceOf(address(inv));
        uint256 opId = _fillSwapAndMint(o, sig, usdt0In, usdrifOut, _toRif(usdt0In), "executeFillSwapAndMint (USDT0 -> USDRIF) execution gas");
        assertEq(IERC20(USDRIF).balanceOf(maker) - 2_000e18, usdrifOut, "maker received USDRIF");
        assertEq(IERC20(RIF).balanceOf(address(inv)), 0, "the swapped RIF all escrowed");
        _executeQueue(opId);
        assertGe(IERC20(USDRIF).balanceOf(address(inv)), before, "mint refilled the USDRIF float");
    }

    /// @dev The float fill with `qTP` = the payout and nothing drawn from the funder.
    function _fillSwapAndMint(
        Order memory o,
        bytes memory sig,
        uint256 fillIn,
        uint256 usdrifOut,
        RootstockInventorySolver.SwapLeg memory leg,
        string memory label
    ) internal returns (uint256 opId) {
        vm.prank(p.operator);
        uint256 g0 = gasleft();
        (, opId) = inv.executeFillSwapAndMint(o, sig, fillIn, usdrifOut, usdrifOut, 0, leg);
        emit log_named_uint(label, g0 - gasleft());
    }

    /// RIF → USDRIF needs no swap: the maker's RIF is minted straight back into USDRIF.
    function test_live_floatMint_rifToUsdrif_noSwap() public {
        if (!live) return vm.skip(true);
        deal(USDRIF, address(inv), 500e18);
        uint256 rifIn = 2_000e18;
        uint256 usdrifOut = _usdrifValue(rifIn) * 99 / 100;
        Order memory o = _sellRif(rifIn, USDRIF, usdrifOut);
        bytes memory sig = _signFunded(o, rifIn);
        uint256 opId = _fillSwapAndMint(o, sig, rifIn, usdrifOut, noSwap, "executeFillSwapAndMint (RIF -> USDRIF) execution gas");
        assertEq(IERC20(USDRIF).balanceOf(maker) - 2_000e18, usdrifOut, "maker received USDRIF");
        _executeQueue(opId);
        assertGe(IERC20(USDRIF).balanceOf(address(inv)), 500e18, "refilled");
    }

    /// The mint must cover the payout, and the RIF must be worth the USDRIF paid.
    function test_live_floatMint_qTPBelowPayout_reverts() public {
        if (!live) return vm.skip(true);
        deal(USDRIF, address(inv), 500e18);
        uint256 rifIn = 2_000e18;
        uint256 usdrifOut = _usdrifValue(rifIn) * 99 / 100;
        Order memory o = _sellRif(rifIn, USDRIF, usdrifOut);
        bytes memory sig = _signFunded(o, rifIn);
        vm.prank(p.operator);
        vm.expectRevert(
            abi.encodeWithSelector(RootstockInventorySolver.RefillBelowPayout.selector, usdrifOut - 1, usdrifOut)
        );
        inv.executeFillSwapAndMint(o, sig, rifIn, usdrifOut, usdrifOut - 1, 0, noSwap);
    }

    function test_live_floatMint_belowMocValue_reverts() public {
        if (!live) return vm.skip(true);
        deal(USDRIF, address(inv), 500e18);
        uint256 tooMuch = _usdrifValue(2_000e18) * 102 / 100;
        Order memory o = _sellRif(2_000e18, USDRIF, tooMuch);
        bytes memory sig = _signFunded(o, 2_000e18);
        vm.prank(p.operator);
        vm.expectPartialRevert(RootstockInventorySolver.BelowMocValue.selector);
        inv.executeFillSwapAndMint(o, sig, 2_000e18, tooMuch, tooMuch, 0, noSwap);
    }

    /// The USDRIF float leaves only through the MoC-checked path, as RIF does.
    function test_live_usdrifCannotLeaveThroughThePlainPaths() public {
        if (!live) return vm.skip(true);
        deal(USDRIF, address(inv), 1_000e18);
        Order memory o = _buyUsdrif(USDT0, 100e6, 100e18);
        bytes memory sig = _signFunded(o, 100e6);
        vm.startPrank(DEPLOYER);
        inv.setFillRoute(USDRIF, USDT0, 1);
        vm.stopPrank();
        vm.startPrank(p.operator);
        vm.expectRevert(RootstockInventorySolver.UnsupportedFillShape.selector);
        inv.executeFill(o, sig, 100e6, type(uint256).max);
        Order memory w = _limitOrder(100e18, 0);
        _usdrifFor(w, WRBTC, 1e12);
        RootstockInventorySolver.SwapLeg memory leg = _exactOut(WRBTC, FEE_WRBTC, 1e12, 1e6);
        leg.tokenIn = USDRIF;
        bytes memory wsig = _sign(w);
        vm.expectRevert(RootstockInventorySolver.UnsupportedFillShape.selector);
        inv.executeSwapFill(w, wsig, 100e18, type(uint256).max, leg);
        vm.stopPrank();
    }

    /// The USDRIF float may sit on the funder: the shortfall is drawn in the same tx.
    function test_live_floatMint_drawsShortfallFromFunder() public {
        if (!live) return vm.skip(true);
        uint256 rifIn = 2_000e18;
        uint256 usdrifOut = _usdrifValue(rifIn) * 99 / 100;
        deal(USDRIF, p.operator, 1_000e18);
        vm.prank(p.operator);
        IERC20(USDRIF).approve(address(inv), type(uint256).max);
        Order memory o = _sellRif(rifIn, USDRIF, usdrifOut);
        bytes memory sig = _signFunded(o, rifIn);
        vm.prank(p.operator);
        inv.executeFillSwapAndMint(o, sig, rifIn, usdrifOut, usdrifOut, usdrifOut, noSwap);
        assertEq(IERC20(USDRIF).balanceOf(maker) - 2_000e18, usdrifOut, "maker paid");
        assertEq(inv.owedToFunder(p.operator, USDRIF), usdrifOut, "the loan is recorded");
    }

    /// The operator's async recycle: held RIF minted to USDRIF at MoC's price.
    function test_live_initiateMint() public {
        if (!live) return vm.skip(true);
        deal(RIF, address(inv), 2_000e18);
        uint256 qTP = _usdrifValue(2_000e18) * 99 / 100;
        vm.prank(address(0xBAD));
        vm.expectRevert(RootstockInventorySolver.NotOperator.selector);
        inv.initiateMint(qTP, type(uint256).max);
        vm.prank(p.operator);
        uint256 opId = inv.initiateMint(qTP, type(uint256).max);
        _executeQueue(opId);
        assertEq(IERC20(USDRIF).balanceOf(address(inv)), qTP, "minted");
    }

    /// A contract operator cannot re-enter a measured entry from inside one (review F-3).
    function test_live_reentryIsRefused() public {
        if (!live) return vm.skip(true);
        ReenteringVenue v = new ReenteringVenue(inv);
        vm.startPrank(DEPLOYER);
        inv.setAggregator(address(v), true);
        inv.setOperator(address(v), true);
        vm.stopPrank();
        Order memory o = _limitOrder(100e18, 0);
        _usdrifFor(o, WRBTC, 1e12);
        bytes memory sig = _sign(o);
        RootstockInventorySolver.SwapLeg memory leg = RootstockInventorySolver.SwapLeg({
            venue: address(v), tokenIn: USDT0, amountIn: 1e6, data: abi.encodeCall(ReenteringVenue.hook, ())
        });
        vm.prank(p.operator);
        vm.expectRevert(RootstockInventorySolver.Reentered.selector);
        inv.executeSwapFill(o, sig, 100e18, type(uint256).max, leg);
    }
}

/// @dev A whitelisted venue that is also an operator and re-enters the solver.
contract ReenteringVenue {
    RootstockInventorySolver internal immutable inv;

    constructor(RootstockInventorySolver inv_) {
        inv = inv_;
    }

    function hook() external {
        inv.initiateRedemption(0, 0);
    }
}
