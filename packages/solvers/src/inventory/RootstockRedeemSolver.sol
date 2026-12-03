// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PackedArraysMem} from "@core/settlement/PackedArraysMem.sol";
import {PackedArrays} from "@core/settlement/PackedArrays.sol";

import {IERC20} from "forge-std/interfaces/IERC20.sol";

import {SafeTransferLib} from "@core/utils/SafeTransferLib.sol";
import {IPermit3} from "@core/interfaces/IPermit3.sol";
import {Settlement, Order, CallbackMode} from "@core/settlement/Settlement.sol";
import {DutchAuction} from "@core/settlement/DutchAuction.sol";

import {IMocRifCore, IMocQueueFees} from "./RootstockInventorySolver.sol";

/// @notice A maker's signed ERC-2612 permit, run by {RootstockRedeemSolver.fill} BEFORE the
///         fills: `token.permit(owner, Settlement, value, deadline, v, r, s)`. The spender is
///         fixed to Settlement (Settlement's direct-approval fallback pulls the maker's input
///         with it). `owner` must be the maker of one of the call's orders.
struct MakerPermit {
    address token;
    address owner;
    uint256 value;
    uint256 deadline;
    uint8 v;
    bytes32 r;
    bytes32 s;
}

/// @notice A swap leg at an owner-whitelisted venue (operator-built calldata, opaque here;
///         every check is a balance delta). See {FillLeg.kind}.
struct RedeemSwapLeg {
    address venue;
    address tokenIn;
    uint256 amountIn;
    bytes data;
}

/// @notice One order of a {RootstockRedeemSolver.fill} call.
/// @param maxSpent The operator's bound on the order's output token this fill may pay
///        (measured): the quote's price, so a maker who moves the price maker-ward
///        between the quote and inclusion cannot reach past it (audit 2026-09-30
///        PERIPH-1.v2). `type(uint256).max` = none (the owner's rates still apply).
/// @param kind `KIND_PLAIN` (0): the order's output token is paid out of what this
///        contract holds (and {draw}s). `KIND_SWAP_FUNDED` (1): `swap` first buys the
///        output token with `swap.tokenIn`, the fill pays it out (e.g. WRBTC bought with
///        USD₮0). `KIND_SWAP_PROCEEDS` (2): a MoC-token payout (RIF or USDRIF) and the
///        maker's token swapped into the OTHER MoC token after the fill (`swap.venue == 0`
///        when the maker already pays it).
/// @param draw Borrowed from the {RootstockRedeemSolver.funder} BEFORE the measured
///        window: of the output token (kinds 0, 2) or of `swap.tokenIn` (kind 1).
struct FillLeg {
    Order order;
    bytes sig;
    uint256 fillAmountIn;
    uint256 maxSpent;
    uint8 kind;
    uint256 draw;
    RedeemSwapLeg swap;
}

/// @notice The optional MoC operation of a {RootstockRedeemSolver.fill} call, after its
///         fills. `kind` 0 = none, 1 = `redeemTP` (`qTP` USDRIF, `limit` = qACmin RIF),
///         2 = `mintTP` (`qTP` USDRIF, `limit` = qACmax RIF). `draw` is borrowed from
///         the funder first: USDRIF for a redemption, RIF for a mint.
///         `qTP` / `limit` = `type(uint256).max` take this contract's whole balance.
struct MocOp {
    uint8 kind;
    uint256 qTP;
    uint256 limit;
    uint256 draw;
}

