// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";

import {Settlement} from "@core/settlement/Settlement.sol";
import {UsdrifInventorySolver} from "@solvers/inventory/UsdrifInventorySolver.sol";

interface IERC20Lite {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
}

/// @notice The {UsdrifInventorySolver} configuration the Rootstock beta runs with
///         (task 32 Part 1), and the calls that apply it. A LIBRARY so the deploy
///         script below and the live-fork test
///         (packages/solvers/test/UsdrifInventorySolverLive.fork.t.sol) configure the
///         instance through the SAME code: what the fork test proves is what the
///         broadcast sends.
library UsdrifSolverSetup {
    // ── LIVE Rootstock addresses (docs/deployment-rootstock-beta.md, memory
    //    moc-usdrif-onchain-facts) ──────────────────────────────────────────────
    address internal constant PERMIT3 = 0xabaefb5ae495Dcbce40d1e057346f31A500668a8;
    address internal constant SETTLEMENT = 0xe6EDbb5c49Fb4CFb313476e3B78E274D3584ddf5;
    /// @dev Settlement's CREATE child — the only caller the solver's delivery
    ///      callback accepts. Read back in the constructor; asserted here.
    address internal constant EXECUTOR = 0x9685D6c5e9934C667680444429B9922D9C598bA0;
    address internal constant MOC_CORE = 0xA27024Ed70035E46dba712609fc2Afa1c97aA36A;
    address internal constant MOC_QUEUE = 0x47f5014115d3bb29B20b5168Ee75050D6f8c3Bf1;
    address internal constant USDRIF = 0x3A15461d8aE0F0Fb5Fa2629e9DA7D66A794a6e37;
    address internal constant USDT0 = 0x779Ded0c9e1022225f8E0630b35a9b54bE713736;
    address internal constant RIF = 0x2AcC95758f8b5F583470ba265EB685a8F45fC9D5;
    /// @dev Oku SwapRouter02 — the constructor's mandatory first aggregator. It is
    ///      whitelisted but INERT: `sell` refuses every pair until the owner sets a
    ///      sell route, and this rollout sets none (the RIF is withdrawn to the EOA
    ///      as rail inventory, task 32 B.4 option (a)).
    address internal constant SWAP_ROUTER_02 = 0x0B14ff67f0014046b4b99057Aec4509640b3947A;
    /// @dev The beta filler's operator EOA (holds the hot key in the filler Worker).
    address internal constant OPERATOR = 0xcafe35944e3195d59b4a354Ea23D60a0445c083a;

    /// @param operator         sends `executeFillAndRedeem` (and `initiateRedemption`).
    /// @param maxFillUsdt0     per-call USDT0 payout ceiling (`setMaxOutflowPerFill`);
    ///                         the $1k beta per-order cap.
    /// @param outflowLimitUsdt0 per-hour cumulative USDT0 ceiling (`setOutflowLimit`).
    /// @param fillMinRateWad   `fillMinRate[USDT0][USDRIF]`: USDRIF received per USDT0
    ///                         paid, raw units, WAD-scaled. 1e30 = at least 1 USDRIF
    ///                         per USDT0, i.e. the solver never pays above par.
    /// @param rifSellMinRateWad / rifSellMaxIn  the optional RIF → USDT0 `sell` route
    ///                         (option (b) of task 32 B.4). 0 = closed (the default).
    struct Params {
        address operator;
        uint256 maxFillUsdt0;
        uint256 outflowLimitUsdt0;
        uint256 fillMinRateWad;
        uint128 rifSellMinRateWad;
        uint128 rifSellMaxIn;
    }

    /// @dev The rollout defaults. Every limit fails closed on the contract until it is
    ///      set, so these are what makes the instance fill at all.
    function defaults() internal pure returns (Params memory) {
        return Params({
            operator: OPERATOR,
            maxFillUsdt0: 1_000e6, //    the $1k beta per-order cap (beta-caps 2026-10-22)
            outflowLimitUsdt0: 2_000e6, // = the EOA's HOURLY_USDT0 (INVENTORY-POLICY §5)
            fillMinRateWad: 1e30, //      ≥ 1 USDRIF (18 dec) per USDT0 (6 dec) paid
            rifSellMinRateWad: 0,
            rifSellMaxIn: 0
        });
    }

    function deploy() internal returns (UsdrifInventorySolver) {
        return new UsdrifInventorySolver(PERMIT3, SETTLEMENT, SWAP_ROUTER_02, MOC_CORE, MOC_QUEUE, USDRIF, USDT0);
    }

    /// @dev The owner calls, in order. Deliberately NOT here, because the constructor
    ///      already does them: `setupTokenApproval(USDT0)` (the Permit3 grant
    ///      Settlement pulls a plain order's payout through) and the whitelisting of
    ///      SwapRouter02. Nor any USDRIF → MoC approval: `_initiateRedemption`
    ///      `forceApprove`s exactly `qTP` to the MoC core inside every redemption.
    function configure(UsdrifInventorySolver s, Params memory p) internal {
        s.setOperator(p.operator, true);
        s.setFillRoute(USDT0, USDRIF, p.fillMinRateWad);
        s.setMaxOutflowPerFill(USDT0, p.maxFillUsdt0);
        s.setOutflowLimit(USDT0, p.outflowLimitUsdt0);
        if (p.rifSellMinRateWad != 0) {
            s.setSellRoute(RIF, USDT0, p.rifSellMinRateWad, p.rifSellMaxIn);
            s.setOutflowLimit(RIF, p.rifSellMaxIn);
        }
    }

    /// @dev Read every knob back from the code AT THE ADDRESS.
    function check(UsdrifInventorySolver s, Params memory p, address owner) internal view {
        require(address(s.permit3()) == PERMIT3, "permit3 mismatch");
        require(address(s.settlement()) == SETTLEMENT, "settlement mismatch");
        require(s.EXECUTOR() == EXECUTOR, "EXECUTOR mismatch (not the live Settlement's executor)");
        require(address(s.mocCore()) == MOC_CORE, "mocCore mismatch");
        require(address(s.mocQueue()) == MOC_QUEUE, "mocQueue mismatch");
        require(s.usdrif() == USDRIF, "usdrif mismatch");
        require(s.owner() == owner, "owner mismatch");
        require(s.operators(p.operator), "operator not set");
        require(s.aggregators(SWAP_ROUTER_02), "SwapRouter02 not whitelisted");
        require(s.isKnownToken(USDT0) && s.isKnownToken(USDRIF), "tokens not registered");
        require(s.fillMinRate(USDT0, USDRIF) == p.fillMinRateWad, "fill route mismatch");
        require(s.maxOutflowPerFill(USDT0) == p.maxFillUsdt0, "maxOutflowPerFill mismatch");
        require(s.outflowLimit(USDT0) == p.outflowLimitUsdt0, "outflowLimit mismatch");
        (uint128 rate, uint128 maxIn) = s.sellRoutes(RIF, USDT0);
        require(rate == p.rifSellMinRateWad && maxIn == p.rifSellMaxIn, "RIF sell route mismatch");
    }
}

