import type { CancelOrders, Erc2612Permit, Order, PermitBatch, SoftCancel } from "@1delta-x/sdk";
import type { Address, Hex } from "viem";

/**
 * A signed order in flight — the self-authenticating transport unit. `(order,
 * sig)` verifies against the Settlement EIP-712 domain with zero trust in
 * whoever relayed it (see `docs/waku-orderbook.md`).
 */
export interface OrderAnnounce {
  order: Order;
  /** Maker's EIP-712 order signature. Empty (`0x`) when `sigless`. */
  sig: Hex;
  /** Optional single-signature `fillWithPermit` allowances. */
  permitBatch?: PermitBatch;
  /** On-chain `approveOrder` path — the maker cannot ECDSA-sign (rare). */
  sigless?: boolean;
  /**
   * Optional maker-signed ERC-2612 permit (`spender` = the Settlement) that funds the
   * order without an approval transaction: a filler submits `token.permit(...)` just
   * before it fills, and Settlement's direct-approval fallback pulls against the
   * allowance it creates. NOT covered by `sig` — the book recovers it against the
   * token's own `DOMAIN_SEPARATOR()` (see `Verifier.checkErc2612`).
   */
  erc2612Permit?: Erc2612Permit;
}

/**
 * Maker-signed soft cancel — the free retraction, and the counterpart to the
 * settlement's four on-chain cancels.
 *
 * `sig` is an EIP-712 signature over the SDK's `SoftCancel` struct in the
 * SETTLEMENT domain (`chainId` + `verifyingContract`), so a cancel is bound to
 * one deployment and cannot be replayed onto another chain — the same property
 * the order signature has, obtained the same way. It also means the same signer
 * set verifies: an EOA maker, an EIP-1271 contract maker, or a maker-nominated
 * delegate (`setOrderSigner`).
 *
 * ⚠ ADVISORY. A soft cancel evicts an order from the books that honour it; it
 * does NOT bind a filler that already holds the signed order. Anything that must
 * not fill needs `cancelOrder` / `cancelOrders` / `invalidateNonceWord` /
 * `rollbackNonces` on-chain. Spec: `docs/soft-cancel.md`.
 */
export interface SignedSoftCancel {
  cancel: SoftCancel;
  /** EIP-712 signature by the maker, a delegate, or the maker contract (1271). */
  sig: Hex;
}

/**
 * Maker-signed ON-CHAIN cancel — `Settlement.cancelOrdersWithSig`, relayable by
 * anyone. The binding counterpart of {@link SignedSoftCancel} for a maker with no
 * gas, and it does both jobs with one signature: a book that receives it evicts
 * that maker's orders on the named nonces at once (as a soft cancel would), and
 * any relayer can submit it so the cancel binds every filler.
 *
 * `sig` is EIP-712 over the SDK's `CancelOrders` struct in the SETTLEMENT domain.
 * MAKER ONLY: the settler refuses a delegate's signature here, so books do too.
 *
 * ⚠ BINDING ONLY ONCE MINED. Until it lands, anyone holding a targeted order can
 * still fill it at the maker's signed terms. A relayer that fills is bound by its
 * own intake rule, not by this message.
 */
export interface SignedCancelOrders {
  cancel: CancelOrders;
  /** EIP-712 signature by the maker (EOA key, or the maker contract's 1271). */
  sig: Hex;
}

/**
 * Cancel-and-replace as ONE message: retract `replaces` and admit `announce`
 * together, so a book emits a single replace instead of a remove racing an add.
 *
 * Both halves are independently self-authenticating — the announce carries the
 * maker's order signature, the cancel carries the maker's cancel signature — so
 * a relay can neither forge a replacement nor strip the retraction and leave two
 * live orders. A node that fails to verify either half applies NEITHER.
 *
 * The replacement carries a FRESH nonce (see the SDK's `amendOrder`), so the two
 * orders stay independent on-chain: cancelling the replacement does not
 * retroactively invalidate fills the predecessor already earned. The one
 * exception is a FILL-ONCE predecessor (timing bit 100, a shared-nonce bracket
 * leg): its replacement KEEPS `prev.nonce` to stay in the bracket, matching the
 * SDK `patchOrder` rule. The book refuses any other nonce reuse (PRICE-5).
 */
export interface OrderReplace {
  /** Retraction of the previous order; its `orderHashes` must contain `replaces`. */
  cancel: SignedSoftCancel;
  /** The replacement order. */
  announce: OrderAnnounce;
  /** Hash of the order being replaced — the previous id in this lineage. */
  replaces: Hex;
}

/** Advisory "I'm taking this" hint. `filled[orderHash]` on-chain is authoritative. */
export interface FillNotice {
  orderHash: Hex;
  filler: Address;
}
