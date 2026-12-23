import { encodeFunctionData, hashStruct, hashTypedData, type Address, type Hex } from "viem";

import { SETTLEMENT_ABI } from "./abi";
import type { PermitWindow } from "./delegation";
import { settlementDomain } from "./eip712";
import type { TypedDataSigner } from "./orders";
import type { Deployment, Order } from "./types";

/**
 * The signed ON-CHAIN cancel — `Settlement.cancelOrdersWithSig`.
 *
 * Where it sits among the cancels
 * ───────────────────────────────
 * A maker who entered gaslessly holds no native token, so of the cancels in
 * `docs/soft-cancel.md` they could sign only the soft one — and that is advisory:
 * it evicts the order from books, while anyone already holding the signed order
 * can still fill it until it expires. The binding gasless alternative that needs
 * no contract support, a relayed ERC-2612 `permit(Settlement, 0)`, is per TOKEN:
 * it kills every other open order paying in that token.
 *
 * This message is `cancelOrders(nonces)` with the maker's signature standing in
 * for `msg.sender`. Anyone may relay it; it binds every filler from the block it
 * lands; and it stops exactly the orders carrying those nonces.
 *
 *   SoftCancel     off-chain, by hash,  free, instant,   advisory
 *   CancelOrders   on-chain,  by nonce, free for maker,  BINDING once relayed
 *
 * The two compose: a book treats a signed `CancelOrders` as an eviction
 * instruction too (it maps `(maker, nonce)` to that maker's orders), so one
 * signature gives the instant eviction AND the relayed on-chain cancel.
 *
 * ⚠ MAKER ONLY. The settler verifies against `maker` through the shared verifier
 * (EOA, EIP-1271, EIP-7702), never the delegated branch: a nominated order-signing
 * delegate cannot sign this, unlike a soft cancel.
 *
 * ⚠ A RELAYER CAN FILL BEFORE IT RELAYS. Handing someone this message does not
 * stop them — or anyone — filling the order first, at the maker's own signed
 * terms. It binds once mined, not once signed.
 *
 * ⚠ NOT ON EVERY DEPLOYMENT. The function ships with the audited Settlement; the
 * Rootstock beta Settlement does not have it. Check before offering it.
 */
export interface CancelOrders {
  /** Whose nonces are cancelled. The message must be signed by this address. */
  maker: Address;
  /** The nonces to cancel. Every order of `maker` carrying one becomes unfillable. */
  nonces: readonly bigint[];
  /**
   * Unix seconds after which the cancel may no longer be relayed. MUST NOT exceed
   * the latest expiry among the orders it targets — see {@link buildCancelOrders}.
   */
  deadline: bigint;
}

export const CANCEL_ORDERS_TYPE = [
  { name: "maker", type: "address" },
  { name: "nonces", type: "uint256[]" },
  { name: "deadline", type: "uint256" },
] as const;

export const CANCEL_ORDERS_TYPES = { CancelOrders: CANCEL_ORDERS_TYPE } as const;

/**
 * The literal typestring the settler hashes into `_CANCEL_ORDERS_TYPEHASH`.
 * Pinned so a field added to {@link CANCEL_ORDERS_TYPE} without updating the
 * contract is caught by a test rather than by a silently-failing signature.
 */
export const CANCEL_ORDERS_TYPESTRING = "CancelOrders(address maker,uint256[] nonces,uint256 deadline)";

/** Default relay window for a signed on-chain cancel, in seconds. */
export const CANCEL_ORDERS_TTL_SECONDS = 3600n;

/** EIP-712 payload for signing an on-chain cancel (Settlement domain). */
export function cancelOrdersTypedData(cancel: CancelOrders, d: Deployment) {
  return {
    domain: settlementDomain(d.chainId, d.settlement),
    types: CANCEL_ORDERS_TYPES,
    primaryType: "CancelOrders" as const,
    message: { maker: cancel.maker, nonces: [...cancel.nonces], deadline: cancel.deadline },
  };
}

/** Domain-independent struct hash — the dedup key for a cancel on the wire. */
export function hashCancelOrdersStruct(cancel: CancelOrders): Hex {
  return hashStruct({
    data: { maker: cancel.maker, nonces: [...cancel.nonces], deadline: cancel.deadline },
    primaryType: "CancelOrders",
    types: CANCEL_ORDERS_TYPES,
  } as never);
}

/** Full EIP-712 digest the maker signs. */
export function cancelOrdersDigest(cancel: CancelOrders, d: Deployment): Hex {
  return hashTypedData(cancelOrdersTypedData(cancel, d) as never);
}

