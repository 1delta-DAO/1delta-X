// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";

import {Settlement} from "@core/settlement/Settlement.sol";
import {RootstockRedeemSolver} from "@solvers/inventory/RootstockRedeemSolver.sol";

import {RootstockSolverSetup} from "./DeployRootstockInventorySolver.s.sol";

interface IERC20Allowance {
    function allowance(address owner, address spender) external view returns (uint256);
}

/// @notice The {RootstockRedeemSolver} (redeem solver v2, task 34) configuration and the
///         calls that apply it. A library so the deploy script and the live-fork test
///         (test/RootstockRedeemSolverLive.fork.t.sol) configure through the SAME code.
///         Addresses: the live beta's ({RootstockSolverSetup}).
library RootstockRedeemSetup {
    /// @param operator / funder  the filler EOA: sends `fill`, and is the treasury every
    ///                           payout is drawn from and swept back to.
    /// @param usdt0ToUsdrif `fillMinRate[USDT0][USDRIF]` (USDRIF sells; swap-funded
    ///                      payouts): ≥ 1 USDRIF per USD₮0, never above par.
    /// @param rifToUsdt0    `fillMinRate[RIF][USDT0]` (RIF buys paid in USD₮0): a LOOSE
    ///                      floor; MoC's price is the tight bound in-contract.
    /// @param rifToUsdrif   `fillMinRate[RIF][USDRIF]` (RIF buys paid in, or swapped to,
    ///                      USDRIF): loose, as above.
    /// @param usdt0ToRif    `fillMinRate[USDT0][RIF]` (RIF sells): loose, as above.
    /// @param usdrifToRif   `fillMinRate[USDRIF][RIF]` (USDRIF buys paid in RIF): loose.
    struct Params {
        address operator;
        uint256 usdt0ToUsdrif;
        uint256 rifToUsdt0;
        uint256 rifToUsdrif;
        uint256 usdt0ToRif;
        uint256 usdrifToRif;
        uint256 maxFillUsdt0;
        uint256 outflowLimitUsdt0;
        uint256 maxFillRif;
        uint256 outflowLimitRif;
        uint256 maxFillUsdrif;
        uint256 outflowLimitUsdrif;
    }

    function defaults() internal pure returns (Params memory) {
        return Params({
            operator: RootstockSolverSetup.OPERATOR,
            usdt0ToUsdrif: 1e30, //   ≥ 1 USDRIF (18) per USD₮0 (6) paid
            rifToUsdt0: 3e4, //       ≥ $0.03 per RIF paid out (0.03e6 per 1e18)
            rifToUsdrif: 3e16, //     ≥ 0.03 USDRIF per RIF paid out
            usdt0ToRif: 1e31, //      ≥ 10 RIF per USD₮0 paid (≤ $0.10/RIF)
            usdrifToRif: 10e18, //    ≥ 10 RIF per USDRIF paid (≤ $0.10/RIF)
            maxFillUsdt0: 1_000e6, // the $1k beta per-order cap
            outflowLimitUsdt0: 2_000e6,
            maxFillRif: 32_000e18, // ≈ $1k at $0.0316 (2026-12-03)
            outflowLimitRif: 64_000e18,
            maxFillUsdrif: 1_000e18,
            outflowLimitUsdrif: 2_000e18
        });
    }

    function deploy() internal returns (RootstockRedeemSolver) {
        return new RootstockRedeemSolver(
            RootstockSolverSetup.PERMIT3,
            RootstockSolverSetup.SETTLEMENT,
            RootstockSolverSetup.SWAP_ROUTER_02,
            RootstockSolverSetup.MOC_CORE,
            RootstockSolverSetup.MOC_QUEUE,
            RootstockSolverSetup.USDRIF,
            RootstockSolverSetup.USDT0
        );
    }

    /// @dev The owner calls. The constructor already grants Settlement pulls on USD₮0,
    ///      USDRIF and RIF, approves MoC for both MoC tokens and whitelists SwapRouter02.
    ///      WRBTC gets its grant here (swap-funded WRBTC payouts).
    function configure(RootstockRedeemSolver s, Params memory p) internal {
        address usdt0 = RootstockSolverSetup.USDT0;
        address usdrif = RootstockSolverSetup.USDRIF;
        address rif = RootstockSolverSetup.RIF;
        s.setOperator(p.operator, true);
        s.setFunder(p.operator);
        s.setupTokenApproval(RootstockSolverSetup.WRBTC);
        s.setFillRoute(usdt0, usdrif, p.usdt0ToUsdrif);
        s.setFillRoute(rif, usdt0, p.rifToUsdt0);
        s.setFillRoute(rif, usdrif, p.rifToUsdrif);
        s.setFillRoute(usdt0, rif, p.usdt0ToRif);
        s.setFillRoute(usdrif, rif, p.usdrifToRif);
        s.setMaxOutflowPerFill(usdt0, p.maxFillUsdt0);
        s.setOutflowLimit(usdt0, p.outflowLimitUsdt0);
        s.setMaxOutflowPerFill(rif, p.maxFillRif);
        s.setOutflowLimit(rif, p.outflowLimitRif);
        s.setMaxOutflowPerFill(usdrif, p.maxFillUsdrif);
        s.setOutflowLimit(usdrif, p.outflowLimitUsdrif);
    }

    /// @dev Read every knob back from the code AT THE ADDRESS.
    function check(RootstockRedeemSolver s, Params memory p, address owner) internal view {
        address usdt0 = RootstockSolverSetup.USDT0;
        address usdrif = RootstockSolverSetup.USDRIF;
        address rif = RootstockSolverSetup.RIF;
        require(address(s.permit3()) == RootstockSolverSetup.PERMIT3, "permit3 mismatch");
        require(address(s.settlement()) == RootstockSolverSetup.SETTLEMENT, "settlement mismatch");
        require(s.EXECUTOR() == RootstockSolverSetup.EXECUTOR, "EXECUTOR mismatch");
        require(address(s.mocCore()) == RootstockSolverSetup.MOC_CORE, "mocCore mismatch");
        require(address(s.mocQueue()) == RootstockSolverSetup.MOC_QUEUE, "mocQueue mismatch");
        require(s.usdrif() == usdrif && s.rif() == rif && s.usdt0() == usdt0, "token mismatch");
        require(s.owner() == owner, "owner mismatch");
        require(s.operators(p.operator), "operator not set");
        require(s.funder() == p.operator, "funder is not the operator EOA");
        require(s.aggregators(RootstockSolverSetup.SWAP_ROUTER_02), "SwapRouter02 not whitelisted");
        require(IERC20Allowance(usdrif).allowance(address(s), RootstockSolverSetup.MOC_CORE) == type(uint256).max, "MoC USDRIF approval");
        require(IERC20Allowance(rif).allowance(address(s), RootstockSolverSetup.MOC_CORE) == type(uint256).max, "MoC RIF approval");
        require(s.fillMinRate(usdt0, usdrif) == p.usdt0ToUsdrif, "USDT0->USDRIF route");
        require(s.fillMinRate(rif, usdt0) == p.rifToUsdt0, "RIF->USDT0 route");
        require(s.fillMinRate(rif, usdrif) == p.rifToUsdrif, "RIF->USDRIF route");
        require(s.fillMinRate(usdt0, rif) == p.usdt0ToRif, "USDT0->RIF route");
        require(s.fillMinRate(usdrif, rif) == p.usdrifToRif, "USDRIF->RIF route");
        require(s.maxOutflowPerFill(usdt0) == p.maxFillUsdt0 && s.outflowLimit(usdt0) == p.outflowLimitUsdt0, "USDT0 caps");
        require(s.maxOutflowPerFill(rif) == p.maxFillRif && s.outflowLimit(rif) == p.outflowLimitRif, "RIF caps");
        require(s.maxOutflowPerFill(usdrif) == p.maxFillUsdrif && s.outflowLimit(usdrif) == p.outflowLimitUsdrif, "USDRIF caps");
    }
}