/// @title RootstockRedeemSolver
/// @notice The redeem solver v2 (task 34): Rootstock fills out of ONE treasury, the
///         operator's wallet (the {funder}), with an optional MoC redemption or mint in
///         the same transaction. One entry, {fill}, takes any number of orders, the
///         makers' ERC-2612 permits and one MoC operation:
///
///           1. run the makers' permits (a gasless maker fills in this one transaction);
///           2. per order: borrow what it pays from the funder, settle, measure, check
///              (the owner's rate and caps, and MoC's price whenever RIF is on a side);
///           3. the MoC op, if any: redeem / mint, the exec fee from `msg.value`;
///           4. sweep everything this contract holds back to the funder.
///
///  What changed from v1 (`RootstockInventorySolver`, kept for its fork-tested checks):
///   - The REDEMPTION IS DECOUPLED from the maker's token. v1 redeemed (or minted) the
///     maker's own input in the fill. v2 redeems whatever USDRIF it is told to (the
///     maker's, the funder's, or none), so a RIF buy paid in USD₮0 needs no swap, and
///     several fills can share one MoC op ("batch"), or none until inventory runs low.
///   - RIF and USDRIF may therefore leave in a fill WITHOUT a same-tx refill. Every fill
///     with RIF on either side is valued at MoC's own price (`getPACtp`, USD₮0 at par
///     with USDRIF) and must bring in at least what it pays out (review 2026-12-01 F-2,
///     generalised from v1's float fills).
///   - Nothing is kept between calls when a funder is set: every call ends by sweeping
///     the tokens it touched, the MoC tokens and the native coin to the funder. The
///     MoC queue still pays its proceeds here (`recipient == msg.sender`); they go back
///     on the next call or by {sweepToFunder}. v1's "return only what was lent" bound
///     (review 2026-12-01 F-1) protected a balance this contract no longer keeps: the
///     funder is the owner-set treasury and the operator cannot change it.
///   - No `sell` / sell routes (the treasury recycles), no RBTC float (the operator
///     sends the exec fee).
///
///  Unchanged from v1: owner-only custody and config; operator-only fills under the
///  owner's {fillMinRate}, {maxOutflowPerFill} and window {outflowBudget}; the
///  operator's `maxSpent`; item-free one-token-each-way orders; delta-verify orders
///  delivered by {onSettlementFill} and naming this contract; every measured window
///  bracketed by MoC's queue head (audit 2026-09-30 RIF-1/RIF-2); one storage lock.
contract RootstockRedeemSolver {
    IPermit3 public immutable permit3;
    Settlement public immutable settlement;
    IMocRifCore public immutable mocCore;
    IMocQueueFees public immutable mocQueue;
    address public immutable usdrif;
    /// @notice MoC's collateral token (RIF), read from `mocCore.acToken()`.
    address public immutable rif;
    /// @notice The USD stable valued at par with USDRIF (USD₮0).
    address public immutable usdt0;
    /// @dev `10 ** (18 - usdt0.decimals())`: USD₮0 raw units → USDRIF (18) units.
    uint256 internal immutable USD_SCALE;
    /// @notice Settlement's callback trampoline, the only caller {onSettlementFill} accepts.
    address public immutable EXECUTOR;

    uint8 internal constant OPER_MINT_TP = 3;
    uint8 internal constant OPER_REDEEM_TP = 4;
    uint256 internal constant WAD = 1e18;

    uint8 public constant KIND_PLAIN = 0;
    uint8 public constant KIND_SWAP_FUNDED = 1;
    uint8 public constant KIND_SWAP_PROCEEDS = 2;
    uint8 public constant OP_NONE = 0;
    uint8 public constant OP_REDEEM = 1;
    uint8 public constant OP_MINT = 2;

    /// @notice Length of one {OutflowBudget} window.
    uint256 public constant OUTFLOW_WINDOW = 1 hours;

    /// @dev 1 = idle, 2 = inside {fill} / {sweepToFunder}, 3 = inside one AND a
    ///      delta-verify fill awaits its delivery callback (single-use). No transient
    ///      storage (some target EVMs lack it). See v1's {_state} for why the lock.
    uint256 private _state = 1;

    address public owner;
    address public pendingOwner;
    mapping(address => bool) public operators;
    /// @notice Owner-whitelisted swap venues ({RedeemSwapLeg.venue}).
    mapping(address => bool) public aggregators;
    /// @notice Tokens this contract trades; never an aggregator (see v1).
    mapping(address => bool) public isKnownToken;
    /// @notice Per-call ceiling on what ONE fill may pay of `token`. 0 = nothing (fail closed).
    mapping(address => uint256) public maxOutflowPerFill;
    /// @notice `fillMinRate[spent][received]`: minimum `received / spent`, raw units,
    ///         WAD-scaled (v1's convention). 0 = the pair is refused (fail closed).
    mapping(address => mapping(address => uint256)) public fillMinRate;

    /// @notice A token's cumulative outflow budget per {OUTFLOW_WINDOW}, in one slot.
    ///         `limit` 0 = nothing may leave (fail closed). See v1 {OutflowBudget}.
    struct OutflowBudget {
        uint64 start;
        uint96 used;
        uint96 limit;
    }

    mapping(address => OutflowBudget) public outflowBudget;

    /// @notice The treasury: lends every payout ({FillLeg.draw}, {MocOp.draw}) under the
    ///         allowances it granted, and receives everything back at the end of each
    ///         call. Owner-set; `0` = none (then nothing is drawn or swept, and the
    ///         contract fills from what it holds, as v1).
    address public funder;

    error NotOwner();
    error NotOperator();
    error NotPendingOwner();
    error NativeTransferFailed();
    error Reentered();
    error OnlyExecutor();
    error NotArmed();
    error NoFunder();
    error AggregatorNotAllowed();
    error ForbiddenAggregator(address aggregator);
    error ForbiddenToken(address token);
    error UnsupportedFillShape();
    error UnknownKind(uint8 kind);
    error FillRouteNotAllowed(address spent, address received);
    error FillRateTooLow(uint256 received, uint256 spent, uint256 minRateWad);
    error SpentAboveOperatorBound(uint256 spent, uint256 maxSpent);
    error OutflowCapExceeded(address token, uint256 attempted, uint256 cap);
    error OutflowWindowExceeded(address token, uint256 wouldUse, uint256 limit);
    error OutflowLimitTooLarge(uint256 limit);
    error QueueMovedDuringMeasurement();
    error SwapShortOfFill(uint256 swapped, uint256 paidOut);
    error SwapAboveFillInput(uint256 brought, uint256 spent);
    /// @dev A fill with RIF on a side brought in less than it paid out, valued at MoC's
    ///      price (`getPACtp`; USD₮0 at par with USDRIF). Amounts in USDRIF (18) units.
    error BelowMocValue(uint256 gotValue, uint256 paidValue, uint256 pACtp);
    error PermitOwnerNotMaker(address owner);
    error PermitFailed(address token);

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OperatorSet(address indexed operator, bool allowed);
    event AggregatorSet(address indexed aggregator, bool allowed);
    event MaxOutflowSet(address indexed token, uint256 cap);
    event FillRouteSet(address indexed spent, address indexed received, uint256 minRateWad);
    event OutflowLimitSet(address indexed token, uint256 limit);
    event FunderSet(address indexed funder);
    /// @notice `amount` of `token` (`address(0)` = native) moved between this contract and
    ///         the funder: `toFunder` = swept back, else drawn for a fill or an op.
    event FunderMoved(address indexed token, uint256 amount, bool toFunder);
    /// @notice One order filled: `spent` paid out (measured), `received` brought in.
    event Filled(bytes32 indexed orderKey, address spentToken, uint256 spent, address receivedToken, uint256 received);
    event SwapFilled(address indexed venue, address indexed tokenIn, address indexed tokenOut, uint256 swapped, uint256 paidOut);
    event RedemptionInitiated(uint256 indexed opId, uint256 qTP, uint256 qACmin, uint256 execFee);
    event MintInitiated(uint256 indexed opId, uint256 qTP, uint256 qACmax, uint256 execFee);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (!operators[msg.sender] && msg.sender != owner) revert NotOperator();
        _;
    }

    modifier nonReentrant() {
        if (_state != 1) revert Reentered();
        _state = 2;
        _;
        _state = 1;
    }

    /// @param initialAggregator First whitelisted swap venue (e.g. SwapRouter02).
    /// @param _usdt0 Valued at par with USDRIF; approved to Settlement here.
    constructor(
        address _permit3,
        address _settlement,
        address initialAggregator,
        address _mocCore,
        address _mocQueue,
        address _usdrif,
        address _usdt0
    ) {
        permit3 = IPermit3(_permit3);
        settlement = Settlement(_settlement);
        mocCore = IMocRifCore(_mocCore);
        mocQueue = IMocQueueFees(_mocQueue);
        usdrif = _usdrif;
        rif = IMocRifCore(_mocCore).acToken();
        usdt0 = _usdt0;
        USD_SCALE = 10 ** (18 - IERC20(_usdt0).decimals());
        EXECUTOR = address(Settlement(_settlement).EXECUTOR());
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
        // MoC pulls only from the caller of `redeemTP` / `mintTP`: one standing grant each.
        SafeTransferLib.forceApprove(_usdrif, _mocCore, type(uint256).max);
        SafeTransferLib.forceApprove(rif, _mocCore, type(uint256).max);
        // All three can be paid out; Settlement pulls them through Permit3.
        _approveSettlementPull(_usdt0);
        _approveSettlementPull(_usdrif);
        _approveSettlementPull(rif);
        _setAggregator(initialAggregator, true);
    }

    /// @dev Native refunds from MoC, and the exec fee sent with {fill}.
    receive() external payable {}

    // ──────────────────── The entry ────────────────────

    /// @notice Fill `fills` in order, then run `op`, then sweep to the funder. See the
    ///         contract notice. `msg.value` pays the op's exec fee; whatever native is
    ///         left is swept with the tokens.
    /// @return paid Each fill's `paid` as Settlement returned it.
    /// @return opId The MoC op id (0 without an op).
    function fill(FillLeg[] calldata fills, MakerPermit[] calldata permits, MocOp calldata op)
        external
        payable
        onlyOperator
        nonReentrant
        returns (uint256[][] memory paid, uint256 opId)
    {
        if (permits.length != 0) _permits(permits, fills);
        paid = new uint256[][](fills.length);
        for (uint256 i; i < fills.length; ++i) {
            paid[i] = _fillOne(fills[i]);
        }
        if (op.kind != OP_NONE) opId = _runOp(op);
        if (funder != address(0)) _sweepAll(fills);
    }

    /// @notice Send `tokens` (`address(0)` = native) this contract holds to the funder:
    ///         the proceeds of a MoC op that executed after its call, or a refund.
    function sweepToFunder(address[] calldata tokens) external onlyOperator nonReentrant {
        if (funder == address(0)) revert NoFunder();
        for (uint256 i; i < tokens.length; ++i) {
            _sweep(tokens[i]);
        }
    }

    // ──────────────────── One fill ────────────────────

    function _fillOne(FillLeg calldata f) private returns (uint256[] memory paid) {
        (address out, address received) = _fillPair(f.order);
        uint8 kind = f.kind;
        if (kind == KIND_PLAIN) {
            if (f.draw != 0) _draw(out, f.draw);
            paid = _plain(f, out, received);
        } else if (kind == KIND_SWAP_FUNDED) {
            if (f.draw != 0) _draw(f.swap.tokenIn, f.draw);
            paid = _swapFunded(f, out, received);
        } else if (kind == KIND_SWAP_PROCEEDS) {
            if (f.draw != 0) _draw(out, f.draw);
            paid = _swapProceeds(f, out, received);
        } else {
            revert UnknownKind(kind);
        }
    }

    /// @dev Kind 0: `out` paid from what this contract holds, `received` measured.
    ///      THE MEASUREMENT MUST BE EXCLUSIVE (v1 {_fillCapped}): items are refused in
    ///      {_fillPair}, the MoC queue by the bracket in {_settle}.
    function _plain(FillLeg calldata f, address out, address received) private returns (uint256[] memory paid) {
        uint256 outBefore = IERC20(out).balanceOf(address(this));
        uint256 inBefore = IERC20(received).balanceOf(address(this));
        paid = _settle(f.order, f.sig, f.fillAmountIn, out);
        uint256 outNow = IERC20(out).balanceOf(address(this));
        uint256 spent = outBefore > outNow ? outBefore - outNow : 0;
        // Checked: a net DECREASE of the received token is not a fill of this pair.
        uint256 got = IERC20(received).balanceOf(address(this)) - inBefore;
        if (spent > f.maxSpent) revert SpentAboveOperatorBound(spent, f.maxSpent);
        _charge(out, spent, received, got);
        emit Filled(_key(f), out, spent, received, got);
    }

    /// @dev Kind 1: `swap` buys `out` with `swap.tokenIn` (inventory), the fill pays `out`
    ///      from it. Measured as `swap.tokenIn` spent against `received` (v1
    ///      {_swapFillCapped}); the payout may not exceed what the swap bought.
    function _swapFunded(FillLeg calldata f, address out, address received) private returns (uint256[] memory paid) {
        address tokenIn = f.swap.tokenIn;
        // `tokenIn == out` would let the fill's own pull blur the swap's spend.
        if (tokenIn == out || tokenIn == received) revert UnsupportedFillShape();
        if (!aggregators[f.swap.venue]) revert AggregatorNotAllowed();
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 recvBefore = IERC20(received).balanceOf(address(this));
        {
            uint256 outBefore = IERC20(out).balanceOf(address(this));
            _callVenue(f.swap.venue, tokenIn, f.swap.amountIn, f.swap.data);
            uint256 outMid = IERC20(out).balanceOf(address(this));
            paid = _settle(f.order, f.sig, f.fillAmountIn, out);
            // Checked: a swap that LOST output tokens is not a purchase of them.
            uint256 swapped = outMid - outBefore;
            uint256 paidOut = outMid - IERC20(out).balanceOf(address(this));
            if (paidOut > swapped) revert SwapShortOfFill(swapped, paidOut);
            if (paidOut > f.maxSpent) revert SpentAboveOperatorBound(paidOut, f.maxSpent);
            emit SwapFilled(f.swap.venue, tokenIn, out, swapped, paidOut);
        }
        uint256 spent = inBefore - IERC20(tokenIn).balanceOf(address(this));
        uint256 got = IERC20(received).balanceOf(address(this)) - recvBefore;
        _charge(tokenIn, spent, received, got);
        emit Filled(_key(f), tokenIn, spent, received, got);
    }

    /// @dev Kind 2: a MoC-token payout (`out` ∈ {RIF, USDRIF}), and the maker's token
    ///      swapped into the OTHER MoC token (`target`) after the fill. Measured as `out`
    ///      spent against `target` gained (v1 {_floatFillCapped}). The swap may spend only
    ///      what the fill brought in.
    function _swapProceeds(FillLeg calldata f, address out, address received) private returns (uint256[] memory paid) {
        address target;
        if (out == rif) target = usdrif;
        else if (out == usdrif) target = rif;
        else revert UnsupportedFillShape();
        address venue = f.swap.venue;
        if (venue == address(0)) {
            if (received != target) revert UnsupportedFillShape();
        } else {
            if (f.swap.tokenIn != received || received == target) revert UnsupportedFillShape();
            if (!aggregators[venue]) revert AggregatorNotAllowed();
        }
        uint256 outBefore = IERC20(out).balanceOf(address(this));
        uint256 targetBefore = IERC20(target).balanceOf(address(this));
        if (venue == address(0)) {
            paid = _settle(f.order, f.sig, f.fillAmountIn, out);
        } else {
            uint256 before = IERC20(received).balanceOf(address(this));
            paid = _settle(f.order, f.sig, f.fillAmountIn, out);
            uint256 brought = IERC20(received).balanceOf(address(this)) - before;
            _callVenue(venue, received, brought, f.swap.data);
            uint256 left = IERC20(received).balanceOf(address(this));
            if (left < before) revert SwapAboveFillInput(brought, before + brought - left);
        }
        // Checked: neither leg may net-increase `out` nor decrease `target`.
        uint256 spent = outBefore - IERC20(out).balanceOf(address(this));
        uint256 got = IERC20(target).balanceOf(address(this)) - targetBefore;
        if (spent > f.maxSpent) revert SpentAboveOperatorBound(spent, f.maxSpent);
        _charge(out, spent, target, got);
        emit Filled(_key(f), out, spent, target, got);
    }

    /// @dev The owner's per-call cap, rate and window on a measured `spent` of
    ///      `spentToken` against `got` of `gotToken`, and MoC's price whenever RIF is on
    ///      a side: a volatile asset no static rate can track (v1 {_checkRifIn} and the
    ///      float fills' F-2 bound, now one rule for every direction).
    function _charge(address spentToken, uint256 spent, address gotToken, uint256 got) private {
        uint256 rate = fillMinRate[spentToken][gotToken];
        if (rate == 0) revert FillRouteNotAllowed(spentToken, gotToken);
        uint256 cap = maxOutflowPerFill[spentToken];
        if (spent > cap) revert OutflowCapExceeded(spentToken, spent, cap);
        if (got * WAD < spent * rate) revert FillRateTooLow(got, spent, rate);
        if (spentToken == rif || gotToken == rif) {
            uint256 pACtp = mocCore.getPACtp(usdrif);
            uint256 gotValue = _mocValue(gotToken, got, pACtp);
            uint256 paidValue = _mocValue(spentToken, spent, pACtp);
            if (gotValue < paidValue) revert BelowMocValue(gotValue, paidValue, pACtp);
        }
        _spendWindow(spentToken, spent);
    }

    /// @dev `amount` of `token` in USDRIF (18) units at MoC's price: USDRIF 1:1, USD₮0 at
    ///      par, RIF at `pACtp`. Any other token cannot be valued: the pair is refused.
    function _mocValue(address token, uint256 amount, uint256 pACtp) private view returns (uint256) {
        if (token == usdrif) return amount;
        if (token == usdt0) return amount * USD_SCALE;
        if (token == rif) return (amount * pACtp) / WAD;
        revert UnsupportedFillShape();
    }

    function _key(FillLeg calldata f) private pure returns (bytes32) {
        return keccak256(abi.encode(f.order.maker, f.order.nonce));
    }

    // ──────────────────── Settlement ────────────────────

    /// @dev The settlement call, bracketed by the MoC queue head (v1 {_settle}).
    function _settle(Order calldata order, bytes calldata sig, uint256 fillAmountIn, address spent)
        private
        returns (uint256[] memory paid)
    {
        uint256 queueHead = mocQueue.firstOperId();
        if (DutchAuction.deltaVerifyOutputs(order)) {
            _state = 3;
            paid = settlement.fillWithCallback(
                order, sig, fillAmountIn, address(this), abi.encode(spent, _legRecipients(order)), CallbackMode.PreDeliveryTyped
            );
            _state = 2;
        } else {
            paid = settlement.fill(order, sig, fillAmountIn);
        }
        if (mocQueue.firstOperId() != queueHead) revert QueueMovedDuringMeasurement();
    }

    /// @notice Delivery callback for a delta-verify fill (v1 {onSettlementFill}).
    function onSettlementFill(
        bytes32,
        uint256,
        uint256,
        uint256,
        uint256[] calldata,
        uint256[] calldata pricedOut,
        bytes calldata userData
    ) external {
        if (msg.sender != EXECUTOR) revert OnlyExecutor();
        if (_state != 3) revert NotArmed();
        _state = 2;
        (address token, address[] memory recipients) = abi.decode(userData, (address, address[]));
        for (uint256 j; j < pricedOut.length; ++j) {
            if (pricedOut[j] != 0) SafeTransferLib.safeTransfer(token, recipients[j], pricedOut[j]);
        }
    }

    function _legRecipients(Order calldata order) private pure returns (address[] memory r) {
        bytes memory legsOut = order.legsOut;
        uint256 n = PackedArraysMem.validateLegsOut(legsOut);
        r = new address[](n);
        for (uint256 j; j < n; ++j) {
            address to = PackedArraysMem.legOutRecipient(legsOut, j);
            r[j] = to == address(0) ? order.maker : to;
        }
    }

    /// @dev One output token, one other input token, NO items (v1 {_fillPair}).
    function _fillPair(Order calldata order) private pure returns (address spent, address received) {
        if (PackedArrays.countUnchecked(order.items) != 0) revert UnsupportedFillShape();
        bytes memory legsOut = order.legsOut;
        bytes memory legsIn = order.legsIn;
        uint256 nOut = PackedArraysMem.validateLegsOut(legsOut);
        uint256 nIn = PackedArraysMem.validateLegsIn(legsIn);
        if (nOut == 0 || nIn == 0) revert UnsupportedFillShape();
        spent = PackedArraysMem.legOutToken(legsOut, 0);
        for (uint256 j = 1; j < nOut; ++j) {
            if (PackedArraysMem.legOutToken(legsOut, j) != spent) revert UnsupportedFillShape();
        }
        received = PackedArraysMem.legInToken(legsIn, 0);
        for (uint256 i = 1; i < nIn; ++i) {
            if (PackedArraysMem.legInToken(legsIn, i) != received) revert UnsupportedFillShape();
        }
        if (spent == received) revert UnsupportedFillShape();
    }

    /// @dev The makers' permits (AggregatorFillSolver {_permits}): each `owner` must be
    ///      the maker of one of this call's orders. A permit already spent (front-run) is
    ///      fine as long as the allowance it granted is there.
    function _permits(MakerPermit[] calldata ps, FillLeg[] calldata fills) private {
        address spender = address(settlement);
        for (uint256 i; i < ps.length; ++i) {
            MakerPermit calldata p = ps[i];
            address maker = p.owner;
            bool isMaker;
            for (uint256 k; k < fills.length; ++k) {
                if (fills[k].order.maker == maker) {
                    isMaker = true;
                    break;
                }
            }
            if (!isMaker) revert PermitOwnerNotMaker(maker);
            (bool ok,) = p.token.call(abi.encodeWithSelector(0xd505accf, maker, spender, p.value, p.deadline, p.v, p.r, p.s));
            if (!ok && _allowance(p.token, maker, spender) < p.value) revert PermitFailed(p.token);
        }
    }

    function _allowance(address token, address holder, address spender) private view returns (uint256 a) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0xdd62ed3e, holder, spender));
        if (ok && ret.length >= 32) a = abi.decode(ret, (uint256));
    }

    // ──────────────────── MoC, the funder ────────────────────

    /// @dev The call's MoC op. Its exec fee comes from this contract's native balance,
    ///      i.e. `msg.value` (MoC consumes the whole fee; no refund).
    function _runOp(MocOp calldata op) private returns (uint256 opId) {
        if (op.kind == OP_REDEEM) {
            if (op.draw != 0) _draw(usdrif, op.draw);
            uint256 qTP = op.qTP == type(uint256).max ? IERC20(usdrif).balanceOf(address(this)) : op.qTP;
            uint256 fee = mocQueue.getExecFee(OPER_REDEEM_TP);
            // recipient == address(this): MoC requires recipient == msg.sender.
            opId = mocCore.redeemTP{value: fee}(usdrif, qTP, op.limit, address(this), address(0));
            emit RedemptionInitiated(opId, qTP, op.limit, fee);
        } else if (op.kind == OP_MINT) {
            if (op.draw != 0) _draw(rif, op.draw);
            uint256 qACmax = op.limit == type(uint256).max ? IERC20(rif).balanceOf(address(this)) : op.limit;
            uint256 fee = mocQueue.getExecFee(OPER_MINT_TP);
            opId = mocCore.mintTP{value: fee}(usdrif, op.qTP, qACmax, address(this), address(0));
            emit MintInitiated(opId, op.qTP, qACmax, fee);
        } else {
            revert UnknownKind(op.kind);
        }
    }

    function _draw(address token, uint256 amount) private {
        address from = funder;
        if (from == address(0)) revert NoFunder();
        SafeTransferLib.safeTransferFrom(token, from, address(this), amount);
        emit FunderMoved(token, amount, false);
    }

    /// @dev Everything a call may have left here: the MoC tokens, USD₮0, every token
    ///      its fills touched, and the native coin.
    function _sweepAll(FillLeg[] calldata fills) private {
        _sweep(usdt0);
        _sweep(usdrif);
        _sweep(rif);
        for (uint256 i; i < fills.length; ++i) {
            (address out, address received) = _fillPair(fills[i].order);
            _sweep(out);
            _sweep(received);
            if (fills[i].swap.tokenIn != address(0)) _sweep(fills[i].swap.tokenIn);
        }
        _sweep(address(0));
    }

    function _sweep(address token) private {
        address to = funder;
        if (token == address(0)) {
            uint256 bal = address(this).balance;
            if (bal == 0) return;
            (bool ok,) = to.call{value: bal}("");
            if (!ok) revert NativeTransferFailed();
            emit FunderMoved(address(0), bal, true);
            return;
        }
        uint256 amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) return;
        SafeTransferLib.safeTransfer(token, to, amount);
        emit FunderMoved(token, amount, true);
    }

    /// @dev A venue call: just-in-time allowance, the call, allowance cleared, bracketed
    ///      by the MoC queue head (v1 {_callVenue}, audit 2026-09-30 RIF-1).
    function _callVenue(address venue, address tokenIn, uint256 amountIn, bytes calldata data) private {
        uint256 queueHead = mocQueue.firstOperId();
        SafeTransferLib.forceApprove(tokenIn, venue, amountIn);
        (bool ok, bytes memory ret) = venue.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        SafeTransferLib.forceApprove(tokenIn, venue, 0);
        if (mocQueue.firstOperId() != queueHead) revert QueueMovedDuringMeasurement();
    }

    function _spendWindow(address token, uint256 amount) private {
        if (amount == 0) return;
        uint64 start = uint64(block.timestamp - (block.timestamp % OUTFLOW_WINDOW));
        OutflowBudget memory b = outflowBudget[token];
        uint256 wouldUse = (b.start == start ? uint256(b.used) : 0) + amount;
        if (wouldUse > b.limit) revert OutflowWindowExceeded(token, wouldUse, b.limit);
        outflowBudget[token] = OutflowBudget(start, uint96(wouldUse), b.limit);
    }

    // ──────────────────── Custody / admin (owner) ────────────────────

    /// @notice Grant Settlement pull-rights (via Permit3) on `token` (a payout token).
    function setupTokenApproval(address token) external onlyOwner {
        _approveSettlementPull(token);
    }

    function setAggregator(address aggregator, bool allowed) external onlyOwner {
        _setAggregator(aggregator, allowed);
    }

    function setMaxOutflowPerFill(address token, uint256 cap) external onlyOwner {
        maxOutflowPerFill[token] = cap;
        emit MaxOutflowSet(token, cap);
    }

    function setFillRoute(address spent, address received, uint256 minRateWad) external onlyOwner {
        if (spent == received) revert ForbiddenToken(spent);
        _registerToken(spent);
        _registerToken(received);
        fillMinRate[spent][received] = minRateWad;
        emit FillRouteSet(spent, received, minRateWad);
    }

    function setOutflowLimit(address token, uint256 limit) external onlyOwner {
        if (limit > type(uint96).max) revert OutflowLimitTooLarge(limit);
        outflowBudget[token].limit = uint96(limit);
        emit OutflowLimitSet(token, limit);
    }

    function outflowLimit(address token) external view returns (uint256) {
        return outflowBudget[token].limit;
    }

    function setFunder(address funder_) external onlyOwner {
        funder = funder_;
        emit FunderSet(funder_);
    }

    function setOperator(address operator, bool allowed) external onlyOwner {
        operators[operator] = allowed;
        emit OperatorSet(operator, allowed);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /// @notice Withdraw anything. `token == address(0)` withdraws the native coin.
    function withdraw(address token, uint256 amount, address to) external onlyOwner {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            SafeTransferLib.safeTransfer(token, to, amount);
        }
    }

    /// @notice Escape hatch (owner-only), as v1.
    function execute(address target, bytes calldata data) external payable onlyOwner returns (bytes memory result) {
        bool ok;
        (ok, result) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
    }

    function _setAggregator(address aggregator, bool allowed) internal {
        if (
            allowed
                && (aggregator == address(0)
                    || aggregator == address(this)
                    || aggregator == address(permit3)
                    || aggregator == address(settlement)
                    || aggregator == address(mocCore)
                    || aggregator == address(mocQueue)
                    || isKnownToken[aggregator])
        ) revert ForbiddenAggregator(aggregator);
        aggregators[aggregator] = allowed;
        emit AggregatorSet(aggregator, allowed);
    }

    function _registerToken(address token) internal {
        if (token == address(0) || aggregators[token]) revert ForbiddenToken(token);
        isKnownToken[token] = true;
    }

    function _approveSettlementPull(address token) internal {
        _registerToken(token);
        SafeTransferLib.forceApprove(token, address(permit3), type(uint256).max);
        permit3.approveToken(address(settlement), token, type(uint160).max, 0);
    }
}
