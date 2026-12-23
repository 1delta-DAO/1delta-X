// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {OrderState} from "@core/settlement/OrderState.sol";
import {Signatures} from "@core/settlement/Signatures.sol";
import {NonceManager} from "@core/settlement/NonceManager.sol";
import {Settlement, Order} from "@core/settlement/Settlement.sol";
import {SignatureVerification} from "@core/permit3/SignatureVerification.sol";
import {MockSettlementBase} from "../shared/MockSettlementBase.t.sol";
import {NaiveWallet} from "./SignatureEdgeCases.t.sol";

/// @dev The gasless on-chain cancel (tasks/33): `cancelOrdersWithSig` is
///      {NonceManager.cancelOrders} authorized by the maker's EIP-712 signature
///      instead of `msg.sender`, relayable by anyone. Covers the acceptance list —
///      EOA and EIP-1271 makers, the wrong-signer and cross-maker refusals, the
///      deadline, replay, partial fills, fill-once orders, the reserved nonce half,
///      the event shape — plus the one thing that makes a per-nonce cancel worth
///      having over an allowance revoke: the neighbouring order in the same token
///      keeps filling.
contract CancelOrdersWithSigTest is MockSettlementBase {
    uint256 constant AMOUNT_IN = 100e18;
    uint256 constant AMOUNT_OUT = 300e18;
    uint256 constant FILL_ONCE_BIT = 1 << 100;
    uint256 constant SIGNER_NONCE_NS = 1 << 255;

    uint256 constant ATTACKER_PK = 0xBAD;
    address attacker = vm.addr(ATTACKER_PK);
    address relayer = makeAddr("relayer");

    bytes32 constant CANCEL_TH = keccak256("CancelOrders(address maker,uint256[] nonces,uint256 deadline)");

    event OrdersCancelled(address indexed maker, uint256[] nonces);

    function setUp() public override {
        super.setUp();
        tA.mint(maker, 10_000e18);
        tB.mint(solver, 10_000e18);
        _makerApprove(address(settlement), address(tA), type(uint160).max);
        _solverApprove(address(settlement), address(tB), type(uint160).max);
    }

    function _order(uint256 nonce) internal view returns (Order memory) {
        return _plainOrder(nonce, address(tA), address(tB), AMOUNT_IN, AMOUNT_OUT);
    }

    /// @dev The EIP-712 digest of `CancelOrders{maker, nonces, deadline}` — an array
    ///      member hashes as `keccak256` of its packed 32-byte elements.
    function _digest(address maker_, uint256[] memory nonces, uint256 deadline) internal view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(CANCEL_TH, maker_, keccak256(abi.encodePacked(nonces)), deadline));
        return keccak256(abi.encodePacked("\x19\x01", settlement.DOMAIN_SEPARATOR(), structHash));
    }

    function _signCancel(uint256 pk, address maker_, uint256[] memory nonces, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, _digest(maker_, nonces, deadline));
        return abi.encodePacked(r, s, v);
    }

    function _relay(address maker_, uint256[] memory nonces, uint256 deadline, bytes memory sig) internal {
        vm.prank(relayer);
        settlement.cancelOrdersWithSig(maker_, nonces, deadline, sig);
    }

    function _u2(uint256 a, uint256 b) internal pure returns (uint256[] memory arr) {
        arr = new uint256[](2);
        arr[0] = a;
        arr[1] = b;
    }

    // ──────────────────── The point of it ────────────────────

    /// The acceptance scenario: two open orders paying in the SAME token, a maker
    /// who sends no transaction. One is cancelled by a relayed signature and
    /// reverts {NonceCancelled}; the other still fills. An allowance revoke could
    /// not have told them apart.
    function test_cancelsOneOrder_theNeighbourStillFills() public {
        Order memory dead = _order(7);
        Order memory live = _order(8);
        bytes memory sigDead = _sign(dead);
        bytes memory sigLive = _sign(live);

        uint256 dl = block.timestamp + 1 hours;
        _relay(maker, _u1(7), dl, _signCancel(makerPk, maker, _u1(7), dl));

        assertTrue(settlement.isNonceCancelled(maker, 7), "nonce 7 cancelled");
        assertFalse(settlement.isNonceCancelled(maker, 8), "nonce 8 untouched");

        vm.prank(solver);
        vm.expectRevert(OrderState.NonceCancelled.selector);
        settlement.fill(dead, sigDead, AMOUNT_IN);

        vm.prank(solver);
        settlement.fill(live, sigLive, AMOUNT_IN);
        assertEq(tA.balanceOf(solver), AMOUNT_IN, "the neighbour filled");
    }

    /// Same event, same shape, as the direct call — the one indexers, the lens and
    /// the book's chain watcher already handle. `maker` is the SIGNER, not the relayer.
    function test_emitsOrdersCancelled_forTheMaker() public {
        uint256[] memory nonces = _u2(7, 300);
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _signCancel(makerPk, maker, nonces, dl);
        vm.expectEmit(true, false, false, true, address(settlement));
        emit OrdersCancelled(maker, nonces);
        _relay(maker, nonces, dl, sig);
        assertTrue(settlement.isNonceCancelled(maker, 300), "second word reached too");
    }

    /// A partially filled order: the remainder becomes unfillable.
    function test_partiallyFilledOrder_remainderUnfillable() public {
        Order memory o = _order(7);
        bytes memory sig = _sign(o);
        vm.prank(solver);
        settlement.fill(o, sig, AMOUNT_IN / 2);

        uint256 dl = block.timestamp + 1 hours;
        _relay(maker, _u1(7), dl, _signCancel(makerPk, maker, _u1(7), dl));

        vm.prank(solver);
        vm.expectRevert(OrderState.NonceCancelled.selector);
        settlement.fill(o, sig, AMOUNT_IN / 2);
    }

    /// A fill-once order consumes its NONCE rather than `filled[hash]`, which is
    /// exactly the coordinate this cancel writes — so it is covered with no
    /// special case.
    function test_fillOnceOrder_cancelled() public {
        Order memory o = _order(7);
        o.timing |= FILL_ONCE_BIT;
        bytes memory sig = _sign(o);

        uint256 dl = block.timestamp + 1 hours;
        _relay(maker, _u1(7), dl, _signCancel(makerPk, maker, _u1(7), dl));

        vm.prank(solver);
        vm.expectRevert(OrderState.NonceCancelled.selector);
        settlement.fill(o, sig, AMOUNT_IN);
    }

    // ──────────────────── Who may sign ────────────────────

    function test_wrongSigner_reverts() public {
        uint256 dl = block.timestamp + 1 hours;
        bytes memory forged = _signCancel(ATTACKER_PK, maker, _u1(7), dl);
        vm.expectRevert(SignatureVerification.InvalidSigner.selector);
        _relay(maker, _u1(7), dl, forged);
        assertFalse(settlement.isNonceCancelled(maker, 7), "nothing cancelled");
    }

    /// GRIEF-PROOF BY CONSTRUCTION. An attacker's perfectly valid signature names
    /// the attacker as `maker`, so it writes the ATTACKER's bitmap; the victim's
    /// order at the same nonce is untouched and still fills.
    function test_attackerSignature_cannotTouchAnotherMakersNonces() public {
        Order memory o = _order(7);
        bytes memory sig = _sign(o);

        uint256 dl = block.timestamp + 1 hours;
        _relay(attacker, _u1(7), dl, _signCancel(ATTACKER_PK, attacker, _u1(7), dl));

        assertTrue(settlement.isNonceCancelled(attacker, 7), "the attacker cancelled its own");
        assertFalse(settlement.isNonceCancelled(maker, 7), "the maker's bitmap is untouched");
        vm.prank(solver);
        settlement.fill(o, sig, AMOUNT_IN);
        assertEq(tA.balanceOf(solver), AMOUNT_IN, "the maker's order filled");
    }

    /// The signature commits to the nonce SET and the deadline: a relayer cannot
    /// widen, narrow, reorder or extend what the maker signed.
    function test_tamperedPayload_reverts() public {
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _signCancel(makerPk, maker, _u2(7, 8), dl);

        vm.expectRevert(SignatureVerification.InvalidSigner.selector);
        _relay(maker, _u2(7, 9), dl, sig); // a different nonce
        vm.expectRevert(SignatureVerification.InvalidSigner.selector);
        _relay(maker, _u2(8, 7), dl, sig); // reordered
        vm.expectRevert(SignatureVerification.InvalidSigner.selector);
        _relay(maker, _u1(7), dl, sig); // narrowed
        vm.expectRevert(SignatureVerification.InvalidSigner.selector);
        _relay(maker, _u2(7, 8), dl + 1, sig); // extended

        _relay(maker, _u2(7, 8), dl, sig); // exactly as signed
        assertTrue(settlement.isNonceCancelled(maker, 7) && settlement.isNonceCancelled(maker, 8), "both");
    }

    /// MAKER ONLY: a nominated order-signing delegate can author the maker's
    /// orders, but it cannot sign an on-chain cancel for them (v1; the gate is the
    /// shared verifier, not the delegated branch).
    function test_delegate_cannotSignACancel() public {
        vm.prank(maker);
        settlement.setOrderSigner(attacker, type(uint256).max);

        uint256 dl = block.timestamp + 1 hours;
        bytes memory byDelegate = _signCancel(ATTACKER_PK, maker, _u1(7), dl);
        vm.expectRevert(SignatureVerification.InvalidSigner.selector);
        _relay(maker, _u1(7), dl, byDelegate);
    }

    /// A contract maker (EIP-1271): the wallet's `isValidSignature` is the
    /// authorization, and the bitmap written is the WALLET's.
    function test_contractMaker_eip1271() public {
        uint256 ownerPk = 0xC0FFEE;
        NaiveWallet wallet = new NaiveWallet(vm.addr(ownerPk));

        uint256 dl = block.timestamp + 1 hours;
        _relay(address(wallet), _u1(7), dl, _signCancel(ownerPk, address(wallet), _u1(7), dl));
        assertTrue(settlement.isNonceCancelled(address(wallet), 7), "wallet's nonce cancelled");

        // …and a key that is not the wallet's owner is refused by the wallet.
        bytes memory forged = _signCancel(ATTACKER_PK, address(wallet), _u1(8), dl);
        vm.expectRevert(SignatureVerification.InvalidContractSignature.selector);
        _relay(address(wallet), _u1(8), dl, forged);
    }

    // ──────────────────── Deadline and replay ────────────────────

    function test_expiredDeadline_reverts() public {
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _signCancel(makerPk, maker, _u1(7), dl);

        vm.warp(dl); // AT the deadline is still inside it
        uint256 snap = vm.snapshotState();
        _relay(maker, _u1(7), dl, sig);
        vm.revertToState(snap);

        vm.warp(dl + 1);
        vm.expectRevert(Signatures.PermitExpired.selector);
        _relay(maker, _u1(7), dl, sig);
        assertFalse(settlement.isNonceCancelled(maker, 7), "nothing cancelled");
    }

    /// WHY THE DEADLINE MATTERS (the nonce-reuse rule in the NatSpec). An order
    /// expires unfilled, its nonce is re-used by a NEW order, and the old cancel
    /// was never relayed. Signed with a deadline no later than the old order's
    /// expiry — what the SDK builder enforces — it can no longer land, so the new
    /// order is safe from whoever still holds it.
    function test_staleCancel_cannotKillAReusedNonce() public {
        Order memory old = _order(7);
        uint256 oldExpiry = _expiry(old);
        bytes memory staleCancel = _signCancel(makerPk, maker, _u1(7), oldExpiry);

        vm.warp(oldExpiry + 1); // the old order is dead; nonce 7's bit is still clear

        Order memory fresh = _order(7); // the allocator hands 7 out again
        _setExpiry(fresh, block.timestamp + 1 hours);
        bytes memory sig = _sign(fresh);

        vm.expectRevert(Signatures.PermitExpired.selector);
        _relay(maker, _u1(7), oldExpiry, staleCancel);

        vm.prank(solver);
        settlement.fill(fresh, sig, AMOUNT_IN);
        assertEq(tA.balanceOf(solver), AMOUNT_IN, "the new order filled");
    }

    /// Idempotent: no nonce of its own is needed because a replay changes nothing.
    function test_replay_isANoOp() public {
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _signCancel(makerPk, maker, _u2(7, 8), dl);
        _relay(maker, _u2(7, 8), dl, sig);
        uint256 word = settlement.nonceBitmap(maker, 0);

        _relay(maker, _u2(7, 8), dl, sig); // no revert
        assertEq(settlement.nonceBitmap(maker, 0), word, "bitmap unchanged by the replay");
        assertEq(word, (1 << 7) | (1 << 8), "exactly the signed bits");
    }

    /// A signature for one Settlement is not valid on another (domain-bound).
    function test_otherDeployment_rejectsTheSignature() public {
        Settlement other = new Settlement(address(permit3));
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _signCancel(makerPk, maker, _u1(7), dl);
        vm.expectRevert(SignatureVerification.InvalidSigner.selector);
        other.cancelOrdersWithSig(maker, _u1(7), dl, sig);
    }

    // ──────────────────── Edges ────────────────────

    /// The reserved half (bit 255) is allowed: pre-killing a nomination coordinate
    /// is the maker's own intent, exactly as with the direct `cancelOrders`.
    function test_reservedHalfNonce_allowed() public {
        uint256 coord = SIGNER_NONCE_NS | (uint256(uint160(attacker)) << 8) | 3;
        uint256 dl = block.timestamp + 1 hours;
        _relay(maker, _u1(coord), dl, _signCancel(makerPk, maker, _u1(coord), dl));
        assertTrue(settlement.isNonceCancelled(maker, coord), "nomination coordinate burned");
    }

    function test_emptyNonceSet_isHarmless() public {
        uint256[] memory none = new uint256[](0);
        uint256 dl = block.timestamp + 1 hours;
        _relay(maker, none, dl, _signCancel(makerPk, maker, none, dl));
        assertEq(settlement.nonceBitmap(maker, 0), 0, "nothing written");
    }

    /// The cancelled set equals the signed set — every signed nonce is cancelled
    /// and no bit outside the set moves, in any word the set touches.
    function testFuzz_cancelledSetEqualsSignedSet(uint256[] memory nonces, uint256 probe) public {
        vm.assume(nonces.length <= 24);
        uint256 dl = block.timestamp + 1 hours;
        _relay(maker, nonces, dl, _signCancel(makerPk, maker, nonces, dl));

        bool probeSigned;
        for (uint256 i; i < nonces.length; ++i) {
            assertTrue(settlement.isNonceCancelled(maker, nonces[i]), "signed nonce cancelled");
            if (nonces[i] == probe) probeSigned = true;
            // The whole word holds exactly the signed bits that fall in it.
            uint256 want;
            for (uint256 j; j < nonces.length; ++j) {
                if (nonces[j] >> 8 == nonces[i] >> 8) want |= 1 << (nonces[j] & 0xff);
            }
            assertEq(settlement.nonceBitmap(maker, nonces[i] >> 8), want, "no stray bit in a touched word");
        }
        assertEq(settlement.isNonceCancelled(maker, probe), probeSigned, "an unsigned nonce is untouched");
    }
}
