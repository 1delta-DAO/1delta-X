import { describe, expect, it } from "vitest";

import { classifyMiss, SOURCE_BUCKET_MS, SOURCE_DOWN_MIN_CALLS, SOURCE_DOWN_MS, SOURCE_WINDOW_MS, SourceHealth } from "../src/sourceHealth";

const MIN = 60_000;
const T0 = 1_764_000_000_000; // a bucket boundary

describe("classifyMiss", () => {
  it("our deadlines and gateway timeouts are timeouts; everything else is an error", () => {
    expect(classifyMiss("sushi: The operation was aborted due to timeout")).toBe("timeout");
    expect(classifyMiss("nordstern: signal timed out")).toBe("timeout");
    expect(classifyMiss("swaptox: no answer within 2500 ms (ticket under $500)")).toBe("timeout");
    expect(classifyMiss("nordstern: HTTP 504")).toBe("timeout");
    expect(classifyMiss("nordstern: HTTP 502")).toBe("error");
    expect(classifyMiss("sushi: status NoWay")).toBe("error");
    expect(classifyMiss("swaptox: router executor is not the pinned SWAPTOX_EXECUTOR")).toBe("error");
  });
});

describe("SourceHealth", () => {
  it("counts per source over a rolling one-hour window", () => {
    const h = new SourceHealth();
    h.record("sushi", "ok", T0);
    h.record("sushi", "timeout", T0 + MIN, "sushi: aborted");
    h.record("nordstern", "error", T0 + 2 * MIN, "nordstern: HTTP 502");
    expect(h.snapshot(T0 + 2 * MIN)).toMatchObject({
      sushi: { ok: 1, timeout: 1, error: 0, lastOkAt: T0, failingSince: T0 + MIN, failsSinceOk: 1, down: false },
      nordstern: { ok: 0, timeout: 0, error: 1, lastOkAt: null, failingSince: T0 + 2 * MIN, failsSinceOk: 1, down: false },
    });
    // An hour on, the first bucket has rolled out of the window.
    expect(h.snapshot(T0 + SOURCE_WINDOW_MS + MIN).sushi).toMatchObject({ ok: 0, timeout: 1 });
    // A recorded call prunes buckets older than the window.
    h.record("sushi", "ok", T0 + 3 * SOURCE_WINDOW_MS);
    expect(h.toJSON().sushi!.buckets).toHaveLength(1);
  });

  it("down = every call failed for an hour (and at least SOURCE_DOWN_MIN_CALLS calls); one success clears it", () => {
    const h = new SourceHealth();
    h.record("nordstern", "ok", T0 - MIN);
    for (let m = 0; m <= 60; m += 10) h.record("nordstern", "error", T0 + m * MIN, "nordstern: HTTP 502");
    expect(h.isDown("nordstern", T0 + SOURCE_DOWN_MS - 1)).toBe(false);
    expect(h.isDown("nordstern", T0 + SOURCE_DOWN_MS)).toBe(true);
    expect(h.down(T0 + SOURCE_DOWN_MS)).toEqual([{ source: "nordstern", since: T0, calls: 7, lastError: "nordstern: HTTP 502" }]);
    expect(h.snapshot(T0 + SOURCE_DOWN_MS).nordstern!.down).toBe(true);
    h.record("nordstern", "ok", T0 + SOURCE_DOWN_MS + MIN);
    expect(h.down(T0 + SOURCE_DOWN_MS + MIN)).toEqual([]);
    expect(h.snapshot(T0 + SOURCE_DOWN_MS + MIN).nordstern).toMatchObject({ failingSince: null, failsSinceOk: 0, down: false });
  });

  it("two stray misses an hour apart are not an outage (minimum call count)", () => {
    const h = new SourceHealth();
    h.record("swaptox", "timeout", T0);
    h.record("swaptox", "timeout", T0 + SOURCE_DOWN_MS);
    expect(SOURCE_DOWN_MIN_CALLS).toBe(3);
    expect(h.isDown("swaptox", T0 + SOURCE_DOWN_MS)).toBe(false);
    h.record("swaptox", "timeout", T0 + SOURCE_DOWN_MS + 1);
    expect(h.isDown("swaptox", T0 + SOURCE_DOWN_MS + 1)).toBe(true);
  });

  it("round-trips through JSON (a host keeps it across restarts); malformed saved state is dropped", () => {
    const h = new SourceHealth();
    for (let i = 0; i < 4; i++) h.record("nordstern", "error", T0 + i * SOURCE_BUCKET_MS * 20, "nordstern: HTTP 502");
    const back = new SourceHealth(JSON.parse(JSON.stringify(h.toJSON())));
    expect(back.snapshot(T0 + SOURCE_DOWN_MS)).toEqual(h.snapshot(T0 + SOURCE_DOWN_MS));
    expect(back.isDown("nordstern", T0 + SOURCE_DOWN_MS)).toBe(true);
    const junk = new SourceHealth({ sushi: { buckets: "x" } as never, nordstern: { buckets: [{ at: "x" }], failsSinceOk: Number.NaN } as never });
    expect(Object.keys(junk.snapshot(T0))).toEqual(["nordstern"]);
    expect(junk.snapshot(T0).nordstern).toMatchObject({ ok: 0, error: 0, failsSinceOk: 0 });
  });
});
