# 33. Gasless on-chain cancel: `cancelOrdersWithSig`

- **Status:** in progress. Phases 0–4 and 7 and the library half of phase 5 are merged into `next-settlement`
  (`c554996`, 2026-12-23), not into `main`; the workers, the filler wiring and the app (phases 5–6) are open.
  See [Progress](#progress-2026-12-03).
  Planned for the audited Settlement deployment
- **Layer:** contracts (core: Settlement) + SDK + filler/relay + orderbook + app
- **Package:** `packages/core` (`src/settlement/NonceManager.sol`, `Signatures.sol`), `packages/sdk`, `packages/filler-worker`, `packages/orderbook`, `packages/app`
- **Severity:** feature (user control on the gasless path); must be in the audit scope
- **Opened:** 2026-12-03
- **Source:** community question on the grant thread (order lifecycle for users who enter
  Rootstock without rBTC); internal discussion 2026-12-03

## Problem

A maker who entered gaslessly (ERC-2612 permit funding, relayed by the filler) holds no
rBTC, so of the five cancellation granularities in [`docs/soft-cancel.md`](../docs/soft-cancel.md)
they can use only the **signed soft cancel**. That one is advisory: it evicts the order
from books, but the signed order stays fillable on-chain until it expires, by anyone who
holds it.

Every binding cancel checks `msg.sender`:

| entry | binds | who may call |
| --- | --- | --- |
| `cancelOrder(order)` | one order, by hash | `order.maker` (`_callerOrderHash`) |
| `cancelOrders(nonces[])` | orders carrying those nonces | the maker (`msg.sender`'s bitmap) |
| `invalidateNonceWord`, `rollbackNonces` | 256 nonces / everything below a floor | the maker |

The gasless alternative that needs no contract change, a relayed ERC-2612
`permit(Settlement, 0)`, is binding but **per token, not per order**: Settlement's
allowance is one shared amount, so revoking it kills every other open order paying in
that token. No allowance arithmetic can isolate one order (a smaller re-permit still
funds the order meant to die). Only a hash or nonce cancel stops exactly one order.

Checked 2026-12-03: no branch (all 96 local refs, `.sol`/`.md`/`.ts`) has a design or
code for a signature-authorized on-chain cancel. The structural template exists:
`Signatures.setOrderSignerWithSig` (relayed EIP-712 permit, deadline, shared verifier,
maker-only).

## Constraints

- **Size.** Settlement is **24,571 / 24,576 B** (clean `make size-check`, 2026-12-03;
  wipe `out/core-deploy` first, see the size-measurement memory rule). The feature must
  be paid for by a size pass first.
- **The live beta Settlement is immutable.** This ships with the next (audited)
  Settlement deployment, never as a beta patch. Work stays off `main` (main auto-deploys
  the beta app).
- **No hot-path cost.** The fill path must not change; the golden order hash and
  `.gas-snapshot` fill rows must stay identical.
- No delegatecall / facets / external-library splits, no transient storage (standing
  project rules).

## Design

### Recommended: nonce-based, new typehash

```solidity
/// EIP-712, Settlement domain
CancelOrders(address maker,uint256[] nonces,uint256 deadline)

function cancelOrdersWithSig(address maker, uint256[] calldata nonces, uint256 deadline, bytes calldata sig) external;
```

Body, mirroring `setOrderSignerWithSig`:

1. `if (block.timestamp > deadline) revert CancelPermitExpired();`
2. `digest = _hashTypedData(keccak256(abi.encode(CANCEL_ORDERS_TYPEHASH, maker, keccak256(abi.encodePacked(nonces)), deadline)))`
   (EIP-712 array encoding: hash of the packed 32-byte elements; hand-roll it with
   `calldatacopy` + `keccak256` if the compiler's version is bigger).
3. `SignatureVerification.verify(sig, digest, maker)`: EOA and EIP-1271 / 7702, **maker
   only**, the same no-delegate rule as nominations (v1; see open questions).
4. `_cancelNonce(maker, n)` for each nonce, then `emit OrdersCancelled(maker, nonces)`,
   the event the app, lens and book `ChainWatcher` already handle.

Why nonce-based rather than per hash:

- **Grief-proof by construction.** The nonce bitmap is keyed by maker, so a signature can
  only ever cancel the signer's own coordinates. A hash cancel writes the global
  `filled[hash]`; without the `Order` in calldata to prove `order.maker == maker`, an
  attacker could sign `[victimHash]` with their own key and cancel someone else's order.
  The orderbook guards against the same thing off-chain (`evictableHashes`).
- **Smallest code.** It takes a `uint256[]`, not an `Order[]`. Decoding and re-hashing
  `Order` calldata is the expensive part of a per-hash variant.
- **It matches what the app already does.** The app's hard cancel is
  `cancelOrders(nonces)` (`App.tsx` `hardCancel`), and the app gives every order its own
  nonce bit, TWAP slices included (`lib/nonces.ts`). So a nonce cancel is a per-order
  cancel in practice.
- **Idempotent.** A replay re-sets set bits, so it needs no nonce of its own.

**Rule that comes with it: the deadline is mandatory and short.** The app's allocator
re-uses the lowest bit that is clear on-chain and not carried by an open order, so the
nonce of an order that expired unfilled can come back on a new order. An unrelayed cancel
for that nonce would then be a latent, third-party-triggerable kill switch on the new
order (the same failure the `SIGNER_NONCE_NS` namespace fixed for nominations). The SDK
sets `deadline = max(expiry of the targeted orders)`. Past that, the old order is dead
anyway and the cancel can no longer be relayed. Document it in `NonceManager` next to
the namespace note.

Reserved-half nonces (bit 255): allow them. A maker-signed cancel of a nomination
coordinate is the maker's own intent, exactly as with `cancelOrders([n | NS])`.

### Alternative: make the existing `SoftCancel` binding

`cancelWithSoftCancel(SoftCancel c, Order calldata order, uint256 index, bytes sig)`:
verify the soft-cancel signature over `c`, require `order.maker == c.maker` and
`order.hash() == c.orderHashes[index]`, write the `filled[hash]` sentinel, emit
`OrderCancelledByHash`. One signature would do both the book eviction and the on-chain
cancel. Downsides: the `Order` calldata decode (bigger), one call per order, every soft
cancel ever signed under the new domain becomes on-chain-relayable (a semantic upgrade of
a message users were told is advisory), and it needs checking against fill-once orders
(those consume the nonce, not `filled[hash]`). **Measure both in phase 1; pick nonce-based
unless the SoftCancel variant is within ~100 B.**

### One signature in the app either way

With the nonce variant, the book can accept the signed `CancelOrders` message as an
eviction instruction. It verifies like a soft cancel, then maps `(maker, nonce)` to that
maker's orders. So one signature gives instant eviction plus the relayed on-chain
cancel, and the separate soft-cancel signature is not needed on this path.

## Plan

### Phase 0: measure (no commits to core yet)
- Clean `make size-check` baseline on the branch (record it).
- Prototype both variants; record the runtime delta of each (clean build each time).
  This gives the size budget the pass must free (expected ~250–500 B; the number decides).

### Phase 1: size pass to fund it
- One change at a time, clean measure each (method from the 2026-08 gas pass memory).
- Look first where earlier wins came from: hand-rolled encode/decode round-trips at
  internal call sites, duplicated ABI encoders, inlined library internals per call site,
  error/selector consolidation, compiler levers (`runs`, via-IR settings) before code
  restructuring.
- Target: feature cost + ≥ 100 B margin. Gate: `make size-check` passes, golden hash and
  hot-path gas rows unchanged (`make gas-check`).

### Phase 2: contract
- `cancelOrdersWithSig` in `NonceManager` (or `Signatures`, next to
  `setOrderSignerWithSig`, if that shares more code), typehash constant, `CancelPermitExpired`
  error (or reuse `SignerPermitExpired` if the size budget is tight and the name stays
  honest).
- NatSpec: maker-only, idempotent, the deadline/nonce-reuse rule, relayer front-run note
  (a relayer can fill before relaying; the fill is at the maker's signed terms).

### Phase 3: tests (core)
- Unit: EOA; EIP-1271 contract maker; wrong signer reverts; an attacker's signature cannot
  touch another maker's nonces; expired deadline; replay is a no-op; partially filled
  order becomes unfillable; fill-once order; event shape; reserved-half nonce.
- Fuzz: random nonce sets, the cancelled set equals the signed set.
- Invariant walk (`packages/core/test/invariants`): add a `doCancelWithSig` action next
  to the existing cancel actions.
- `make test-deployed` (via-IR bytecode suite), `make gas-check`, `make size-check`.

### Phase 4: SDK
- `CANCEL_ORDERS_TYPESTRING`, `buildCancelOrders(maker, nonces, deadline)`,
  `signCancelOrders`, `encodeCancelOrdersWithSig`; default `deadline` = max order expiry.
- Shape-pinning test against the contract typehash (same pattern as the packed-order sync).
- Lens: nothing new (it already reads the nonce bitmap); confirm parity tests.

### Phase 5: relay + book
- Book: accept signed `CancelOrders` (verifier mirrors `CancelVerifier`, maker-only),
  evict that maker's orders carrying those nonces, tombstone like a soft cancel.
- Relayer (filler worker): `POST /cancels/onchain` (or reuse `/cancels` with a kind).
  Verify off-chain first, submit `cancelOrdersWithSig`, sponsor the gas (~50k gas, a
  fraction of a cent on Rootstock), rate-limit per maker and per IP, skip nonces already
  dead.
- **Relayer ordering rule:** once a signed cancel is received, the filler must not fill
  any order it covers, even before the cancel lands. Enforce it in the filler's intake,
  not as a policy note.
- Publish the signed cancel on the book's stream so any third party can relay it; the
  operator is never the only path.

### Phase 6: app
- One "Cancel" action for gasless makers: sign `CancelOrders` → book evicts → relayer
  submits → row moves "cancel pending on-chain" → "cancelled on-chain" on the
  `OrdersCancelled` event.
- Makers with rBTC keep the direct `cancelOrders` transaction (no relayer trust).
- Copy (no em dashes): what each of soft cancel / on-chain cancel / revoke does; that a
  relayed cancel can be beaten by a fill at the user's own signed terms.
- The gasless **revoke** (relayed `permit(Settlement, 0)`) is a separate, smaller item
  that needs no contract change and can ship on the beta first.

### Phase 7: docs + audit scope
- `docs/soft-cancel.md`: add the row (one order or set, by nonce, free for the maker,
  binding, relayed) and the deadline rule.
- `FEATURES.md`, the SDK README, `docs/reference-audits.md` crosswalk entry (relayed
  permit class), and list the function explicitly in the audit scope.

## Acceptance

- `cancelOrdersWithSig` deployed in the audited Settlement; `make size-check` passes with
  ≥ 100 B margin; golden order hash and fill gas rows unchanged.
- An attacker-signed cancel cannot change another maker's bitmap (test).
- A maker with zero rBTC cancels one of two open orders in the same token from the app;
  the other order still fills; the cancelled one reverts `NonceCancelled` on fill.
- The filler refuses to fill an order covered by a received signed cancel.

## Open questions

1. Delegates: should a nominated session key be able to sign an on-chain cancel? (The
   soft-cancel verifier accepts delegates; v1 here is maker-only for size and the
   no-re-delegation rule.)
2. Should the relayer charge for gas (e.g. a USD₮0 fee leg)? Proposed: no. Sponsoring
   ~50k gas is cheaper than the code to collect it.
3. Variant pick after the phase-0 measurement (nonce vs SoftCancel).

## Progress (2026-12-03)

Built on branch `cancel-with-sig`, merged into `next-settlement` on 2026-12-23. Nothing here touches the live beta.

### Measured (phase 0), clean `core-deploy` builds

| variant | Settlement | free |
| --- | --- | --- |
| baseline (main) | 24,571 | 5 |
| + nonce variant, inline verify, own error | 24,841 | −265 |
| + shared `_verifyPermit` gate and shared error | 24,828 | −252 |
| + cancel struct hash in assembly | 24,797 | −221 |
| + nomination struct hash in assembly | 24,763 | −187 |
| + unchecked nonce load, `revokeOrderApproval` storage pointer | 24,752 | −176 |
| + **4-arg `batchFill` removed** | **24,329** | **247** |
| by-hash alternative (binding `SoftCancel`) instead, same tree | 24,475 | 101 |

Open question 3 is answered: nonce-based. The `SoftCancel` variant is 146 B larger.

Measured and not taken: `optimizer_runs = 1` (−19 B), merging the two verify sites in
`_verifySignature` (+16 B), dropping the external `isNonceCancelled` (−60 B, breaks the
SDK and lens), dropping the 6-arg `fillWithCallback` (−272 B, the solvers use the
8-arg form, so this is the next lever if one is needed).

### Decision that needs a sign-off: the size pass is an ABI removal

Cold-code and compiler levers gave 76 B. The feature costs 221 B and the target was
100 B of margin, so the rest came from deleting the 4-arg `batchFill` overload (423 B).
Callers pass two aligned arrays (zeros and empty blobs) to the 6-arg form, which the
live beta Settlement also has. No production code called the 4-arg form; the SDK's
`encodeBatchFill` keeps its signature and always encodes the 6-arg form.

This is the lever [`docs/fill-ordering-capital-plan.md`](../docs/fill-ordering-capital-plan.md)
had measured for the third callback mode. It is now spent.

If the overload must stay: restore it and remove the 6-arg `fillWithCallback` plus the
external `isNonceCancelled` instead (about 156 B free).

### Gas

The fill path is not changed. Under the legacy profile that `make gas-check` uses,
adding one selector and removing another moved the dispatcher, so fill rows moved by
−1 to +22 gas (`test_plain_swap_full` +1, `fillUpTo` +17, callbacks +14 to +22).
`batchFill` rows are +2.5k to +4.1k because the tests now pass the two extra arrays.
`.gas-snapshot` was regenerated (it was also stale on main: it listed tests that no
longer exist).

### Done

- **Contract.** `Signatures.cancelOrdersWithSig`, `_verifyPermit` (one gate for both
  relayed permits), `NonceManager._cancelNonces`, `PermitExpired` (renamed from
  `SignerPermitExpired`).
- **Core tests.** `CancelOrdersWithSig.t.sol` (16, including the fuzz and the
  nonce-reuse case), `doCancelWithSig` in the invariant walk with a forged half, the
  `cancelSig` vector in `EncodingGolden.t.sol`.
- **SDK.** `cancelsig.ts` (`buildCancelOrders` enforces the deadline rule and caps it
  at one hour), JSON helpers, ABI entry, tests, the shared golden vector.
- **Orderbook library.** `SignerResolver` (the two signer rules, once),
  `OnchainCancelVerifier`, `Book.ingestOnchainCancel` / `isNonceCancelPending` /
  `relayableCancels`, the `CancelOrders` wire message, topic and stream kind, client
  methods.
- **Docs.** `docs/soft-cancel.md`, `FEATURES.md`, SDK README, ledger entry F33.

### Open

- **`orderbook-worker`** (the live book, its own SQLite state machine): `POST` and
  `GET /cancels/onchain`, an `onchain_cancels` table, the admission block, pruning on
  the cancel events. Gate it on a deployment flag: the beta Settlement has no
  `cancelOrdersWithSig`.
- **`orderbook-server`** (demo backend): the same route over `Book`.
- **Filler** (`beta-filler` engine + `filler-worker`): read the book's relay feed each
  tick, drop covered orders at intake before anything else, submit
  `cancelOrdersWithSig`, per-maker rate limit, skip nonces already dead.
- **App**: the one-button flow, the row states, copy in both languages, and the
  allocator rule (a nonce is burned from the moment its cancel is signed).
- **Open question 1** (delegates) stays as proposed: maker only.
