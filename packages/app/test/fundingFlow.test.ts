/**
 * Funding without the wait (task 32 Part 2, lib/fundingFlow.ts): every call broadcast before
 * any receipt is awaited, one wait, one re-plan; a lagging node re-read, not re-prompted; a
 * rejected second prompt leaves only the missing step; the signature runs while it mines;
 * EIP-5792 wallets get one prompt (atomic or not) and anything else falls back.
 */
import { describe, expect, it } from "vitest";
import type { Hex } from "viem";

import type { Call } from "../src/lib/funding";
import {
  afterFunding,
  BatchUnsupportedError,
  fundThenSign,
  fundingSubmitter,
  PartialBroadcastError,
  runFundingFlow,
  sendBackToBack,
  walletBatchSupport,
  type Broadcast,
  type WalletRequest,
} from "../src/lib/fundingFlow";
import { IDLE, txLine, txReducer, type TxEvent, type TxState } from "../src/lib/txFlow";

const TOKEN = "0x542fDA317318eBF1d3DEAf76E0b632741A7e677d" as const;
const WRAP: Call = { to: TOKEN, data: "0xd0e30db0", value: 5n, label: "Wrap 0.000005" };
const APPROVE: Call = { to: TOKEN, data: "0x095ea7b3", label: "Approve to Settlement" };
const hashOf = (i: number) => (`0x${i.toString(16).padStart(64, "0")}`) as Hex;
const rejected = () => Object.assign(new Error("User rejected the request."), { code: 4001 });

function recorder() {
  let s: TxState = IDLE;
  const seen: string[] = [];
  const dispatch = (e: TxEvent) => {
    s = txReducer(s, e);
    seen.push(s.kind);
  };
  return { dispatch, get: () => s, seen };
}

/** A wallet + node: `send` broadcasts (logged), receipts resolve only when `mine()` is called. */
function chain(o: { reject?: number[] } = {}) {
  const log: string[] = [];
  const pending: Array<() => void> = [];
  let n = 0;
  return {
    log,
    mine: () => pending.splice(0).forEach((f) => f()),
    io: {
      send: async (c: Call) => {
        const i = n++;
        if (o.reject?.includes(i)) {
          log.push(`reject ${c.label}`);
          throw rejected();
        }
        log.push(`send ${c.label}`);
        return hashOf(i + 1);
      },
      wait: (h: Hex) =>
        new Promise<{ status: "success"; blockNumber: bigint }>((resolve) => {
          log.push(`wait ${h.slice(-1)}`);
          pending.push(() => resolve({ status: "success", blockNumber: 10n }));
        }),
      blockNumber: async () => 9n,
    },
  };
}

describe("back to back: no receipt wait between the wrap and the approve", () => {
  it("both are broadcast before any receipt is awaited; then each is awaited once, in order", async () => {
    const c = chain();
    const r = recorder();
    const b = await sendBackToBack(r.dispatch, [WRAP, APPROVE], c.io);
    expect(c.log).toEqual(["send Wrap 0.000005", "send Approve to Settlement"]); // no wait yet
    const done = b.wait();
    await Promise.resolve();
    c.mine();
    await new Promise((res) => setTimeout(res, 0));
    c.mine();
    await done;
    expect(c.log).toEqual(["send Wrap 0.000005", "send Approve to Settlement", "wait 1", "wait 2"]);
    expect(r.seen).toEqual(["wallet", "submitted", "wallet", "submitted", "confirming", "confirmed"]);
    expect(txLine(r.get())).toMatchObject({ step: "Step 2 of 2", tone: "confirmed", hash: hashOf(2) });
  });

  it("a rejected SECOND prompt: the wrap already broadcast is waited for, the error says which step", async () => {
    const c = chain({ reject: [1] });
    const r = recorder();
    const p = sendBackToBack(r.dispatch, [WRAP, APPROVE], c.io);
    await new Promise((res) => setTimeout(res, 0));
    c.mine(); // the wrap lands
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PartialBroadcastError);
    expect((e as PartialBroadcastError).index).toBe(1);
    expect(c.log).toEqual(["send Wrap 0.000005", "reject Approve to Settlement", "wait 1"]);
    expect(r.get()).toMatchObject({ kind: "rejected", label: "Approve to Settlement", step: 2, of: 2 });
  });

  it("a revert names the transaction that reverted", async () => {
    const r = recorder();
    const b = await sendBackToBack(r.dispatch, [WRAP, APPROVE], {
      send: async (c) => (c === WRAP ? hashOf(1) : hashOf(2)),
      wait: async (h) => ({ status: h === hashOf(1) ? "reverted" : "success" }),
    });
    await expect(b.wait()).rejects.toThrow(/reverted/);
    expect(r.get()).toMatchObject({ kind: "failed", label: "Wrap 0.000005", hash: hashOf(1) });
  });
});

