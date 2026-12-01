// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";

import {Settlement} from "@core/settlement/Settlement.sol";
import {RootstockInventorySolver} from "@solvers/inventory/RootstockInventorySolver.sol";

interface IERC20Lite {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

/// @notice The {RootstockInventorySolver} configuration the Rootstock beta runs with
///         (task 32 Part 1), and the calls that apply it. A LIBRARY so the deploy
///         script below and the live-fork test
///         (packages/solvers/test/RootstockInventorySolverLive.fork.t.sol) configure the
///         instance through the SAME code: what the fork test proves is what the
///         broadcast sends.
library RootstockSolverSetup {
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
    address internal constant WRBTC = 0x542fDA317318eBF1d3DEAf76E0b632741A7e677d;
    /// @dev Oku SwapRouter02 — the constructor's mandatory first aggregator: the venue
    ///      of swap-funded fills (`executeSwapFillAndRedeem`). `sell` stays closed:
    ///      it refuses every pair until the owner sets a sell route, and this rollout
    ///      sets none (the RIF is withdrawn to the EOA as rail inventory, task 32 B.4
    ///      option (a)).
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
    /// @param rifFillMinRateWad `fillMinRate[RIF][USDRIF]`: USDRIF the swap→redeem refill
    ///                         must bring in per RIF paid out (`executeFillSwapAndRedeem`),
    ///                         raw units, WAD-scaled. A LOOSE backstop (3e16 = $0.03/RIF):
    ///                         the tight check is in-contract — the USDRIF brought in must
    ///                         be worth the RIF paid at MoC's `getPACtp` — and RIF cannot
    ///                         leave through any other fill entry.
    /// @param maxFillRif / outflowLimitRif  per-call / per-hour RIF payout ceilings.
    /// @param usdrifFillMinRateWad `fillMinRate[USDRIF][RIF]`: RIF the swap→mint refill
    ///                         must bring in per USDRIF paid out of the float
    ///                         (`executeFillSwapAndMint`). A LOOSE backstop (10e18 = at
    ///                         most $0.10/RIF); the tight check is MoC's `getPACtp`, as
    ///                         on the RIF path. 0 = no mint-backed USDRIF fills.
    /// @param maxFillUsdrif / outflowLimitUsdrif  per-call / per-hour USDRIF payout ceilings.
    /// @param rifInMinRateWad  `fillMinRate[USDT0][RIF]`: RIF received per USDT0 paid on
    ///                         a RIF-selling order (`executeFillAndMint`,
    ///                         `executeSwapFillAndMint`), raw units, WAD-scaled. A LOOSE
    ///                         backstop (1e31 = at most $0.10/RIF); the tight check is
    ///                         in-contract against `getPACtp`. 0 = no RIF-selling fills.
    /// @param rifSellMinRateWad / rifSellMaxIn  the optional RIF → USDT0 `sell` route
    ///                         (option (b) of task 32 B.4). 0 = closed (the default).
    struct Params {
        address operator;
        uint256 maxFillUsdt0;
        uint256 outflowLimitUsdt0;
        uint256 fillMinRateWad;
        uint256 rifFillMinRateWad;
        uint256 maxFillRif;
        uint256 outflowLimitRif;
        uint256 usdrifFillMinRateWad;
        uint256 maxFillUsdrif;
        uint256 outflowLimitUsdrif;
        uint256 rifInMinRateWad;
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
            rifFillMinRateWad: 3e16, //   ≥ 0.03 USDRIF per RIF paid (RIF ≈ $0.048, 2026-11-25)
            maxFillRif: 20_000e18, //     ≈ $1k at $0.048: the beta per-order cap in RIF
            outflowLimitRif: 40_000e18, // ≈ $2k per hour
            usdrifFillMinRateWad: 10e18, // ≥ 10 RIF per USDRIF paid (≤ $0.10/RIF)
            maxFillUsdrif: 1_000e18, //  the $1k beta per-order cap in USDRIF
            outflowLimitUsdrif: 2_000e18, // per hour
            rifInMinRateWad: 1e31, //     ≥ 10 RIF (18 dec) per USDT0 (6 dec) paid (≤ $0.10/RIF)
            rifSellMinRateWad: 0,
            rifSellMaxIn: 0
        });
    }

    function deploy() internal returns (RootstockInventorySolver) {
        return new RootstockInventorySolver(PERMIT3, SETTLEMENT, SWAP_ROUTER_02, MOC_CORE, MOC_QUEUE, USDRIF, USDT0);
    }

    /// @dev The owner calls, in order. Deliberately NOT here, because the constructor
    ///      already does them: `setupTokenApproval(USDT0)` (the Permit3 grant
    ///      Settlement pulls a plain order's payout through), the whitelisting of
    ///      SwapRouter02 and the one standing USDRIF → MoC approval.
    ///
    ///      WRBTC, RIF and USDRIF get Settlement grants so a PULL order can be paid in
    ///      them: by a swap-funded fill (`executeSwap*`; priced as USD₮0 → the maker's
    ///      token), or out of the RIF / USDRIF floats (`executeFillSwapAnd*`).
    function configure(RootstockInventorySolver s, Params memory p) internal {
        s.setOperator(p.operator, true);
        // The operator EOA lends RIF fills their shortfall; `returnToFunder` pays back
        // exactly what was lent (never more — the funder IS the operator's hot key).
        s.setFunder(p.operator);
        s.setupTokenApproval(WRBTC);
        s.setupTokenApproval(RIF);
        s.setupTokenApproval(USDRIF);
        s.setFillRoute(USDT0, USDRIF, p.fillMinRateWad);
        if (p.rifInMinRateWad != 0) s.setFillRoute(USDT0, RIF, p.rifInMinRateWad);
        s.setMaxOutflowPerFill(USDT0, p.maxFillUsdt0);
        s.setOutflowLimit(USDT0, p.outflowLimitUsdt0);
        if (p.rifFillMinRateWad != 0) {
            s.setFillRoute(RIF, USDRIF, p.rifFillMinRateWad);
            s.setMaxOutflowPerFill(RIF, p.maxFillRif);
            s.setOutflowLimit(RIF, p.outflowLimitRif);
        }
        if (p.usdrifFillMinRateWad != 0) {
            s.setFillRoute(USDRIF, RIF, p.usdrifFillMinRateWad);
            s.setMaxOutflowPerFill(USDRIF, p.maxFillUsdrif);
            s.setOutflowLimit(USDRIF, p.outflowLimitUsdrif);
        }
        if (p.rifSellMinRateWad != 0) {
            s.setSellRoute(RIF, USDT0, p.rifSellMinRateWad, p.rifSellMaxIn);
            // RIF's hourly budget is shared by fills and `sell`: the fill limit wins when set.
            if (p.rifFillMinRateWad == 0) s.setOutflowLimit(RIF, p.rifSellMaxIn);
        }
    }

    /// @dev Read every knob back from the code AT THE ADDRESS.
    function check(RootstockInventorySolver s, Params memory p, address owner) internal view {
        require(address(s.permit3()) == PERMIT3, "permit3 mismatch");
        require(address(s.settlement()) == SETTLEMENT, "settlement mismatch");
        require(s.EXECUTOR() == EXECUTOR, "EXECUTOR mismatch (not the live Settlement's executor)");
        require(address(s.mocCore()) == MOC_CORE, "mocCore mismatch");
        require(address(s.mocQueue()) == MOC_QUEUE, "mocQueue mismatch");
        require(s.usdrif() == USDRIF, "usdrif mismatch");
        require(s.owner() == owner, "owner mismatch");
        require(s.operators(p.operator), "operator not set");
        require(s.funder() == p.operator, "funder is not the operator EOA");
        require(s.aggregators(SWAP_ROUTER_02), "SwapRouter02 not whitelisted");
        require(s.isKnownToken(USDT0) && s.isKnownToken(USDRIF), "tokens not registered");
        require(s.isKnownToken(WRBTC) && s.isKnownToken(RIF), "swap-fill output tokens not registered");
        require(IERC20Lite(USDRIF).allowance(address(s), MOC_CORE) == type(uint256).max, "MoC USDRIF approval missing");
        require(IERC20Lite(RIF).allowance(address(s), MOC_CORE) == type(uint256).max, "MoC RIF approval missing");
        require(s.usdt0() == USDT0, "usdt0 mismatch");
        require(s.fillMinRate(USDT0, RIF) == p.rifInMinRateWad, "RIF-in fill route mismatch");
        require(s.fillMinRate(USDRIF, RIF) == p.usdrifFillMinRateWad, "USDRIF fill route mismatch");
        if (p.usdrifFillMinRateWad != 0) {
            require(s.maxOutflowPerFill(USDRIF) == p.maxFillUsdrif, "USDRIF maxOutflowPerFill mismatch");
            require(s.outflowLimit(USDRIF) == p.outflowLimitUsdrif, "USDRIF outflowLimit mismatch");
        }
        require(s.fillMinRate(USDT0, USDRIF) == p.fillMinRateWad, "fill route mismatch");
        require(s.maxOutflowPerFill(USDT0) == p.maxFillUsdt0, "maxOutflowPerFill mismatch");
        require(s.outflowLimit(USDT0) == p.outflowLimitUsdt0, "outflowLimit mismatch");
        require(s.rif() == RIF, "rif mismatch (mocCore.acToken)");
        require(s.fillMinRate(RIF, USDRIF) == p.rifFillMinRateWad, "RIF fill route mismatch");
        if (p.rifFillMinRateWad != 0) {
            require(s.maxOutflowPerFill(RIF) == p.maxFillRif, "RIF maxOutflowPerFill mismatch");
            require(s.outflowLimit(RIF) == p.outflowLimitRif, "RIF outflowLimit mismatch");
        }
        (uint128 rate, uint128 maxIn) = s.sellRoutes(RIF, USDT0);
        require(rate == p.rifSellMinRateWad && maxIn == p.rifSellMaxIn, "RIF sell route mismatch");
    }
}