/**
 * Build a signed-cancel message over `targets` — orders (their nonces are taken,
 * deduplicated) or raw nonces.
 *
 * THE DEADLINE RULE, and why this builder enforces it. A cancel has no nonce of
 * its own (it is idempotent), so its `deadline` is its only bound — and nonce
 * allocators hand a nonce out again once the order carrying it has expired
 * unfilled. An unrelayed cancel that outlived its orders would be a kill switch
 * on the NEXT order to use the nonce, triggerable by whoever kept the message.
 * So:
 *
 *   deadline = min(latest expiry among the targeted orders, now + ttl)
 *
 * and an explicit `opts.deadline` past the latest expiry THROWS. Past that point
 * the orders are dead anyway. The ttl (default one hour) keeps the standing
 * window short even for a long-dated order; a relayer outage longer than that
 * costs one re-signature, not safety.
 *
 * A raw nonce carries no expiry to bound against, so with any raw nonce among
 * the targets `opts.deadline` is REQUIRED and the caller owns the rule.
 *
 * ⚠ THE OTHER HALF IS THE ALLOCATOR'S. Between signing and landing, the targeted
 * nonces must not be handed to a new order — the cancel would take it down with
 * the old one. Treat a nonce as burned from the moment its cancel is signed.
 */
export function buildCancelOrders(
  maker: Address,
  targets: readonly (Order | bigint)[],
  opts?: PermitWindow,
): CancelOrders {
  if (targets.length === 0) throw new Error("buildCancelOrders: nothing to cancel");
  const nonces: bigint[] = [];
  let latestExpiry: bigint | undefined = 0n;
  for (const t of targets) {
    if (typeof t === "bigint") {
      latestExpiry = undefined; // a raw nonce has no expiry to bound the deadline
    } else {
      if (t.maker.toLowerCase() !== maker.toLowerCase()) {
        throw new Error(`buildCancelOrders: order maker ${t.maker} is not ${maker}; a cancel only reaches its signer's nonces`);
      }
      if (latestExpiry !== undefined && t.expiry > latestExpiry) latestExpiry = t.expiry;
    }
    const nonce = typeof t === "bigint" ? t : t.nonce;
    if (!nonces.includes(nonce)) nonces.push(nonce);
  }

  let deadline: bigint;
  if (latestExpiry === undefined) {
    if (opts?.deadline === undefined) {
      throw new Error(
        "buildCancelOrders: a raw nonce carries no expiry, so opts.deadline is required — " +
          "and must not exceed the expiry of the orders using it",
      );
    }
    deadline = opts.deadline;
  } else if (opts?.deadline !== undefined) {
    if (opts.deadline > latestExpiry) {
      throw new Error(
        `buildCancelOrders: deadline ${opts.deadline} outlives the targeted orders (latest expiry ${latestExpiry}); ` +
          "an unrelayed cancel would become a kill switch on the next order to reuse the nonce",
      );
    }
    deadline = opts.deadline;
  } else {
    const now = opts?.now ?? BigInt(Math.floor(Date.now() / 1000));
    const windowEnd = now + (opts?.ttlSeconds ?? CANCEL_ORDERS_TTL_SECONDS);
    deadline = windowEnd < latestExpiry ? windowEnd : latestExpiry;
  }
  return { maker, nonces, deadline };
}

/** Sign an on-chain cancel. MUST be signed by `cancel.maker` — a delegate's signature is refused on-chain. */
export function signCancelOrders(signer: TypedDataSigner, cancel: CancelOrders, d: Deployment): Promise<Hex> {
  return signer.signTypedData(cancelOrdersTypedData(cancel, d));
}

/** Build + sign in one step — the shape a gasless "cancel" button wants. */
export async function cancelOrdersGasless(
  signer: TypedDataSigner,
  maker: Address,
  targets: readonly (Order | bigint)[],
  d: Deployment,
  opts?: PermitWindow,
): Promise<{ cancel: CancelOrders; sig: Hex }> {
  const cancel = buildCancelOrders(maker, targets, opts);
  return { cancel, sig: await signCancelOrders(signer, cancel, d) };
}

/** `settlement.cancelOrdersWithSig(...)` — relay a maker-signed cancel. Anyone may send it. */
export function encodeCancelOrdersWithSig(cancel: CancelOrders, sig: Hex): Hex {
  return encodeFunctionData({
    abi: SETTLEMENT_ABI,
    functionName: "cancelOrdersWithSig",
    args: [cancel.maker, [...cancel.nonces], cancel.deadline, sig],
  });
}