/** A scripted flow: `plans` are what each re-read returns, `submit` records every round. */
function flow(plans: Call[][], o: { onBroadcast?: () => Promise<void>; submitFail?: unknown } = {}) {
  const rounds: Call[][] = [];
  const events: string[] = [];
  let reads = 0;
  const run = runFundingFlow({
    plan: async () => {
      events.push("plan");
      return plans[Math.min(reads++, plans.length - 1)]!;
    },
    submit: async (calls): Promise<Broadcast> => {
      if (o.submitFail) throw o.submitFail;
      rounds.push(calls);
      events.push(`broadcast ${calls.map((c) => c.label).join("+")}`);
      return { via: "sequential", wait: async () => void events.push("mined") };
    },
    ...(o.onBroadcast ? { onBroadcast: o.onBroadcast } : {}),
    settleRetries: 3,
    settleDelayMs: 0,
    sleep: async () => {},
    nativeSymbol: "RBTC",
  });
  return { run, rounds, events };
}

describe("one wait, one re-plan", () => {
  it("wrap + approve in one round, the plan empty after it: done, nothing re-prompted", async () => {
    const f = flow([[WRAP, APPROVE], []]);
    expect(await f.run).toEqual({ sent: 2, via: "sequential" });
    expect(f.rounds).toEqual([[WRAP, APPROVE]]);
  });

  it("a LAGGING node (still the pre-wrap balance for two reads): re-read, not re-prompted", async () => {
    const f = flow([[WRAP, APPROVE], [WRAP, APPROVE], [APPROVE], []]);
    await f.run;
    expect(f.rounds).toHaveLength(1);
    expect(f.events.filter((e) => e === "plan")).toHaveLength(4);
  });

  it("a step still missing after ~a block of re-reads is re-prompted ONCE, only that step", async () => {
    const f = flow([[WRAP, APPROVE], [APPROVE], [APPROVE], [APPROVE], [APPROVE], []]);
    await f.run;
    expect(f.rounds).toEqual([[WRAP, APPROVE], [APPROVE]]);
    // …and a second miss stops with the reason (a wrap that never shows up names the coin).
    const g = flow([[WRAP, APPROVE], [WRAP]]);
    await expect(g.run).rejects.toThrow(/RBTC wrapped, but the balance is still short/);
    expect(g.rounds).toEqual([[WRAP, APPROVE], [WRAP]]);
  });

  it("nothing to fund: no broadcast, no signature hook", async () => {
    let called = false;
    const f = flow([[]], { onBroadcast: async () => void (called = true) });
    expect(await f.run).toEqual({ sent: 0, via: null });
    expect(called).toBe(false);
  });

  it("a rejected first prompt rejects the flow and never asks for the signature", async () => {
    let called = false;
    const f = flow([[WRAP, APPROVE]], { submitFail: rejected(), onBroadcast: async () => void (called = true) });
    await expect(f.run).rejects.toMatchObject({ code: 4001 });
    expect(called).toBe(false);
  });
});

