# 22. Filler: a send error is rolled back on one immediate "not found"

- **Status:** done (2026-12-31)
- **Layer:** backend
- **Package:** `packages/beta-filler` (`guard.ts`)
- **Severity:** low — budget under-count, possible nonce collision
- **Source:** 2026-10-06 pre-merge audit of the working set (four review agents: contracts, modules+tooling, filler, book/app/sdk)
- **Opened:** 2026-10-06

## Problem

After `sendRawTransaction` throws ([guard.ts](../../packages/beta-filler/src/guard.ts) `broadcast`),
a single `getTransaction` returning not-found undoes the gas charge, the budget
reservation and the pending record. A proxy that times out after relaying, or a
check that lands on a backend that has not seen the tx yet, leaves a tx that mines
uncounted; the next tick may sign another tx at the same nonce (the loser then
resolves via task 21).

## Change

Keep the pending record (and charges) on a send error unless the error is a
definite rejection (nonce too low, insufficient funds, invalid tx); let the normal
re-broadcast / drop path resolve it.

## Acceptance

- Test: send throws a timeout, tx later mines ⇒ charged once, recorded as filled.

## Resolution (2026-12-31)

`broadcast` undoes the gas charge, the reservation and the pending record only when the
send error is the node's own rejection (`isDefiniteRejection`) AND `getTransaction` says
a definite not-found. The lookup stays as a second condition because a rejection can come
from a later endpoint of the fallback walk after an earlier one relayed the tx. Every
other send error keeps the tx pending and charged; `resolvePending` settles, re-broadcasts
or drops it.

Rejections are matched by message: RSKj's validator texts (read from the rskj source) plus
the geth / anvil wordings. RSKj's pool rejections share code -32010 with "pending
transaction with same hash already exists", so the code cannot decide.

Tests:

- `beta-filler/test/engine.test.ts` "a send that times out after relaying …": the
  acceptance case through the engine (one tx, charged once, logged as filled).
- `beta-filler/test/rebroadcast.test.ts` "task 22: …": the same on the guard with a budget
  reservation and a refused second send; 503 / 429 / internal error / already known stay
  pending; each rejection text undoes everything; a rejected tx the node knows stays pending.

Residual:

- A rejection whose text is not in the list is treated as unknown: every send waits until
  the re-broadcast is accepted or the 15 min drop rule frees it, and the charges stay for
  the hour. The re-broadcast log line shows the node's message.
- "nonce too low" can also mean our own tx was relayed and mined before a fallback endpoint
  answered. If the lookup then hits a backend that lags, the mined tx is still uncounted.

Takes effect with the next `filler-worker` deploy (not deployed here).
