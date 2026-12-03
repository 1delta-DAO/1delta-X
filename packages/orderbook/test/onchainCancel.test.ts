import { describe, expect, it } from "vitest";

import { cancelOrdersGasless, encodeCancelOrdersWithSig, hashOrderStruct, OrderSide, type Order } from "@1delta-x/sdk";
import { privateKeyToAccount } from "viem/accounts";
import { zeroAddress, type Address, type Hex, type PublicClient } from "viem";

import { Book } from "../src/book";
import { CancelVerifier, OnchainCancelVerifier } from "../src/cancels";
import { OrderbookClient } from "../src/client";
import type { OrderAnnounce, SignedCancelOrders } from "../src/messages";
import { decodeCancelOrders, decodeStreamMessage, encodeCancelOrders, encodeStreamMessage } from "../src/proto/codec";
import { StreamKind } from "../src/proto/schema";
import { SignerResolver } from "../src/signers";
import { InMemoryTransport } from "../src/transport";
import type { Verifier } from "../src/verify";

const stubVerifier = {
  verifyAnnounce: async (a: OrderAnnounce) => ({ ok: true, orderHash: hashOrderStruct(a.order) }),
  refreshStates: async () => new Map(),
} as unknown as Verifier;

const config = { chainId: 31, settlement: "0x0000000000000000000000000000000000000001" as const, permit3: zeroAddress, lens: zeroAddress, rpcUrl: "" };
const d = { chainId: config.chainId, settlement: config.settlement, permit3: zeroAddress };

const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const stranger = privateKeyToAccount("0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba");

/** Fails every chain read: the EOA maker's own signature must verify with zero RPC. */
const noChain = {
  readContract: async () => {
    throw new Error("no chain in this test");
  },
  getCode: async () => {
    throw new Error("no chain in this test");
  },
} as unknown as PublicClient;

/** A chain where nobody has code and `delegate` is a live nominated signer of `account`. */
function chainWithDelegate(delegate: Address): PublicClient {
  return {
    getCode: async () => "0x",
    readContract: async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
      if (functionName === "orderSignerExpiry") {
        return (args[1] as string).toLowerCase() === delegate.toLowerCase() ? 2n ** 255n : 0n;
      }
      throw new Error(`unexpected read ${functionName}`);
    },
  } as unknown as PublicClient;
}

const NOW = Math.floor(Date.now() / 1000);

function orderFor(maker: Hex, nonce = 1n, ttl = 86_000): Order {
  return {
    maker,
    side: OrderSide.SELL,
    nonce,
    expiry: BigInt(NOW + ttl),
    legsIn: [{ token: "0x1111111111111111111111111111111111111111", start: 1000n, end: 0n }],
    legsOut: [{ token: "0x2222222222222222222222222222222222222222", start: 900n, end: 800n, recipient: zeroAddress }],
    timing: 0n,
    exclusiveFiller: zeroAddress,
    minFillAnchor: 0n,
    exclusivityOverrideBps: 0n,
    curve: [],
    gasBumpBps: 0n,
    gasPriceRef: 0n,
    items: [],
    validators: [],
    invariants: [],
    fillModule: zeroAddress,
    fillTotal: 0n,
    priorityScale: 0n,
    pricingModule: zeroAddress,
  };
}

async function signed(by: typeof account, maker: Address, targets: readonly (Order | bigint)[], deadline?: bigint): Promise<SignedCancelOrders> {
  const { cancel, sig } = await cancelOrdersGasless(by, maker, targets, d, deadline !== undefined ? { deadline } : undefined);
  return { cancel, sig };
}

function bookFor(transport: InMemoryTransport, client: PublicClient = noChain): Book {
  return new Book({
    transport,
    config,
    verifier: stubVerifier,
    cancelVerifier: new CancelVerifier(client, config),
    onchainCancelVerifier: new OnchainCancelVerifier(client, config),
    revalidateMs: 0,
  });
}

describe("SignerResolver — the settler's two signer rules", () => {
  const digest = `0x${"11".repeat(32)}` as Hex;

  it("an EOA maker's own signature resolves under both rules with zero RPC", async () => {
    const sig = await account.sign({ hash: digest });
    const r = new SignerResolver(noChain, config.settlement);
    expect(await r.makerOnly(account.address, digest, sig)).toBe("ok");
    expect(await r.makerOrDelegate(account.address, digest, sig)).toBe("ok");
  });

  it("a nominated delegate passes the ORDER rule and fails the PERMIT rule", async () => {
    const sig = await stranger.sign({ hash: digest });
    const r = new SignerResolver(chainWithDelegate(stranger.address), config.settlement);
    expect(await r.makerOrDelegate(account.address, digest, sig)).toBe("ok");
    expect(await r.makerOnly(account.address, digest, sig)).toBe("not-signed");
  });

  it("an undecidable check is rpc-error, never ok", async () => {
    const sig = await stranger.sign({ hash: digest });
    const r = new SignerResolver(noChain, config.settlement);
    expect(await r.makerOnly(account.address, digest, sig)).toBe("rpc-error");
    expect(await r.makerOrDelegate(account.address, digest, sig)).toBe("rpc-error");
  });
});