describe("sign while funding mines", () => {
  it("the signature hook runs right after the broadcast, before the receipts; a re-prompt waits for it", async () => {
    let release!: () => void;
    const signed = new Promise<void>((r) => (release = r));
    const order: string[] = [];
    const f = flow([[WRAP, APPROVE], [APPROVE], [APPROVE], [APPROVE], [APPROVE], []], {
      onBroadcast: async () => {
        order.push("sign asked");
        await signed;
        order.push("signed");
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(f.events).toEqual(["plan", "broadcast Wrap 0.000005+Approve to Settlement", "mined"]);
    expect(order).toEqual(["sign asked"]);
    // The re-plan and the re-prompt wait for the signature to finish.
    expect(f.rounds).toHaveLength(1);
    release();
    await f.run;
    expect(order).toEqual(["sign asked", "signed"]);
    expect(f.rounds).toEqual([[WRAP, APPROVE], [APPROVE]]);
  });
});

describe("fund, then sign while it mines, then post (App fundAndSign)", () => {
  /** A fund() that broadcasts, waits for `mined`, and resolves with `ok`; plus a signer that posts through afterFunding. */
  function scenario(o: { ok: boolean; broadcast?: boolean; hold?: () => Promise<boolean>; rejectSignature?: boolean }) {
    const log: string[] = [];
    let mine!: () => void;
    const mined = new Promise<void>((r) => (mine = r));
    const fund = async (opts: { onBroadcast: () => Promise<void> }) => {
      if (o.broadcast === false) {
        log.push("nothing to fund");
        return o.ok;
      }
      log.push("broadcast wrap+approve");
      // runFundingFlow: the signature and the receipts both settle before anything else.
      await Promise.all([opts.onBroadcast().then(() => log.push("funding flow released")), mined.then(() => log.push("last receipt"))]);
      return o.ok;
    };
    const posted: string[] = [];
    const signAndPost = async (gate?: Parameters<typeof afterFunding>[0]) => {
      try {
        if (o.rejectSignature) throw rejected();
        log.push(gate ? `signed (funding ${gate.fundedWei})` : "signed (funded already)");
        const ok = await afterFunding(gate, o.hold ?? (async () => false), (p) => log.push(`phase ${p}`));
        if (!ok) return void log.push("not posted");
        posted.push("order");
        log.push("posted");
      } catch {
        log.push("signature rejected");
      } finally {
        gate?.signed();
      }
    };
    const run = fundThenSign({ fund, signAndPost, fundedWei: 5n });
    return { log, mine, run, posted };
  }

  it("the signature is asked right after the broadcast, the post waits for the last receipt", async () => {
    const s = scenario({ ok: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(s.log).toEqual(["broadcast wrap+approve", "signed (funding 5)", "phase funding", "funding flow released"]);
    expect(s.posted).toEqual([]); // the book would refuse it: nothing fillable yet
    s.mine();
    await s.run;
    await new Promise((r) => setTimeout(r, 0));
    expect(s.log.slice(-2)).toEqual(["last receipt", "posted"]);
  });

  it("funding that did not complete HOLDS the order: posted once it is covered, dropped otherwise", async () => {
    const later = scenario({ ok: false, hold: async () => true });
    later.mine();
    await later.run;
    await new Promise((r) => setTimeout(r, 0));
    expect(later.log).toContain("phase held");
    expect(later.posted).toEqual(["order"]);
    const dropped = scenario({ ok: false });
    dropped.mine();
    await dropped.run;
    await new Promise((r) => setTimeout(r, 0));
    expect(dropped.log.slice(-2)).toEqual(["phase held", "not posted"]);
    expect(dropped.posted).toEqual([]);
  });

  it("a rejected signature still releases the funding flow (it lands; the maker signs later)", async () => {
    const s = scenario({ ok: true, rejectSignature: true });
    s.mine();
    await s.run;
    expect(s.log).toEqual(["broadcast wrap+approve", "signature rejected", "funding flow released", "last receipt"]);
  });

  it("nothing to fund: the ordinary signature, posted at once", async () => {
    const s = scenario({ ok: true, broadcast: false });
    await s.run;
    expect(s.log).toEqual(["nothing to fund", "signed (funded already)", "posted"]);
  });
});

describe("EIP-5792: one prompt where the wallet takes wallet_sendCalls", () => {
  const FROM = "0x00000000000000000000000000000000000000aa";

  /** A 5792 wallet stub: capabilities per chain, then sendCalls / getCallsStatus. */
  function wallet5792(o: { caps?: unknown; capsError?: unknown; send?: (p: unknown) => unknown; status?: unknown[] }) {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const statuses = [...(o.status ?? [])];
    const request: WalletRequest = async (a) => {
      calls.push(a);
      switch (a.method) {
        case "wallet_getCapabilities":
          if (o.capsError) throw o.capsError;
          return o.caps;
        case "wallet_sendCalls":
          return o.send ? o.send(a.params) : { id: "0xbatch" };
        case "wallet_getCallsStatus":
          return statuses.shift() ?? { status: 100 };
      }
      throw new Error(`unexpected ${a.method}`);
    };
    return { request, calls };
  }
  const confirmed = { status: 200, atomic: false, receipts: [{ status: "0x1", transactionHash: hashOf(7), blockNumber: "0x10" }, { status: "0x1", transactionHash: hashOf(8), blockNumber: "0x10" }] };
  const noSends = { send: async () => Promise.reject(new Error("must not send back to back")), wait: async () => ({ status: "success" as const }) };

  it("capabilities: listed for chain 30 (atomic or not, hex or decimal key, or 0x0) = yes; another chain or an error = no", async () => {
    expect(await walletBatchSupport(wallet5792({ caps: { "0x1e": { atomic: { status: "supported" } } } }).request, FROM, 30)).toBe(true);
    expect(await walletBatchSupport(wallet5792({ caps: { "0x1e": { atomic: { status: "unsupported" } } } }).request, FROM, 30)).toBe(true);
    expect(await walletBatchSupport(wallet5792({ caps: { "0x0": {} } }).request, FROM, 30)).toBe(true);
    expect(await walletBatchSupport(wallet5792({ caps: { "30": {} } }).request, FROM, 30)).toBe(true);
    expect(await walletBatchSupport(wallet5792({ caps: { "0x1": {} } }).request, FROM, 30)).toBe(false);
    expect(await walletBatchSupport(wallet5792({ capsError: Object.assign(new Error("Method not found"), { code: -32601 }) }).request, FROM, 30)).toBe(false);
  });

  it("ATOMIC wallet: wrap + approve go out as ONE wallet_sendCalls, tracked as one line until confirmed", async () => {
    const w = wallet5792({ caps: { "0x1e": { atomic: { status: "supported" } } }, status: [{ status: 100 }, confirmed] });
    const r = recorder();
    const submit = fundingSubmitter(r.dispatch, { io: noSends, request: w.request, from: FROM, chainId: 30, sleep: async () => {} });
    const b = await submit([WRAP, APPROVE], 1, 2);
    expect(b.via).toBe("batch");
    const sent = w.calls.find((c) => c.method === "wallet_sendCalls")!.params as Array<{ chainId: string; atomicRequired: boolean; calls: Array<{ to: string; value?: string }> }>;
    expect(sent[0]).toMatchObject({ chainId: "0x1e", atomicRequired: false, calls: [{ to: TOKEN, value: "0x5" }, { to: TOKEN }] });
    await b.wait();
    expect(r.get()).toMatchObject({ kind: "confirmed", label: "Wrap 0.000005 + Approve to Settlement", step: 1, of: 1, hash: hashOf(8), block: 16n });
  });

  it("NON-atomic wallet (v1 string id and status): the same one prompt", async () => {
    const w = wallet5792({ caps: { "0x1e": { atomic: { status: "unsupported" } } }, send: () => "batch-1", status: [{ status: "PENDING" }, { status: "CONFIRMED", receipts: [{ status: "0x1", transactionHash: hashOf(9) }] }] });
    const r = recorder();
    const b = await fundingSubmitter(r.dispatch, { io: noSends, request: w.request, from: FROM, chainId: 30, sleep: async () => {} })([WRAP, APPROVE], 1, 2);
    await b.wait();
    expect(r.get()).toMatchObject({ kind: "confirmed", hash: hashOf(9) });
  });

  it("UNSUPPORTED (no capabilities, or the wallet refuses the batch): back to back, for the rest of the flow", async () => {
    for (const w of [
      wallet5792({ capsError: new Error("Method not found") }),
      wallet5792({ caps: { "0x1e": {} }, send: () => Promise.reject(Object.assign(new Error("Unsupported chain"), { code: 5710 })) }),
    ]) {
      const c = chain();
      const r = recorder();
      const submit = fundingSubmitter(r.dispatch, { io: c.io, request: w.request, from: FROM, chainId: 30 });
      const b = await submit([WRAP, APPROVE], 1, 2);
      expect(b.via).toBe("sequential");
      expect(c.log).toEqual(["send Wrap 0.000005", "send Approve to Settlement"]);
      await submit([APPROVE, APPROVE], 3, 4);
      expect(w.calls.filter((x) => x.method === "wallet_sendCalls").length).toBeLessThanOrEqual(1);
    }
  });

  it("a single call never asks for a batch; a REJECTED batch is not re-sent back to back", async () => {
    const w = wallet5792({ caps: { "0x1e": {} }, send: () => Promise.reject(rejected()) });
    const c = chain();
    const r = recorder();
    const submit = fundingSubmitter(r.dispatch, { io: c.io, request: w.request, from: FROM, chainId: 30 });
    await submit([APPROVE], 1, 1);
    expect(w.calls).toHaveLength(0);
    await expect(submit([WRAP, APPROVE], 1, 2)).rejects.toMatchObject({ code: 4001 });
    expect(c.log).toEqual(["send Approve to Settlement"]);
    expect(r.get().kind).toBe("rejected");
  });

  it("a batch the wallet accepted but never submitted (status 400): wait() resolves so the re-plan resends it back to back", async () => {
    const w = wallet5792({ caps: { "0x1e": {} }, status: [{ status: 400 }] });
    const r = recorder();
    const submit = fundingSubmitter(r.dispatch, { io: chain().io, request: w.request, from: FROM, chainId: 30, sleep: async () => {} });
    const b = await submit([WRAP, APPROVE], 1, 2);
    await expect(b.wait()).resolves.toBeUndefined();
    const again = await submit([WRAP, APPROVE], 1, 2);
    expect(again.via).toBe("sequential");
    expect(new BatchUnsupportedError(new Error("x")).name).toBe("BatchUnsupportedError");
  });

  it("an on-chain revert in the batch fails the line", async () => {
    const w = wallet5792({ caps: { "0x1e": {} }, status: [{ status: 500, receipts: [{ status: "0x0", transactionHash: hashOf(3) }] }] });
    const r = recorder();
    const b = await fundingSubmitter(r.dispatch, { io: noSends, request: w.request, from: FROM, chainId: 30, sleep: async () => {} })([WRAP, APPROVE], 1, 2);
    await expect(b.wait()).rejects.toThrow(/reverted/);
    expect(r.get()).toMatchObject({ kind: "failed", hash: hashOf(3) });
  });
});
