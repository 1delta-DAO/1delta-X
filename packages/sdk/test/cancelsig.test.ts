import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { decodeFunctionData, keccak256, recoverTypedDataAddress, toHex, verifyTypedData, zeroAddress } from "viem";

import {
  buildCancelOrders,
  cancelOrdersFromJson,
  cancelOrdersToJson,
  CANCEL_ORDERS_TTL_SECONDS,
  CANCEL_ORDERS_TYPE,
  CANCEL_ORDERS_TYPESTRING,
  cancelOrdersDigest,
  cancelOrdersGasless,
  cancelOrdersTypedData,
  encodeCancelOrdersWithSig,
  hashCancelOrdersStruct,
  SETTLEMENT_ABI,
  type Deployment,
} from "../src";
import { CANONICAL_ORDER } from "./canonicalOrder";

const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const other = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const d: Deployment = {
  chainId: 31,
  settlement: "0x0000000000000000000000000000000000000001",
  permit3: zeroAddress,
};
const NOW = 1_700_000_000n;
const order = (nonce: bigint, expiry: bigint) => ({ ...CANONICAL_ORDER, maker: account.address, nonce, expiry });

describe("CancelOrders typed data", () => {
  it("the typestring matches the field list (drift guard)", () => {
    const fields = CANCEL_ORDERS_TYPE.map((f) => `${f.type} ${f.name}`).join(",");
    expect(CANCEL_ORDERS_TYPESTRING).toBe(`CancelOrders(${fields})`);
  });

  it("typehash matches the settler's _CANCEL_ORDERS_TYPEHASH", () => {
    // The constant solc folded into Settlement's bytecode for
    // `keccak256("CancelOrders(address maker,uint256[] nonces,uint256 deadline)")`
    // (Signatures.sol). The end-to-end pin is the `cancelSig` vector in
    // encodingGolden.test.ts, which the Solidity suite replays on a real settler.
    expect(keccak256(toHex(CANCEL_ORDERS_TYPESTRING))).toBe(
      "0x1b1ce2d318d892d130a2581ea928d11a89e5ad7e7d646469ece1d136c1b6f9f3",
    );
  });

  it("is signed in the Settlement domain and recovers to the maker", async () => {
    const { cancel, sig } = await cancelOrdersGasless(account, account.address, [order(7n, NOW + 600n)], d, { now: NOW });
    const typed = cancelOrdersTypedData(cancel, d);
    expect(typed.domain.verifyingContract).toBe(d.settlement);
    expect(await recoverTypedDataAddress({ ...typed, signature: sig } as never)).toBe(account.address);
  });

  it("is bound to the deployment", async () => {
    const { cancel, sig } = await cancelOrdersGasless(account, account.address, [order(7n, NOW + 600n)], d, { now: NOW });
    expect(cancelOrdersDigest(cancel, d)).not.toBe(cancelOrdersDigest(cancel, { ...d, chainId: 1 }));
    expect(
      await verifyTypedData({
        ...cancelOrdersTypedData(cancel, { ...d, settlement: "0x0000000000000000000000000000000000000002" }),
        address: account.address,
        signature: sig,
      } as never),
    ).toBe(false);
  });

  it("the struct hash commits to the nonce ORDER and the deadline", () => {
    const base = { maker: account.address, nonces: [7n, 8n], deadline: 100n };
    const h = hashCancelOrdersStruct(base);
    expect(hashCancelOrdersStruct({ ...base, nonces: [8n, 7n] })).not.toBe(h);
    expect(hashCancelOrdersStruct({ ...base, deadline: 101n })).not.toBe(h);
    expect(hashCancelOrdersStruct({ ...base, maker: other.address })).not.toBe(h);
  });
});

describe("buildCancelOrders: the deadline rule", () => {
  it("takes the orders' nonces, deduplicated (a bracket shares one)", () => {
    const c = buildCancelOrders(account.address, [order(7n, NOW + 60n), order(7n, NOW + 90n), order(9n, NOW + 30n)], {
      now: NOW,
    });
    expect(c.nonces).toEqual([7n, 9n]);
  });

  it("defaults the deadline to the latest order expiry when that is inside the ttl", () => {
    const c = buildCancelOrders(account.address, [order(7n, NOW + 60n), order(8n, NOW + 90n)], { now: NOW });
    expect(c.deadline).toBe(NOW + 90n);
  });

  it("caps a long-dated order's cancel at the ttl", () => {
    const c = buildCancelOrders(account.address, [order(7n, NOW + 30n * 86_400n)], { now: NOW });
    expect(c.deadline).toBe(NOW + CANCEL_ORDERS_TTL_SECONDS);
    expect(buildCancelOrders(account.address, [order(7n, NOW + 30n * 86_400n)], { now: NOW, ttlSeconds: 120n }).deadline).toBe(
      NOW + 120n,
    );
  });

  it("refuses an explicit deadline that outlives the targeted orders", () => {
    expect(() =>
      buildCancelOrders(account.address, [order(7n, NOW + 60n)], { deadline: NOW + 61n }),
    ).toThrow(/outlives the targeted orders/);
    expect(buildCancelOrders(account.address, [order(7n, NOW + 60n)], { deadline: NOW + 60n }).deadline).toBe(NOW + 60n);
  });

  it("requires an explicit deadline for a raw nonce", () => {
    expect(() => buildCancelOrders(account.address, [7n])).toThrow(/opts\.deadline is required/);
    expect(() => buildCancelOrders(account.address, [order(8n, NOW + 60n), 7n], { now: NOW })).toThrow(
      /opts\.deadline is required/,
    );
    expect(buildCancelOrders(account.address, [7n, 7n, 8n], { deadline: NOW + 5n })).toEqual({
      maker: account.address,
      nonces: [7n, 8n],
      deadline: NOW + 5n,
    });
  });

  it("refuses another maker's order and an empty target list", () => {
    expect(() =>
      buildCancelOrders(account.address, [{ ...order(7n, NOW + 60n), maker: other.address }], { now: NOW }),
    ).toThrow(/only reaches its signer's nonces/);
    expect(() => buildCancelOrders(account.address, [])).toThrow(/nothing to cancel/);
  });
});

describe("encodeCancelOrdersWithSig", () => {
  it("round-trips through the ABI in the settler's argument order", async () => {
    const { cancel, sig } = await cancelOrdersGasless(account, account.address, [order(7n, NOW + 60n), order(300n, NOW + 60n)], d, {
      now: NOW,
    });
    const decoded = decodeFunctionData({ abi: SETTLEMENT_ABI, data: encodeCancelOrdersWithSig(cancel, sig) });
    expect(decoded.functionName).toBe("cancelOrdersWithSig");
    expect(decoded.args).toEqual([account.address, [7n, 300n], NOW + 60n, sig]);
  });
});

describe("CancelOrders JSON", () => {
  it("round-trips through the relay body shape", () => {
    const cancel = { maker: account.address, nonces: [0n, 7n, (1n << 255n) | 3n], deadline: NOW + 60n };
    const body = JSON.parse(JSON.stringify({ cancel: cancelOrdersToJson(cancel), sig: "0xabcd" }));
    expect(cancelOrdersFromJson(body)).toEqual({ cancel, sig: "0xabcd" });
  });

  it("refuses unknown fields and malformed nonces", () => {
    expect(() => cancelOrdersFromJson({ cancel: { maker: account.address, nonces: ["x"], deadline: "1" }, sig: "0x" })).toThrow();
    expect(() =>
      cancelOrdersFromJson({ cancel: { maker: account.address, nonces: [], deadline: "1", extra: 1 }, sig: "0x" }),
    ).toThrow();
  });
});