describe("OnchainCancelVerifier", () => {
  const verifier = new OnchainCancelVerifier(noChain, config);

  it("accepts the maker's own signature (no RPC) and names the maker", async () => {
    const v = await verifier.verify(await signed(account, account.address, [orderFor(account.address, 7n)]));
    expect(v).toEqual({ ok: true, maker: account.address });
  });

  it("refuses a delegate's signature — the settler would too", async () => {
    const delegateOk = new OnchainCancelVerifier(chainWithDelegate(stranger.address), config);
    const v = await delegateOk.verify(await signed(stranger, account.address, [orderFor(account.address, 7n)]));
    expect(v).toEqual({ ok: false, reason: "cancel not signed by the maker" });
  });

  it("refuses a tampered nonce set", async () => {
    const s = await signed(account, account.address, [orderFor(account.address, 7n)]);
    const tampered = { cancel: { ...s.cancel, nonces: [8n] }, sig: s.sig };
    const eoa = new OnchainCancelVerifier({ getCode: async () => "0x" } as unknown as PublicClient, config);
    expect((await eoa.verify(tampered)).ok).toBe(false);
  });

  it("shape: empty, oversized, expired, and far-future deadlines", async () => {
    const now = BigInt(NOW);
    expect(verifier.checkShape({ maker: account.address, nonces: [], deadline: now + 60n }).reason).toMatch(/no nonces/);
    expect(
      verifier.checkShape({ maker: account.address, nonces: Array.from({ length: 257 }, (_, i) => BigInt(i)), deadline: now + 60n }).reason,
    ).toMatch(/max 256/);
    expect(verifier.checkShape({ maker: account.address, nonces: [1n], deadline: now - 1n }).reason).toBe("cancel expired");
    expect(verifier.checkShape({ maker: account.address, nonces: [1n], deadline: now + 90_000n }).reason).toBe("cancel deadline too far out");
    expect(verifier.checkShape({ maker: account.address, nonces: [1n], deadline: now + 3_600n }).ok).toBe(true);
  });
});