/// @title DeployRootstockInventorySolver
/// @notice Deploys and configures the {RootstockInventorySolver} that fills USDRIF →
///         USD₮0 maker orders with a same-transaction MoC redemption
///         (`executeFillAndRedeem`), against the LIVE Rootstock beta core
///         (Settlement `0xe6ED…ddf5`, built from b23ec90). Task 32 Part 1, A.4–A.6.
///
///  STATUS: NOT YET DEPLOYED. Run without `--broadcast` first: that is a full dry run
///  (forge simulates every call against the live chain, then this script reads every
///  knob back). See docs/deployment-rootstock-beta.md, "RootstockInventorySolver".
///
///  ⚠ RUN WITH `FOUNDRY_PROFILE=solvers-deploy` (Cancun: Rootstock has no Prague).
///
///  One broadcast, plain CREATE from the signer (who becomes `owner`), then the
///  owner calls of {RootstockSolverSetup.configure}, then the OPTIONAL funding
///  transfers. The signer comes from the CLI (`--account`, `--ledger`, …).
///
///  Env (all optional; unset = the {RootstockSolverSetup.defaults})
///  ───
///    OPERATOR              default 0xcafe35944e3195d59b4a354Ea23D60a0445c083a
///    MAX_FILL_USDT0        raw 6-dec, default 1_000e6 ($1k beta cap; refused above it)
///    OUTFLOW_LIMIT_USDT0   raw 6-dec per hour, default 2_000e6
///    FILL_MIN_RATE_WAD     default 1e30 (≥ 1 USDRIF per USD₮0 paid)
///    RIF_FILL_MIN_RATE_WAD default 3e16 (≥ 0.03 USDRIF per RIF paid; 0 = no RIF fills)
///    MAX_FILL_RIF / OUTFLOW_LIMIT_RIF  default 20_000e18 / 40_000e18 (raw 18-dec)
///    USDRIF_FILL_MIN_RATE_WAD default 10e18 (≥ 10 RIF per USDRIF paid; 0 = no mint-backed USDRIF fills)
///    MAX_FILL_USDRIF / OUTFLOW_LIMIT_USDRIF  default 1_000e18 / 2_000e18
///    RIF_IN_MIN_RATE_WAD   default 1e31 (≥ 10 RIF per USD₮0 paid; 0 = no RIF-selling fills)
///    RIF_SELL_MIN_RATE_WAD / RIF_SELL_MAX_IN   default 0 / 0 (no RIF sale route)
///    FUND_USDT0            raw 6-dec the SIGNER transfers to the new solver, default 0
///    FUND_RBTC_WEI         RBTC (wei) the signer sends for MoC exec fees, default 0
///                          (≈ 8.9e12 wei per op at 23.7 Mwei: 1e15 ≈ 110 ops)
///
///  Usage
///  ─────
///      FOUNDRY_PROFILE=solvers-deploy forge script \
///        packages/solvers/script/DeployRootstockInventorySolver.s.sol \
///        --rpc-url https://public-node.rsk.co --account deployer --sender 0x00001d47… \
///        --legacy --with-gas-price 24406880          # dry run; add --broadcast to send
contract DeployRootstockInventorySolver is Script {
    function run() public returns (RootstockInventorySolver s) {
        require(block.chainid == 30, "Rootstock (chain 30) only: the addresses are the live beta's");
        require(RootstockSolverSetup.SETTLEMENT.code.length != 0, "Settlement has no code");
        require(
            address(Settlement(payable(RootstockSolverSetup.SETTLEMENT)).EXECUTOR()) == RootstockSolverSetup.EXECUTOR,
            "Settlement EXECUTOR is not the recorded one"
        );
        RootstockSolverSetup.Params memory p = params();
        uint256 fundUsdt0 = vm.envOr("FUND_USDT0", uint256(0));
        uint256 fundRbtc = vm.envOr("FUND_RBTC_WEI", uint256(0));
        require(fundUsdt0 <= p.outflowLimitUsdt0 * 10, "FUND_USDT0 implausibly large (> 10 windows of outflow)");

        console.log("--- RootstockInventorySolver (chain %s) ---", block.chainid);
        console.log("operator          ", p.operator);
        console.log("maxFill USDT0     ", p.maxFillUsdt0);
        console.log("outflow USDT0 / h ", p.outflowLimitUsdt0);
        console.log("fill min rate wad ", p.fillMinRateWad);
        console.log("RIF fill rate wad ", p.rifFillMinRateWad);
        console.log("maxFill RIF / h   ", p.maxFillRif, p.outflowLimitRif);
        console.log("USDRIF fill rate  ", p.usdrifFillMinRateWad);
        console.log("maxFill USDRIF / h", p.maxFillUsdrif, p.outflowLimitUsdrif);
        console.log("RIF-in rate wad   ", p.rifInMinRateWad);
        console.log("RIF sell route    ", p.rifSellMinRateWad == 0 ? "closed" : "open");
        console.log("fund USDT0 / RBTC ", fundUsdt0, fundRbtc);

        vm.startBroadcast();
        s = RootstockSolverSetup.deploy();
        RootstockSolverSetup.configure(s, p);
        if (fundUsdt0 != 0) require(IERC20Lite(RootstockSolverSetup.USDT0).transfer(address(s), fundUsdt0), "fund USDT0");
        if (fundRbtc != 0) {
            (bool ok,) = address(s).call{value: fundRbtc}("");
            require(ok, "fund RBTC");
        }
        vm.stopBroadcast();

        // The CREATE's sender, i.e. the broadcasting signer: the solver's owner.
        address owner = s.owner();
        console.log("RootstockInventorySolver", address(s));
        console.log("owner                ", owner);
        RootstockSolverSetup.check(s, p, owner);
        console.log("configuration verified");
    }

    /// @dev {RootstockSolverSetup.defaults} overlaid with the env, each bounded.
    function params() public view returns (RootstockSolverSetup.Params memory p) {
        p = RootstockSolverSetup.defaults();
        p.operator = vm.envOr("OPERATOR", p.operator);
        p.maxFillUsdt0 = vm.envOr("MAX_FILL_USDT0", p.maxFillUsdt0);
        p.outflowLimitUsdt0 = vm.envOr("OUTFLOW_LIMIT_USDT0", p.outflowLimitUsdt0);
        p.fillMinRateWad = vm.envOr("FILL_MIN_RATE_WAD", p.fillMinRateWad);
        p.rifFillMinRateWad = vm.envOr("RIF_FILL_MIN_RATE_WAD", p.rifFillMinRateWad);
        p.maxFillRif = vm.envOr("MAX_FILL_RIF", p.maxFillRif);
        p.outflowLimitRif = vm.envOr("OUTFLOW_LIMIT_RIF", p.outflowLimitRif);
        p.usdrifFillMinRateWad = vm.envOr("USDRIF_FILL_MIN_RATE_WAD", p.usdrifFillMinRateWad);
        p.maxFillUsdrif = vm.envOr("MAX_FILL_USDRIF", p.maxFillUsdrif);
        p.outflowLimitUsdrif = vm.envOr("OUTFLOW_LIMIT_USDRIF", p.outflowLimitUsdrif);
        p.rifInMinRateWad = vm.envOr("RIF_IN_MIN_RATE_WAD", p.rifInMinRateWad);
        uint256 rifRate = vm.envOr("RIF_SELL_MIN_RATE_WAD", uint256(0));
        uint256 rifMax = vm.envOr("RIF_SELL_MAX_IN", uint256(0));
        require(p.operator != address(0) && p.operator.code.length == 0, "OPERATOR must be an EOA");
        require(p.maxFillUsdt0 != 0 && p.maxFillUsdt0 <= 1_000e6, "MAX_FILL_USDT0 must be in (0, 1000e6]: the beta cap");
        require(p.outflowLimitUsdt0 >= p.maxFillUsdt0, "OUTFLOW_LIMIT_USDT0 below one max fill");
        // Never above par, and never a floor so low it stops bounding the operator.
        require(p.fillMinRateWad >= 0.9e30 && p.fillMinRateWad <= 1.1e30, "FILL_MIN_RATE_WAD outside [0.9e30, 1.1e30]");
        // RIF fills (0 = closed): the refill check `qACmin ≥ RIF paid` is the tight bound;
        // this floor only has to stay under the market — never above ~$0.10/RIF.
        require(p.rifFillMinRateWad <= 0.1e18, "RIF_FILL_MIN_RATE_WAD above $0.10/RIF");
        require(p.rifFillMinRateWad == 0 || (p.maxFillRif != 0 && p.outflowLimitRif >= p.maxFillRif), "RIF fill caps unset");
        // The mint side mirrors it: floors never looser than $0.10/RIF (MoC's price is
        // the tight bound either way).
        require(p.usdrifFillMinRateWad == 0 || p.usdrifFillMinRateWad >= 10e18, "USDRIF_FILL_MIN_RATE_WAD below 10 RIF/USDRIF");
        require(
            p.usdrifFillMinRateWad == 0 || (p.maxFillUsdrif != 0 && p.maxFillUsdrif <= 1_000e18 && p.outflowLimitUsdrif >= p.maxFillUsdrif),
            "USDRIF fill caps unset or above the beta cap"
        );
        require(p.rifInMinRateWad == 0 || p.rifInMinRateWad >= 1e31, "RIF_IN_MIN_RATE_WAD below 10 RIF/USDT0");
        require(rifRate <= type(uint128).max && rifMax <= type(uint128).max, "RIF sell route does not fit uint128");
        require((rifRate == 0) == (rifMax == 0), "set RIF_SELL_MIN_RATE_WAD and RIF_SELL_MAX_IN together");
        p.rifSellMinRateWad = uint128(rifRate);
        p.rifSellMaxIn = uint128(rifMax);
    }
}