/// @title DeployRootstockRedeemSolver
/// @notice Deploys and configures the redeem solver v2 against the LIVE Rootstock beta core.
///         No funding: the contract keeps nothing; the operator EOA must approve it for
///         USD₮0, USDRIF and RIF (`scripts/admin.sh approve-solver-rif`, three times) before
///         the filler switches to it (`REDEEM_SOLVER` = the new address,
///         `REDEEM_SOLVER_VERSION` = 2). Launch gate: docs/fill-path-launch-gate.md, task 34 §6.
///
///  ⚠ RUN WITH `FOUNDRY_PROFILE=solvers-deploy` (Cancun). Dry run first (no `--broadcast`).
///
///      FOUNDRY_PROFILE=solvers-deploy forge script \
///        packages/solvers/script/DeployRootstockRedeemSolver.s.sol \
///        --rpc-url https://public-node.rsk.co --account deployer --sender 0x00001d47… \
///        --legacy --with-gas-price 24406880          # add --broadcast to send
contract DeployRootstockRedeemSolver is Script {
    function run() public returns (RootstockRedeemSolver s) {
        require(block.chainid == 30, "Rootstock (chain 30) only");
        require(
            address(Settlement(payable(RootstockSolverSetup.SETTLEMENT)).EXECUTOR()) == RootstockSolverSetup.EXECUTOR,
            "Settlement EXECUTOR is not the recorded one"
        );
        RootstockRedeemSetup.Params memory p = RootstockRedeemSetup.defaults();
        p.operator = vm.envOr("OPERATOR", p.operator);
        require(p.operator != address(0) && p.operator.code.length == 0, "OPERATOR must be an EOA");

        vm.startBroadcast();
        s = RootstockRedeemSetup.deploy();
        RootstockRedeemSetup.configure(s, p);
        vm.stopBroadcast();

        address owner = s.owner();
        console.log("RootstockRedeemSolver", address(s));
        console.log("owner                ", owner);
        console.log("operator / funder    ", p.operator);
        RootstockRedeemSetup.check(s, p, owner);
        console.log("configuration verified");
    }
}