describe("Book: signed on-chain cancels", () => {
  it("evicts the maker's orders on the named nonces, and only those", async () => {
    const transport = new InMemoryTransport();
    const book = bookFor(transport);
    await book.start();
    const client = new OrderbookClient(transport, config);

    const dead = orderFor(account.address, 7n);
    const live = orderFor(account.address, 8n);
    const theirs = orderFor(stranger.address, 7n); // same nonce, another maker
    for (const o of [dead, live, theirs]) await client.publishOrder(o, "0x");
    await new Promise((r) => setTimeout(r, 5));
    expect(book.list()).toHaveLength(3);

    const res = await book.ingestOnchainCancel(await signed(account, account.address, [dead]));
    expect(res).toEqual({ ok: true, evicted: [hashOrderStruct(dead)] });
    expect(book.list().map((e) => e.orderHash).sort()).toEqual([hashOrderStruct(live), hashOrderStruct(theirs)].sort());
    await book.stop();
  });

  it("a stranger's valid signature reaches only the stranger's nonces", async () => {
    const transport = new InMemoryTransport();
    const book = bookFor(transport);
    await book.start();
    const victim = orderFor(account.address, 7n);
    await new OrderbookClient(transport, config).publishOrder(victim, "0x");
    await new Promise((r) => setTimeout(r, 5));

    // Signed by the stranger AS the stranger: verifies, and evicts nothing of the victim's.
    expect(await book.ingestOnchainCancel(await signed(stranger, stranger.address, [7n], BigInt(NOW + 600)))).toEqual({ ok: true, evicted: [] });
    expect(book.get(hashOrderStruct(victim))).toBeDefined();
    // Signed by the stranger AS the victim: refused (needs the chain only to learn the victim has no code).
    const eoaChain = { getCode: async () => "0x" } as unknown as PublicClient;
    const strict = bookFor(new InMemoryTransport(), eoaChain);
    const forged = await signed(stranger, account.address, [7n], BigInt(NOW + 600));
    expect((await strict.ingestOnchainCancel(forged)).ok).toBe(false);
    await book.stop();
  });

  it("keeps the nonce off the book until the cancel lands or lapses, and feeds relayers meanwhile", async () => {
    const transport = new InMemoryTransport();
    let now = NOW;
    const book = new Book({
      transport,
      config,
      verifier: stubVerifier,
      cancelVerifier: new CancelVerifier(noChain, config),
      onchainCancelVerifier: new OnchainCancelVerifier(noChain, config, { now: () => now }),
      revalidateMs: 0,
      now: () => now,
    });
    await book.start();
    const client = new OrderbookClient(transport, config);
    const o = orderFor(account.address, 7n);
    await client.publishOrder(o, "0x");
    await new Promise((r) => setTimeout(r, 5));

    const cancel = await signed(account, account.address, [o], BigInt(NOW + 600));
    await book.ingestOnchainCancel(cancel);
    expect(book.isNonceCancelPending(account.address, 7n)).toBe(true);
    expect(book.isNonceCancelPending(stranger.address, 7n)).toBe(false);
    expect(book.relayableCancels()).toEqual([cancel]);
    // The relay transaction is fully determined by the held message.
    expect(encodeCancelOrdersWithSig(cancel.cancel, cancel.sig)).toMatch(/^0x3ffdfb7c/);

    // A re-announce of the same order, and a NEW order on that nonce, are both refused.
    expect((await book.ingestAnnounce({ order: o, sig: "0x" })).ok).toBe(false);
    const sibling = { ...orderFor(account.address, 7n), minFillAnchor: 1n };
    expect((await book.ingestAnnounce({ order: sibling, sig: "0x" })).reason).toMatch(/signed on-chain cancel/);

    // A duplicate of the same cancel is held once.
    await book.ingestOnchainCancel(cancel);
    expect(book.relayableCancels()).toHaveLength(1);

    // It lands: the chain event retires the held message (nothing left to relay).
    book.applyChainEvent({ kind: "cancelledNonces", maker: account.address, nonces: [7n] });
    expect(book.relayableCancels()).toEqual([]);

    // A second cancel that never lands simply lapses at its deadline.
    await book.ingestOnchainCancel(await signed(account, account.address, [9n], BigInt(NOW + 600)));
    expect(book.isNonceCancelPending(account.address, 9n)).toBe(true);
    now = NOW + 601;
    expect(book.isNonceCancelPending(account.address, 9n)).toBe(false);
    book.pruneTombstones();
    expect(book.relayableCancels()).toEqual([]);
    await book.stop();
  });

  it("arrives over the transport, and is off unless a verifier is configured", async () => {
    const transport = new InMemoryTransport();
    const book = bookFor(transport);
    await book.start();
    const client = new OrderbookClient(transport, config);
    const o = orderFor(account.address, 7n);
    await client.publishOrder(o, "0x");
    await new Promise((r) => setTimeout(r, 5));

    const seen: SignedCancelOrders[] = [];
    await client.subscribeOnchainCancels((c) => seen.push(c), { verifier: new OnchainCancelVerifier(noChain, config) });
    const cancel = await signed(account, account.address, [o]);
    await client.cancelOrdersOnchain(cancel);
    await new Promise((r) => setTimeout(r, 5));
    expect(book.list()).toHaveLength(0);
    expect(seen).toEqual([cancel]);
    await book.stop();

    const plain = new Book({ transport: new InMemoryTransport(), config, verifier: stubVerifier, cancelVerifier: new CancelVerifier(noChain, config), revalidateMs: 0 });
    expect(await plain.ingestOnchainCancel(cancel)).toEqual({
      ok: false,
      reason: "signed on-chain cancels are not enabled on this book",
      evicted: [],
    });
  });
});

describe("CancelOrders on the wire", () => {
  const c: SignedCancelOrders = {
    cancel: { maker: account.address, nonces: [0n, 7n, (1n << 255n) | 3n], deadline: 1_900_000_000n },
    sig: `0x${"ab".repeat(65)}`,
  };

  it("round-trips, keeping nonce 0 and the order", () => {
    expect(decodeCancelOrders(encodeCancelOrders(c))).toEqual(c);
  });

  it("rides the stream envelope", () => {
    const back = decodeStreamMessage(encodeStreamMessage({ kind: StreamKind.ONCHAIN_CANCEL, onchainCancel: c }));
    expect(back).toEqual({ kind: StreamKind.ONCHAIN_CANCEL, onchainCancel: c });
  });
});
