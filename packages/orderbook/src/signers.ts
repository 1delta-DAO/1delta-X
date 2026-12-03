import { SETTLEMENT_ABI } from "@1delta-x/sdk";
import type { Address, Hex, PublicClient } from "viem";

import { recoverEcdsa } from "./ecdsa";

/**
 * Whether a signature authorizes a digest for a maker, and if not, why.
 *   `ok`         it does.
 *   `not-signed` it does not — final, the chain would refuse it too.
 *   `rpc-error`  undecided: a read this rule needed failed. Never treat as `ok`.
 */
export type SignerVerdict = "ok" | "not-signed" | "rpc-error";

/**
 * THE off-chain copy of the settler's two signer rules, in one place.
 *
 * Every maker-signed message a book or relay accepts is authorized on-chain by
 * exactly one of two rules, and each used to be re-derived wherever a message
 * type needed it:
 *
 *   {@link makerOnly}        `SignatureVerification.verify(sig, digest, maker)` —
 *                            the maker's own key, else the maker's EIP-1271.
 *                            What `Signatures._verifyPermit` runs for the RELAYED
 *                            permits (`setOrderSignerWithSig`,
 *                            `cancelOrdersWithSig`). No delegates, by design.
 *
 *   {@link makerOrDelegate}  `Signatures._verifySignature` for a single order
 *                            signature — the rule above, plus a maker-nominated
 *                            ECDSA delegate and the contract-delegate envelope.
 *                            What an order, and therefore a soft cancel, accepts.
 *
 * A message type picks a rule; it does not re-implement one. Both keep the same
 * cost shape as the chain: an EOA maker's own signature resolves locally with
 * ZERO RPC, and only the unusual signer pays for reads.
 *
 * NOT here, deliberately: ERC-6492 / ERC-8010 unwrapping (the settler accepts
 * neither, so `isValidSignature` is called DIRECTLY rather than through viem's
 * `verifyTypedData`) and the bulk Merkle-root order signature (an order-only
 * shape; see `Verifier`).
 */
export class SignerResolver {
  /**
   * Resolved on first use, never at construction: the EOA path needs no chain at
   * all, so a caller with no RPC configured can still verify every ordinary
   * signature.
   */
  private readonly getClient: () => PublicClient;

  constructor(
    client: PublicClient | (() => PublicClient),
    private readonly settlement: Address,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this.getClient = typeof client === "function" ? client : () => client;
  }

  /** `SignatureVerification.verify`: the maker's ECDSA key, else the maker's own EIP-1271. */
  async makerOnly(maker: Address, digest: Hex, sig: Hex): Promise<SignerVerdict> {
    const ecdsa = await recoverEcdsa(digest, sig);
    if (ecdsa.standardLength && ecdsa.signer?.toLowerCase() === maker.toLowerCase()) return "ok";
    try {
      // An EOA has no `isValidSignature`, so anything that reached here from one is final.
      if (!(await this.hasCode(maker))) return "not-signed";
      return (await this.isValid1271(maker, digest, sig)) ? "ok" : "not-signed";
    } catch {
      return "rpc-error";
    }
  }

  /**
   * `Signatures._verifySignature` for one order signature, branch for branch:
   *   1. the maker's own ECDSA signature (65-byte, or 64-byte EIP-2098) — zero RPC;
   *   2. an ECDSA delegate the maker nominated (`orderSignerExpiry`, still live);
   *   3. for a CODELESS maker with a non-64/65-byte signature, the contract-delegate
   *      envelope `delegate(20) ‖ innerSig` — the delegate must be live and
   *      `innerSig` must verify for it (ECDSA, else its EIP-1271);
   *   4. the maker's own EIP-1271 (a contract or 7702-delegated account).
   */
  async makerOrDelegate(maker: Address, digest: Hex, sig: Hex): Promise<SignerVerdict> {
    const ecdsa = await recoverEcdsa(digest, sig);
    if (ecdsa.standardLength && ecdsa.signer) {
      if (ecdsa.signer.toLowerCase() === maker.toLowerCase()) return "ok";
      try {
        if (await this.isLiveDelegate(maker, ecdsa.signer)) return "ok";
      } catch {
        return "rpc-error";
      }
    }
    try {
      const makerHasCode = await this.hasCode(maker);
      const bytes = (sig.length - 2) / 2;
      if (!ecdsa.standardLength && bytes > 20 && !makerHasCode) {
        const delegate = `0x${sig.slice(2, 42)}` as Address;
        const inner = `0x${sig.slice(42)}` as Hex;
        if (await this.isLiveDelegate(maker, delegate)) {
          return (await this.verifyFor(delegate, digest, inner)) ? "ok" : "not-signed";
        }
      }
      if (!makerHasCode) return "not-signed";
      return (await this.isValid1271(maker, digest, sig)) ? "ok" : "not-signed";
    } catch {
      return "rpc-error";
    }
  }

  /** `SignatureVerification.verify` for one claimed signer: ECDSA, else its 1271. Throws on an RPC failure. */
  private async verifyFor(signer: Address, digest: Hex, sig: Hex): Promise<boolean> {
    const ecdsa = await recoverEcdsa(digest, sig);
    if (ecdsa.standardLength && ecdsa.signer?.toLowerCase() === signer.toLowerCase()) return true;
    if (!(await this.hasCode(signer))) return false;
    return this.isValid1271(signer, digest, sig);
  }

  private async hasCode(account: Address): Promise<boolean> {
    const code = await this.getClient().getCode({ address: account });
    return code !== undefined && code !== "0x";
  }

  /** `isValidSignature(digest, sig) == 0x1626ba7e`; a revert or any other answer is `false`. */
  private async isValid1271(account: Address, digest: Hex, sig: Hex): Promise<boolean> {
    try {
      const magic = (await this.getClient().readContract({
        address: account,
        abi: ERC1271_ABI,
        functionName: "isValidSignature",
        args: [digest, sig],
      })) as Hex;
      return magic.toLowerCase() === ERC1271_MAGIC;
    } catch {
      return false;
    }
  }

  private async isLiveDelegate(maker: Address, signer: Address): Promise<boolean> {
    const expiry = (await this.getClient().readContract({
      address: this.settlement,
      abi: SETTLEMENT_ABI,
      functionName: "orderSignerExpiry",
      args: [maker, signer],
    })) as bigint;
    // `0` is "not a signer" (an unset mapping), never "never expires" — the
    // settlement's own convention (`block.timestamp <= expiry`), mirrored here so
    // the two cannot diverge.
    return expiry !== 0n && expiry >= BigInt(this.now());
  }
}

const ERC1271_MAGIC = "0x1626ba7e";
const ERC1271_ABI = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ name: "magicValue", type: "bytes4" }],
  },
] as const;
