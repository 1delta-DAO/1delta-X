import { cancelOrdersTypedData, softCancelTypedData, type CancelOrders, type SoftCancel } from "@1delta-x/sdk";
import { hashTypedData, type Address, type Hex, type PublicClient } from "viem";

import { toDeployment, type OrderbookConfig } from "./config";
import type { SignedCancelOrders, SignedSoftCancel } from "./messages";
import { SignerResolver } from "./signers";

/** Verdict for one soft cancel. `maker` is set only when the signature verified. */
export interface CancelVerdict {
  ok: boolean;
  reason?: string;
  /** The authenticated maker — the ONLY account whose orders this cancel may evict. */
  maker?: Address;
}

export interface CancelVerifierOptions {
  /** Injectable clock (unix seconds). */
  now?: () => number;
  /**
   * How far into the future an `issuedAt` may sit before the message is
   * rejected as clock-skewed or hoarded-for-later. Default 60s.
   */
  maxSkewSeconds?: number;
  /**
   * Cap on `orderHashes` per message. A cancel is cheap to produce and forces a
   * map lookup per hash, so the batch that makes one signature efficient is also
   * the batch that makes one message a DoS vector. Default 256.
   */
  maxHashes?: number;
}

/**
 * Verifies maker-signed soft cancels, accepting the signer set the settlement's
 * `Signatures._verifySignature` accepts for a SINGLE order signature, branch for
 * branch — the EOA maker (zero RPC), a maker-nominated ECDSA delegate, the
 * contract-delegate envelope, and a contract maker's own EIP-1271. The rule
 * itself lives in {@link SignerResolver.makerOrDelegate}, shared with every other
 * check that applies it (audit 2026-09-30 G-TS_FILLER-9 was this class accepting
 * a different set than the settler; one implementation is how that stays fixed).
 *
 * NOT mirrored: the settler's bulk (Merkle-root) order signature — a soft cancel
 * is signed over its own `SoftCancel` struct, which has no root form.
 *
 * ⚠ A verified cancel proves only WHO signed it. It does not prove the signer
 * owns the orders it names — that check belongs to the book, which evicts a hash
 * only when the order it holds names this maker. See `Book.ingestCancel`.
 */
export class CancelVerifier {
  private readonly now: () => number;
  private readonly maxSkew: number;
  private readonly maxHashes: number;
  private readonly signers: SignerResolver;

  constructor(
    client: PublicClient | (() => PublicClient),
    private readonly config: OrderbookConfig,
    opts?: CancelVerifierOptions,
  ) {
    this.now = opts?.now ?? (() => Math.floor(Date.now() / 1000));
    this.maxSkew = opts?.maxSkewSeconds ?? 60;
    this.maxHashes = opts?.maxHashes ?? 256;
    this.signers = new SignerResolver(client, config.settlement, this.now);
  }

  /** Shape + freshness only — no signature work, no RPC. Cheap enough to run first. */
  checkShape(c: SoftCancel): { ok: boolean; reason?: string } {
    if (c.orderHashes.length === 0) return { ok: false, reason: "cancel names no orders" };
    if (c.orderHashes.length > this.maxHashes) {
      return { ok: false, reason: `cancel names ${c.orderHashes.length} orders (max ${this.maxHashes})` };
    }
    const now = BigInt(this.now());
    if (c.expiry <= now) return { ok: false, reason: "cancel expired" };
    if (c.issuedAt > now + BigInt(this.maxSkew)) return { ok: false, reason: "cancel issued in the future" };
    if (c.expiry < c.issuedAt) return { ok: false, reason: "cancel expires before it was issued" };
    return { ok: true };
  }

  /** Full verdict: shape, then the settler's signer resolution (see the class doc). */
  async verify(signed: SignedSoftCancel): Promise<CancelVerdict> {
    const shape = this.checkShape(signed.cancel);
    if (!shape.ok) return shape;
    if (!HEX.test(signed.sig)) return { ok: false, reason: "cancel signature is not hex" };
    const digest = hashTypedData(softCancelTypedData(signed.cancel, toDeployment(this.config)) as never);
    return cancelVerdict(await this.signers.makerOrDelegate(signed.cancel.maker, digest, signed.sig), signed.cancel.maker);
  }
}