/// @title DeployUsdrifInventorySolver
/// @notice Deploys and configures the {UsdrifInventorySolver} that fills USDRIF →
///         USD₮0 maker orders with a same-transaction MoC redemption
///         (`executeFillAndRedeem`), against the LIVE Rootstock beta core
///         (Settlement `0xe6ED…ddf5`, built from b23ec90). Task 32 Part 1, A.4–A.6.
///
///  STATUS: NOT YET DEPLOYED. Run without `--broadcast` first: that is a full dry run
///  (forge simulates every call against the live chain, then this script reads every
///  knob back). See docs/deployment-rootstock-beta.md, "UsdrifInventorySolver".
///
///  ⚠ RUN WITH `FOUNDRY_PROFILE=solvers-deploy` (Cancun: Rootstock has no Prague).
///
///  One broadcast, plain CREATE from the signer (who becomes `owner`), then the
///  owner calls of {UsdrifSolverSetup.configure}, then the OPTIONAL funding
///  transfers. The signer comes from the CLI (`--account`, `--ledger`, …).
///
///  Env (all optional; unset = the {UsdrifSolverSetup.defaults})
///  ───
///    OPERATOR              default 0xcafe35944e3195d59b4a354Ea23D60a0445c083a
///    MAX_FILL_USDT0        raw 6-dec, default 1_000e6 ($1k beta cap; refused above it)
///    OUTFLOW_LIMIT_USDT0   raw 6-dec per hour, default 2_000e6
///    FILL_MIN_RATE_WAD     default 1e30 (≥ 1 USDRIF per USD₮0 paid)
///    RIF_SELL_MIN_RATE_WAD / RIF_SELL_MAX_IN   default 0 / 0 (no RIF sale route)
///    FUND_USDT0            raw 6-dec the SIGNER transfers to the new solver, default 0
///    FUND_RBTC_WEI         RBTC (wei) the signer sends for MoC exec fees, default 0
///                          (≈ 8.9e12 wei per op at 23.7 Mwei: 1e15 ≈ 110 ops)
///
///  Usage
///  ─────
///      FOUNDRY_PROFILE=solvers-deploy forge script \
///        packages/solvers/script/DeployUsdrifInventorySolver.s.sol \
///        --rpc-url https://public-node.rsk.co --account deployer --sender 0x00001d47… \
///        --legacy --with-gas-price 24406880          # dry run; add --broadcast to send
contract DeployUsdrifInventorySolver is Script {
    function run() public returns (UsdrifInventorySolver s) {
        require(block.chainid == 30, "Rootstock (chain 30) only: the addresses are the live beta's");
        require(UsdrifSolverSetup.SETTLEMENT.code.length != 0, "Settlement has no code");
        require(
            address(Settlement(payable(UsdrifSolverSetup.SETTLEMENT)).EXECUTOR()) == UsdrifSolverSetup.EXECUTOR,
            "Settlement EXECUTOR is not the recorded one"
        );
        UsdrifSolverSetup.Params memory p = params();
        uint256 fundUsdt0 = vm.envOr("FUND_USDT0", uint256(0));
        uint256 fundRbtc = vm.envOr("FUND_RBTC_WEI", uint256(0));
        require(fundUsdt0 <= p.outflowLimitUsdt0 * 10, "FUND_USDT0 implausibly large (> 10 windows of outflow)");

        console.log("--- UsdrifInventorySolver (chain %s) ---", block.chainid);
        console.log("operator          ", p.operator);
        console.log("maxFill USDT0     ", p.maxFillUsdt0);
        console.log("outflow USDT0 / h ", p.outflowLimitUsdt0);
        console.log("fill min rate wad ", p.fillMinRateWad);
        console.log("RIF sell route    ", p.rifSellMinRateWad == 0 ? "closed" : "open");
        console.log("fund USDT0 / RBTC ", fundUsdt0, fundRbtc);

        vm.startBroadcast();
        s = UsdrifSolverSetup.deploy();
        UsdrifSolverSetup.configure(s, p);
        if (fundUsdt0 != 0) require(IERC20Lite(UsdrifSolverSetup.USDT0).transfer(address(s), fundUsdt0), "fund USDT0");
        if (fundRbtc != 0) {
            (bool ok,) = address(s).call{value: fundRbtc}("");
            require(ok, "fund RBTC");
        }
        vm.stopBroadcast();

        // The CREATE's sender, i.e. the broadcasting signer: the solver's owner.
        address owner = s.owner();
        console.log("UsdrifInventorySolver", address(s));
        console.log("owner                ", owner);
        UsdrifSolverSetup.check(s, p, owner);
        console.log("configuration verified");
    }

    /// @dev {UsdrifSolverSetup.defaults} overlaid with the env, each bounded.
    function params() public view returns (UsdrifSolverSetup.Params memory p) {
        p = UsdrifSolverSetup.defaults();
        p.operator = vm.envOr("OPERATOR", p.operator);
        p.maxFillUsdt0 = vm.envOr("MAX_FILL_USDT0", p.maxFillUsdt0);
        p.outflowLimitUsdt0 = vm.envOr("OUTFLOW_LIMIT_USDT0", p.outflowLimitUsdt0);
        p.fillMinRateWad = vm.envOr("FILL_MIN_RATE_WAD", p.fillMinRateWad);
        uint256 rifRate = vm.envOr("RIF_SELL_MIN_RATE_WAD", uint256(0));
        uint256 rifMax = vm.envOr("RIF_SELL_MAX_IN", uint256(0));
        require(p.operator != address(0) && p.operator.code.length == 0, "OPERATOR must be an EOA");
        require(p.maxFillUsdt0 != 0 && p.maxFillUsdt0 <= 1_000e6, "MAX_FILL_USDT0 must be in (0, 1000e6]: the beta cap");
        require(p.outflowLimitUsdt0 >= p.maxFillUsdt0, "OUTFLOW_LIMIT_USDT0 below one max fill");
        // Never above par, and never a floor so low it stops bounding the operator.
        require(p.fillMinRateWad >= 0.9e30 && p.fillMinRateWad <= 1.1e30, "FILL_MIN_RATE_WAD outside [0.9e30, 1.1e30]");
        require(rifRate <= type(uint128).max && rifMax <= type(uint128).max, "RIF sell route does not fit uint128");
        require((rifRate == 0) == (rifMax == 0), "set RIF_SELL_MIN_RATE_WAD and RIF_SELL_MAX_IN together");
        p.rifSellMinRateWad = uint128(rifRate);
        p.rifSellMaxIn = uint128(rifMax);
    }
}
