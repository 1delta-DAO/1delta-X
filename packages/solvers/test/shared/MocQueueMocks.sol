// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "forge-std/interfaces/IERC20.sol";

/// @dev The permissionless MoC guard entry the 2026-09-30 RIF findings rely on:
///      `execute()` is `external notPaused nonReentrant` with no access control,
///      and as the guard is the caller of `MocQueue.execute`, the queue's
///      `onlyMocMultiCollateralGuard` gate is satisfied for ANY caller.
interface IMocGuardExecute {
    function execute() external;
}

/// @dev RIF-1 venue: models a whitelisted router driven along an attacker pool
///      whose hook token runs inside the solver's measured window. It runs the REAL
///      guard (MoC delivers the solver's own redemption RIF) and pulls that RIF out
///      through the just-granted allowance. Only the venue wrapper is modelled.
contract AuditQueueOffsetVenue {
    address public immutable guard;
    address public immutable rif;

    constructor(address _guard, address _rif) {
        guard = _guard;
        rif = _rif;
    }

    function run(address solver, address attacker) external {
        IMocGuardExecute(guard).execute();
        IERC20(rif).transferFrom(solver, attacker, IERC20(rif).balanceOf(solver));
    }

    /// @dev RIF-1.v1 / RIF-2.v1 shape: take `amountIn` of `tokenIn` to the attacker
    ///      and let the queue pay the solver its own proceeds in `tokenOut` instead.
    function divert(address tokenIn, uint256 amountIn, address solver, address attacker) external {
        IERC20(tokenIn).transferFrom(solver, attacker, amountIn);
        IMocGuardExecute(guard).execute();
    }
}

/// @dev RIF-2: a maker-chosen MAKE module. The core calls `makeOnBehalf` on it;
///      the fallback ignores the arguments and runs MoC's queue mid-fill.
contract AuditGuardKickerModule {
    address public immutable guard;

    constructor(address _guard) {
        guard = _guard;
    }

    fallback() external {
        IMocGuardExecute(guard).execute();
    }
}

/// @dev A received token with a transfer hook that runs MoC's queue — the
///      defence-in-depth case for the fill bracket: no item, yet code runs inside
///      the measured fill.
contract AuditQueueHookToken {
    string public constant name = "HOOK";
    string public constant symbol = "HOOK";
    uint8 public constant decimals = 18;
    address public immutable guard;
    bool public armed;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(address _guard) {
        guard = _guard;
    }

    function arm(bool on) external {
        armed = on;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        if (armed) IMocGuardExecute(guard).execute();
        return true;
    }
}
