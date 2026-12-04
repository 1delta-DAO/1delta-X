// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";

import {RootstockRedeemSolver} from "@solvers/inventory/RootstockRedeemSolver.sol";

import {RootstockSolverSetup} from "./DeployRootstockInventorySolver.s.sol";

interface IERC20Approve {
    function approve(address spender, uint256 amount) external returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
    function balanceOf(address who) external view returns (uint256);
}

interface IMocFeeToken {
    function feeToken() external view returns (address);
}

/// @title ApproveRedeemSolverMocFee
/// @notice The redeem solver v2's MOC grant: `execute(MOC, approve(MoC core, max))`, signed by
///         its OWNER (the deployer keystore). MoC charges its 0.2 % mint/redeem fee in MOC, at
///         a third off, only when the op's sender (the solver, never the funder EOA) holds MOC
///         AND has approved MoC's core; otherwise in RIF. The constructor grants RIF and USDRIF
///         to the core but not MOC (RootstockRedeemFeeCost.fork.t.sol measures the saving).
///         `AMOUNT=0` revokes.
///
///      FOUNDRY_PROFILE=solvers-deploy forge script \
///        packages/solvers/script/ApproveRedeemSolverMocFee.s.sol \
///        --rpc-url https://public-node.rsk.co --account deployer --sender 0x00001d47… \
///        --legacy --with-gas-price 24406880          # add --broadcast to send
contract ApproveRedeemSolverMocFee is Script {
    address internal constant MOC = 0x9AC7fE28967B30E3A4e6e03286d715b42B453D10;
    address internal constant REDEEM_SOLVER_V2 = 0x4F3A17eaE5C9D0f5a8cdeB45365eDd00556DbA9A;

    function run() public {
        require(block.chainid == 30, "Rootstock (chain 30) only");
        RootstockRedeemSolver s = RootstockRedeemSolver(payable(vm.envOr("SOLVER", REDEEM_SOLVER_V2)));
        uint256 amount = vm.envOr("AMOUNT", type(uint256).max);
        address core = RootstockSolverSetup.MOC_CORE;
        require(address(s.mocCore()) == core, "solver's MoC core is not the recorded one");
        require(IMocFeeToken(core).feeToken() == MOC, "MoC's fee token is not MOC");
        require(msg.sender == s.owner(), "--sender must be the solver's owner");

        console.log("solver          ", address(s));
        console.log("owner (signs)   ", msg.sender);
        console.log("MOC held        ", IERC20Approve(MOC).balanceOf(address(s)));
        console.log("allowance before", IERC20Approve(MOC).allowance(address(s), core));

        vm.startBroadcast();
        s.execute(MOC, abi.encodeCall(IERC20Approve.approve, (core, amount)));
        vm.stopBroadcast();

        uint256 after_ = IERC20Approve(MOC).allowance(address(s), core);
        console.log("allowance after ", after_);
        require(after_ == amount, "allowance not set");
    }
}
