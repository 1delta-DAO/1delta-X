// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";

import {RootstockSolverSetup} from "../script/DeployRootstockInventorySolver.s.sol";

interface IRedeemSolverOwner {
    function owner() external view returns (address);
    function execute(address target, bytes calldata data) external payable returns (bytes memory);
}

interface IMocFees {
    function tpRedeemFees(address tp) external view returns (uint256);
    function feeToken() external view returns (address);
    function feeTokenPct() external view returns (uint256);
    function feeTokenPriceProvider() external view returns (address);
    function getPACtp(address tp) external view returns (uint256);
}

interface IMocQueueFees {
    function getExecFee(uint8 operType) external view returns (uint256);
    function firstOperId() external view returns (uint256);
}

interface IMocGuard {
    function execute() external;
}

interface IPriceProvider {
    function peek() external view returns (bytes32, bool);
}

/// @notice What one redemption-backed fill COSTS, and what paying MoC's protocol fee in MOC
///         changes, measured on the LIVE redeem solver v2 (`0x4F3A…bA9A`) by replaying the
///         first gasless fill (tx `0x04cf…08b4`, block 9,465,968: $70 USD₮0 → 2,409.64 RIF,
///         permit in the fill, USDRIF op 2725 queued) byte for byte, at the state right before it.
///
///         Run with `--isolate` (every top-level call its own transaction, so
///         `vm.lastCallGas().gasTotalUsed` is a receipt's gasUsed: intrinsic + calldata +
///         execution − refund); without it the tests skip:
///
///             FOUNDRY_PROFILE=solvers forge test --match-contract RootstockRedeemFeeCost --isolate -vv
///
///         revm prices gas by Ethereum's schedule, RSKj by Rootstock's, so no fork run is the
///         exact Rootstock gas: the replay pins the gap against the real receipt (this fill:
///         revm 552,963, RSKj 499,571, ratio 0.903) to scale the other revm figures by. Token amounts (exec fee, protocol fee, MOC spent) are MoC's own
///         arithmetic and exact.
contract RootstockRedeemFeeCostForkTest is Test {
    bytes32 internal constant LIVE_TX = 0x04cfecd2c8063480d681f571ffe546b8dd7a8017a6be97d06f1c52ad553e08b4;
    /// @dev The receipt's gasUsed and gasPrice (block minimumGasPrice × 1.03).
    uint256 internal constant LIVE_GAS_USED = 499_571;
    uint256 internal constant LIVE_GAS_PRICE = 24_406_880;
    /// @dev The block's minimumGasPrice: MoC prices its exec fee off `block.basefee`.
    uint256 internal constant LIVE_MIN_GAS_PRICE = 23_696_000;
    uint256 internal constant LIVE_EXEC_FEE = 8_921_330_736_000;
    uint256 internal constant LIVE_OPER_ID = 2725;

    address internal constant SOLVER = 0x4F3A17eaE5C9D0f5a8cdeB45365eDd00556DbA9A;
    address internal constant OPERATOR = RootstockSolverSetup.OPERATOR;
    address internal constant MOC_CORE = RootstockSolverSetup.MOC_CORE;
    address internal constant MOC_QUEUE = RootstockSolverSetup.MOC_QUEUE;
    address internal constant MOC_GUARD = 0x0237Ad1f0831b479a344E56646BC48B0885cF46F;
    address internal constant PEGGED_PROVIDER = 0x6A343488338b944C6FcC89906646FaC1e8E91cE5;
    address internal constant USDRIF = RootstockSolverSetup.USDRIF;
    address internal constant RIF = RootstockSolverSetup.RIF;
    address internal constant MOC = 0x9AC7fE28967B30E3A4e6e03286d715b42B453D10;

    /// @dev The live transaction's input, verbatim.
    bytes internal constant LIVE_INPUT =
        hex"c8208e4400000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000700000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000429b35302323305a100000000000000000000000000000000000000000000008223d8e07176d21a5100000000000000000000000000000000000000000000000429b35302323305a10000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000e000000000000000000000000000000000000000000000000000000000000004e0000000000000000000000000000000000000000000000081aebacbb4a2390900000000000000000000000000000000000000000000000081aebacbb4a23909000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000081aebacbb4a2390900000000000000000000000000000000000000000000000000000000000000056000000000000000000000000089b751731d97d69d34cbe5bf519360c47eb60dc2000000000000000000000000000000000000000000000000000000000000010a00000000000000000000000000000000000000000000000000000000000001e0000000000000000000000000000000000000000000000000000000000000026000000000000000006b120350000000000000003000000000000000d26b12022400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000003000000000000000000000000000000000000000000000000000000000000000340000000000000000000000000000000000000000000000000000000000000038000000000000000000000000000000000000000000000000000000000000003c0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000005501779ded0c9e1022225f8e0630b35a9b54be713736000000000000000000000000000000000000000000000000000000000490e45d0000000000000000000000000000000000000000000000000000000004995e7e00000000000000000000000000000000000000000000000000000000000000000000000000000000000069012acc95758f8b5f583470ba265eb685a8f45fc9d5000000000000000000000000000000000000000000000081aebacbb4a239090000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004109698fa117333e3b9baf32badfbe30bcd3755a42090e5aafaef40791014daa7741ba1ce114e74fefa0ee9ca3f1d726b4f04f68b28c170328ec6d4c17dcc8551a1b00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000779ded0c9e1022225f8e0630b35a9b54be71373600000000000000000000000089b751731d97d69d34cbe5bf519360c47eb60dc20000000000000000000000000000000000000000000000000000000004995e7e000000000000000000000000000000000000000000000000000000006b120350000000000000000000000000000000000000000000000000000000000000001b608d1ead02301223b65aa4fcda90a978c208e79f02dee05a9a6352187fc4103c456e1715f025f1e2a34c3470668f17df6ca99be4bf99f8375a187e1ed8aed55f";

    struct Cost {
        uint256 fillGas;
        uint256 execGas;
        uint256 rifLanded;
        uint256 mocSpent;
    }

    bool internal live;

    function setUp() public {
        live = _fork();
        if (!live) return;
        vm.fee(LIVE_MIN_GAS_PRICE);
        vm.txGasPrice(LIVE_GAS_PRICE);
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
            try vm.createSelectFork(urls[i], LIVE_TX) {
                return true;
            } catch {}
        }
        return false;
    }

    /// @dev Under `--isolate` a bare call to an empty account is exactly the 21,000 intrinsic.
    function _isolated() internal returns (bool) {
        (bool ok,) = address(0xdEaD).call("");
        return ok && vm.lastCallGas().gasTotalUsed == 21_000;
    }

    function _skip() internal returns (bool) {
        if (!live) return true;
        if (!_isolated()) {
            emit log("needs --isolate: gas would be call-frame gas, not a receipt's gasUsed");
            return true;
        }
        return false;
    }

    /// @dev The live fill again (same sender, value, input), then MoC's executor runs the queue.
    function _replayAndExecute() internal returns (Cost memory c) {
        assertEq(IMocQueueFees(MOC_QUEUE).getExecFee(4), LIVE_EXEC_FEE, "exec fee as paid live");
        vm.prank(OPERATOR, OPERATOR);
        (bool ok,) = SOLVER.call{value: LIVE_EXEC_FEE}(LIVE_INPUT);
        assertTrue(ok, "replay");
        c.fillGas = vm.lastCallGas().gasTotalUsed;
        assertEq(IERC20(RIF).balanceOf(SOLVER), 0, "payout came from the treasury, nothing left");

        uint256 moc0 = IERC20(MOC).balanceOf(SOLVER);
        vm.mockCall(PEGGED_PROVIDER, abi.encodeWithSignature("peek()"), abi.encode(bytes32(uint256(1e18)), true));
        vm.roll(block.number + 10);
        IMocGuard(MOC_GUARD).execute();
        c.execGas = vm.lastCallGas().gasTotalUsed;
        assertGt(IMocQueueFees(MOC_QUEUE).firstOperId(), LIVE_OPER_ID, "op 2725 executed");
        c.rifLanded = IERC20(RIF).balanceOf(SOLVER);
        c.mocSpent = moc0 - IERC20(MOC).balanceOf(SOLVER);
    }

    /// @dev The MOC float: a balance in v2 and the owner's approval to MoC's core, via `execute`.
    function _fundMocFloat(uint256 amount) internal {
        deal(MOC, SOLVER, amount);
        vm.prank(IRedeemSolverOwner(SOLVER).owner());
        IRedeemSolverOwner(SOLVER).execute(MOC, abi.encodeCall(IERC20.approve, (MOC_CORE, type(uint256).max)));
    }

    /// @dev pACtp = USDRIF per RIF (1e18), read before the queue's oracle mock; USDRIF taken
    ///      at $1: USD with 18 decimals.
    function _usd(uint256 rif, uint256 pACtp) internal pure returns (uint256) {
        return rif * pACtp / 1e18;
    }

    /// The live fill as it ran: its gas in revm against the receipt, the fee schedule it paid.
    function test_liveFill_gas_vs_receipt() public {
        if (_skip()) return vm.skip(true);
        Cost memory c = _replayAndExecute();
        emit log_named_uint("receipt gasUsed (RSKj)            ", LIVE_GAS_USED);
        emit log_named_uint("replay gasUsed (revm, Ethereum)   ", c.fillGas);
        emit log_named_uint("RSKj / revm, bps                  ", LIVE_GAS_USED * 10_000 / c.fillGas);
        emit log_named_decimal_uint("fill gas cost, RBTC               ", LIVE_GAS_USED * LIVE_GAS_PRICE, 18);
        emit log_named_decimal_uint("MoC exec fee (msg.value), RBTC    ", LIVE_EXEC_FEE, 18);
        emit log_named_decimal_uint(
            "RBTC out of the operator          ", LIVE_GAS_USED * LIVE_GAS_PRICE + LIVE_EXEC_FEE, 18
        );
        // The revm schedule overprices this transaction, never under: it is a safe quote bound.
        assertGt(c.fillGas, LIVE_GAS_USED, "revm >= RSKj for this shape");
        assertLt(c.fillGas, LIVE_GAS_USED * 12_000 / 10_000, "within 20 % of the receipt");
    }

    /// The protocol fee in RIF (today) vs in MOC (a float in v2): the fill transaction is
    /// byte-identical and costs the same gas, MoC's executor pays the MOC transfer, and v2
    /// receives the whole redemption instead of 99.8 % of it.
    function test_protocolFee_rif_vs_moc() public {
        if (_skip()) return vm.skip(true);
        IMocFees core = IMocFees(MOC_CORE);
        assertEq(core.feeToken(), MOC, "MoC's fee token");
        uint256 feePct = core.tpRedeemFees(USDRIF);
        uint256 tokenPct = core.feeTokenPct();
        (bytes32 p, bool has) = IPriceProvider(core.feeTokenPriceProvider()).peek();
        assertTrue(has, "MOC price valid");
        uint256 mocPrice = uint256(p); // RIF per MOC, 1e18
        uint256 pACtp = core.getPACtp(USDRIF);

        uint256 snap = vm.snapshotState();
        Cost memory inRif = _replayAndExecute();
        vm.revertToState(snap);
        _fundMocFloat(100e18);
        Cost memory inMoc = _replayAndExecute();

        // Fee in RIF: MoC keeps qAC × fee. Fee in MOC: v2 gets all of qAC.
        uint256 qAC = inMoc.rifLanded;
        uint256 rifFee = qAC * feePct / 1e18;
        assertEq(inRif.mocSpent, 0, "no float, no MOC");
        assertEq(inRif.rifLanded, qAC - rifFee, "fee in RIF: 0.2 % kept by MoC");
        assertEq(inMoc.mocSpent, (qAC * feePct * tokenPct / 1e18) / mocPrice, "fee in MOC: MoC's own formula");
        assertEq(inMoc.fillGas, inRif.fillGas, "the fill transaction does not change");

        emit log_named_decimal_uint("tpRedeemFee                       ", feePct, 18);
        emit log_named_decimal_uint("feeTokenPct                       ", tokenPct, 18);
        emit log_named_decimal_uint("MOC price, RIF per MOC            ", mocPrice, 18);
        emit log_named_decimal_uint("redeemed, RIF                     ", qAC, 18);
        emit log_named_decimal_uint("fee in RIF, RIF                   ", rifFee, 18);
        emit log_named_decimal_uint("fee in RIF, USD                   ", _usd(rifFee, pACtp), 18);
        emit log_named_decimal_uint("fee in MOC, MOC                   ", inMoc.mocSpent, 18);
        uint256 mocAsRif = inMoc.mocSpent * mocPrice / 1e18;
        emit log_named_decimal_uint("fee in MOC, as RIF                ", mocAsRif, 18);
        emit log_named_decimal_uint("fee in MOC, USD                   ", _usd(mocAsRif, pACtp), 18);
        emit log_named_decimal_uint("saved per fill, USD               ", _usd(rifFee - mocAsRif, pACtp), 18);
        emit log_named_uint("fill gas, revm (both modes)       ", inRif.fillGas);
        emit log_named_uint("MoC execute gas, fee in RIF (revm)", inRif.execGas);
        emit log_named_uint("MoC execute gas, fee in MOC (revm)", inMoc.execGas);
    }

    /// A float too small for the fee: MoC falls back to RIF, the operation still executes.
    function test_mocFloat_short_fallsBackToRif() public {
        if (_skip()) return vm.skip(true);
        uint256 snap = vm.snapshotState();
        Cost memory inRif = _replayAndExecute();
        vm.revertToState(snap);
        _fundMocFloat(1);
        Cost memory short_ = _replayAndExecute();
        assertEq(short_.mocSpent, 0, "no MOC taken");
        assertEq(short_.rifLanded, inRif.rifLanded, "fee in RIF, as without a float");
    }
}
