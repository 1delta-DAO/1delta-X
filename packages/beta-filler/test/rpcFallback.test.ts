import { describe, expect, it } from "vitest";

import { connect, fallbackShouldThrow } from "../src/chain";
import { loadConfig } from "../src/config";

const ENV = {
  PRIVATE_KEY: "0x" + "11".repeat(32),
  SETTLEMENT: "0x0000000000000000000000000000000000000001",
  PERMIT3: "0x0000000000000000000000000000000000000002",
  LENS: "0x0000000000000000000000000000000000000003",
  ORDERBOOK_URL: "http://unused.invalid",
  RPC_URL: "https://primary.invalid",
  RPC_FALLBACK_URLS: "https://second.invalid",
};

/** A fetch that answers per host: the primary with `primary`, the second with a balance. */
function fetchFn(primary: unknown, hits: string[]) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const host = new URL(String(url)).host;
    hits.push(host);
    const id = (JSON.parse(String(init?.body)) as { id: number }).id;
    const body = host === "primary.invalid" ? { jsonrpc: "2.0", id, ...(primary as object) } : { jsonrpc: "2.0", id, result: "0x" + "0".repeat(63) + "7" };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

describe("RPC fallback: a Rootstock revert is the answer, not a reason to ask the next endpoint (2026-12-06)", () => {
  it("an RSKj revert (-32015) from the primary surfaces as-is, with its data; the second endpoint is never asked", async () => {
    const hits: string[] = [];
    const revert = { error: { code: -32015, message: "VM Exception while processing transaction: transaction reverted", data: "0xeffaea80" } };
    const c = connect(loadConfig(ENV), { fetchFn: fetchFn(revert, hits), retryCount: 0 });
    const err = await c.pub.call({ to: "0x0000000000000000000000000000000000000003", data: "0x" }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(JSON.stringify((err as { cause?: unknown }).cause ?? err)).toMatch(/effaea80/);
    expect(hits).toEqual(["primary.invalid"]);
  });

  it("a dead or rate-limited primary still falls back", async () => {
    const hits: string[] = [];
    const c = connect(loadConfig(ENV), { fetchFn: fetchFn({ error: { code: -32005, message: "rate limited" } }, hits), retryCount: 0 });
    await expect(c.pub.getBlockNumber({ cacheTime: 0 })).resolves.toBe(7n);
    expect(hits).toEqual(["primary.invalid", "second.invalid"]);
  });

  it("the predicate: RSKj and Ethereum reverts and user rejections end the walk; transport trouble does not", () => {
    expect(fallbackShouldThrow(Object.assign(new Error("VM Exception while processing transaction: transaction reverted"), { code: -32015 }))).toBe(true);
    expect(fallbackShouldThrow(new Error("execution reverted: AuctionNotStarted()"))).toBe(true);
    expect(fallbackShouldThrow(Object.assign(new Error("User rejected"), { code: 4001 }))).toBe(true);
    expect(fallbackShouldThrow(Object.assign(new Error("HTTP request failed. Status: 429"), { status: 429 }))).toBe(false);
    expect(fallbackShouldThrow(Object.assign(new Error("Method not found"), { code: -32601 }))).toBe(false);
  });
});
