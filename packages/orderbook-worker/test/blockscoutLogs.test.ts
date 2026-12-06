import { describe, expect, it } from "vitest";

import { BLOCKSCOUT_PAGE, blockscoutLogs } from "../src/chain";

const SETTLEMENT = "0xe6edbb5c49fb4cfb313476e3b78e274d3584ddf5" as const;
/** The live row for tx 0xa906…e52d (block 9,467,436): solver v3 filling 0x7777…'s MOC buy. */
const ROW = {
  address: SETTLEMENT,
  blockNumber: "0x90762c",
  data: "0x",
  gasPrice: "0x1746b60",
  gasUsed: "0x3c4e6",
  logIndex: "0x4",
  timeStamp: "0x6b12b1dd",
  topics: [
    "0xef285d2288c8cd086bc3075259eb9e830803c899e298b1e7e7296b3e0316e200",
    "0xc8ed31050784955be9f9ee560f7c219c33bca2709f4d1de869ed848af30c0f95",
    "0x000000000000000000000000777777f7447c10c1360926d282ff218100ca279a",
    "0x0000000000000000000000005987a4afe1b680dac657506b69c56b06ffe86cd1",
  ],
  transactionHash: "0xa906a17633c1320d026b396e8cd87fb424e455f91d76b088b7eaf8aaf3f7e52d",
  transactionIndex: "0x3",
};

function source(body: unknown, urls: string[] = [], status = 200) {
  const fetchFn = (async (u: string) => {
    urls.push(String(u));
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return blockscoutLogs({ chainId: 30, apiKey: "proapi_test", settlement: SETTLEMENT, ocoModules: [], fetchFn });
}

describe("Blockscout PRO logs (module=logs): the book's eth_getLogs when no keyless RPC serves one (2026-12-06)", () => {
  it("decodes a live OrderFilled row like a receipt's log, from the keyed PRO endpoint", async () => {
    const urls: string[] = [];
    const logs = await source({ message: "OK", result: [ROW], status: "1" }, urls)(9467436n, 9467436n);
    expect(urls[0]).toMatch(/^https:\/\/api\.blockscout\.com\/30\/api\?module=logs&action=getLogs&fromBlock=9467436&toBlock=9467436&address=0xe6ed.*&apikey=proapi_test$/);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ blockNumber: 9467436n, logIndex: 4, txHash: ROW.transactionHash });
    expect(logs[0]!.event).toMatchObject({ kind: expect.stringMatching(/fill/i) });
  });

  it("no logs is an empty answer; an error or a full page throws (the scan halves its span)", async () => {
    expect(await source({ message: "No logs found", result: [], status: "0" })(1n, 2n)).toEqual([]);
    expect(await source({ message: "No records found", result: null, status: "0" })(1n, 2n)).toEqual([]);
    await expect(source({ message: "Invalid API key", result: null, status: "0" })(1n, 2n)).rejects.toThrow(/Invalid API key/);
    await expect(source({}, [], 429)(1n, 2n)).rejects.toThrow(/HTTP 429/);
    await expect(source({ message: "OK", result: Array(BLOCKSCOUT_PAGE).fill(ROW), status: "1" })(1n, 2n)).rejects.toThrow(/full page/);
  });
});
