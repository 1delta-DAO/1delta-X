# 21. Filler: a mined tx can be resolved as "replaced" on a flaky RPC

- **Status:** done (2026-12-31)
- **Layer:** backend
- **Package:** `packages/beta-filler` (`guard.ts`), runs in `filler-worker`
- **Severity:** medium — wrong fills log / P&L, early re-quote; no principal at risk
- **Source:** 2026-10-06 pre-merge audit of the working set (four review agents: contracts, modules+tooling, filler, book/app/sdk)
- **Opened:** 2026-10-06

## Problem

`readReceipt` ([guard.ts](../../packages/beta-filler/src/guard.ts)) maps every
error (429, 5xx, timeout) to "not mined". On the overdue path `resolvePending` reads
the mined nonce; if that read succeeds and is past ours while both receipt reads
failed (rate-limited public node, lagging backend), our own mined tx is resolved
`dropped` / `replaced: true`. Effects: a real fill logged as dropped; no own-fill hold,
so the order is re-quoted after the 30 s `onDropped` backoff; a real revert gets no
strike; a mined `redeem` never reaches `onRedeemMined`.

## Change

Declare "replaced" only on a definite not-found: `TransactionReceiptNotFoundError`
AND `getTransaction(hash)` not found — the same rule the drop path uses. Any other
error keeps the tx pending.

## Acceptance

- Test: nonce advanced + receipt read throws a 429 ⇒ stays pending; a later receipt
  settles it as filled.
- Existing replaced-nonce tests still pass.

## Resolution (2026-12-31)

`readReceipt` now tells a definite `TransactionReceiptNotFoundError` (`null`) from an
RPC error (`undefined`). When the mined nonce is past ours, `resolvePending` drops the
tx as `replaced` only if the re-read receipt is definitely missing AND `getTransaction`
says a definite not-found. Otherwise the tx stays pending. While the nonce is past ours
and the receipt read fails, it is also neither re-broadcast nor dropped by the 15 min
rule. Cost: one extra `getTransaction` when the nonce has passed and there is no receipt.

Tests:

- `beta-filler/test/rebroadcast.test.ts` "task 21: …": timeout / 429 / 5xx on the
  receipt reads, also past 15 min, then the receipt settles it; no receipt but the tx
  lookup fails or still finds the tx, then a late revert is a strike.
- `filler-worker/test/filler.test.ts` "our own mined tx behind a rate-limited receipt
  read …": the fills row ends as `filled`.
- The replaced-nonce tests pass unchanged. Their fakes threw a generic `Error` for a
  missing receipt; they now throw viem's `TransactionReceiptNotFoundError`, as the real
  client does.

Residual: a load-balanced RPC whose nonce read hits a current backend while the receipt
and tx reads both hit one that lags and has never seen the tx still gives two definite
not-founds, so our own mined tx can still resolve as replaced.

Takes effect with the next `filler-worker` deploy (not deployed here).