export interface OnchainCancelVerifierOptions {
  /** Injectable clock (unix seconds). */
  now?: () => number;
  /** Cap on `nonces` per message. Default 256 (one bitmap word's worth). */
  maxNonces?: number;
  /**
   * The furthest `deadline` accepted, in seconds from now. A signed cancel is a
   * standing right to cancel until its deadline, and the SDK builds one hour;
   * anything far beyond that is a message this node should not hold or relay.
   * Default 86,400.
   */
  maxWindowSeconds?: number;
}

/**
 * Verifies a maker-signed ON-CHAIN cancel (`Settlement.cancelOrdersWithSig`),
 * under the rule the settler will apply when it is relayed:
 * {@link SignerResolver.makerOnly}. A nominated delegate CAN sign a soft cancel
 * and CANNOT sign this — accepting one here would evict orders for a message the
 * chain then refuses.
 *
 * Like {@link CancelVerifier}, a verdict proves only WHO signed. The reach is
 * bounded by construction rather than by a second check: the message names
 * NONCES, and a book or relay only ever applies them to `verdict.maker`'s orders
 * — the same key the settler's bitmap uses.
 */
export class OnchainCancelVerifier {
  private readonly now: () => number;
  private readonly maxNonces: number;
  private readonly maxWindow: number;
  private readonly signers: SignerResolver;

  constructor(
    client: PublicClient | (() => PublicClient),
    private readonly config: OrderbookConfig,
    opts?: OnchainCancelVerifierOptions,
  ) {
    this.now = opts?.now ?? (() => Math.floor(Date.now() / 1000));
    this.maxNonces = opts?.maxNonces ?? 256;
    this.maxWindow = opts?.maxWindowSeconds ?? 86_400;
    this.signers = new SignerResolver(client, config.settlement, this.now);
  }

  /** Shape + freshness only — no signature work, no RPC. */
  checkShape(c: CancelOrders): { ok: boolean; reason?: string } {
    if (c.nonces.length === 0) return { ok: false, reason: "cancel names no nonces" };
    if (c.nonces.length > this.maxNonces) {
      return { ok: false, reason: `cancel names ${c.nonces.length} nonces (max ${this.maxNonces})` };
    }
    const now = BigInt(this.now());
    // The settler accepts `block.timestamp <= deadline`; a cancel AT its deadline
    // cannot be relayed in time, so it is refused here.
    if (c.deadline <= now) return { ok: false, reason: "cancel expired" };
    if (c.deadline > now + BigInt(this.maxWindow)) return { ok: false, reason: "cancel deadline too far out" };
    return { ok: true };
  }

  async verify(signed: SignedCancelOrders): Promise<CancelVerdict> {
    const shape = this.checkShape(signed.cancel);
    if (!shape.ok) return shape;
    if (!HEX.test(signed.sig)) return { ok: false, reason: "cancel signature is not hex" };
    const digest = hashTypedData(cancelOrdersTypedData(signed.cancel, toDeployment(this.config)) as never);
    return cancelVerdict(await this.signers.makerOnly(signed.cancel.maker, digest, signed.sig), signed.cancel.maker);
  }
}

const HEX = /^0x([0-9a-fA-F]{2})*$/;

function cancelVerdict(v: "ok" | "not-signed" | "rpc-error", maker: Address): CancelVerdict {
  if (v === "ok") return { ok: true, maker };
  return { ok: false, reason: v === "rpc-error" ? "cancel signature check failed (RPC?)" : "cancel not signed by the maker" };
}

/**
 * Which of a cancel's hashes this cancel is actually entitled to retract, given
 * what the book knows about each order's maker. Separated from signature
 * verification because they answer different questions — *who signed this* vs.
 * *what may they retract* — and conflating them is how a valid signature over
 * someone else's order hash turns into an eviction.
 */
export function evictableHashes(
  cancel: SoftCancel,
  makerOf: (orderHash: Hex) => Address | undefined,
): Hex[] {
  const maker = cancel.maker.toLowerCase();
  return cancel.orderHashes.filter((h) => makerOf(h)?.toLowerCase() === maker);
}
