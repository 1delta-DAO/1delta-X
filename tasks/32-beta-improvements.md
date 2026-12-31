# 32. Beta improvements: redemption-backed USDRIF fills, batched approvals, open gaps

- **Status:** Parts 1 and 2 done; two operator items of Part 3 are left (2026-12-31), neither needs code:
  [Part 3](#part-3-open-gaps-from-earlier-reviews) item 1 (post the allowances reply) and item 5 (decide the RIF float).
  Part 1's solver (v1, `0x8EbfD8ee…2743`) was deployed 2026-12-01 and retired 2026-12-03; redemption-backed
  fills run on v2, whose remaining launch check is in [task 34](34-redeem-solver-v2.md).
- **Layer:** contracts (deploy of an existing solver, no new Solidity planned) + filler + app + reporting
- **Package:** `packages/solvers` (`src/inventory/RootstockInventorySolver.sol`), `packages/beta-filler`, `packages/filler-worker`, `packages/app`, `packages/orderbook-worker`
- **Severity:** high (part 1); medium–low for the rest, per item
- **Opened:** 2026-11-25
- **Source:** grant thread t/929 (#1, #21, #25, #43); `docs/account-onboarding.md` (route 3);
  earlier reviews: amount-mismatch review 2026-10-19, beta caps 2026-10-22, aggregator
  routing and rail probes 2026-11-24/25

A collection of improvements and additions to the live Rootstock beta. Part 1 is the
largest: fill USDRIF sells through a redemption in the same transaction. Part 2 makes paying and
receiving RBTC one step on every path, without waiting extra blocks. Part 3 closes gaps found in earlier reviews. The parts
are independent and can ship separately.

## Part 1. Redeem USDRIF fills in the fill transaction

### Problem

Redemption-backed USDRIF fills (payout and MoC redemption in one transaction) are reported
separately from other routes, and reviewers (#43) asked for the tx list to mark them. Mint
side fills are reported separately too.

The live filler never redeems on its own:

- It is an EOA. It fills with `fillUpTo` from wallet inventory, so payout and redemption
  can never share a transaction (Rootstock has no EIP-7702).
- With the RIF band on (`SELL_RIF=1`, `BUY_RIF=1`), `Rebalancer.step()` runs nothing
  automatically. USDRIF from fills piles up until an operator runs `rebalance-rif`
  (`rebalance.ts` `step`, `railStep`). Even then it batches the USDRIF (`RAIL_USDRIF_BATCH`,
  `REDEEM_MIN_USDRIF`), so one redemption covers many fills.
- Small USDRIF tickets may go through a SPOT reserve or a DEX route, and those are not
  redemption-backed either.

`RootstockInventorySolver.executeFillAndRedeem` already fuses the two: it fills from its own
USDT0 and passes the whole USDRIF it receives to `redeemTP` in the same transaction, with
the exec fee paid from its RBTC float. It has fork tests and an audit suite, but it was
**never deployed**, and the filler has no strategy that calls it.

### A. Solver contract (deploy, no new logic planned)

1. [x] **Check ABI compatibility with the LIVE Settlement** `0xe6EDbb5c…ddf5` (b23ec90).
   `packages/core/src/settlement/{Base,Batch,Structs}.sol` changed on main after b23ec90.
   Confirm that `fill` / `fillWithCallback` / `CallbackMode.PreDeliveryTyped` and the packed
   `Order` layout the solver compiles against match the deployed bytecode. Fail → build the
   solver from b23ec90 + the solver commits.
   _Done: compatible. `git diff b23ec90 HEAD -- packages/core/src` = `Batch.sol` (matchSettle) + comments only; the solver has no commit since b23ec90; the live-fork suite fills through `fill` and `fillWithCallback(PreDeliveryTyped)` on the deployed bytecode._
2. [x] Fork e2e against the **live** addresses, pinned to a recent block
   (`FOUNDRY_PROFILE=solvers`, from root). Cover a `pull` USDRIF→USDT0 order as the app
   signs it today (market + limit) through `executeFillAndRedeem`. Assert: maker paid ≥ floor,
   `RedemptionInitiated` emitted in the same tx, the solver's USDRIF balance is 0 afterwards,
   and the queued op executes and delivers RIF to the solver.
   _Done: `packages/solvers/test/RootstockInventorySolverLive.fork.t.sol`, block 9,443,000, 7 tests (market, mid-decay, partial limit, direct, $1k cap, maxSpent bound, owner-only RIF withdraw)._
3. [x] Re-run `RootstockInventorySolverAudit.t.sol` and fix anything that drifted
   (MoC exec fee = `(execCost + 255,000) × basefee`; whole `msg.value` consumed; no refund
   when an op fails; execution floor 3 blocks; see memory `moc-usdrif-onchain-facts`).
   _Done: 65/65 (`RootstockInventorySolver.t.sol` + `…Audit.t.sol`), nothing drifted; the exec-fee formula and the consumed `msg.value` are asserted on the live fork._
4. [x] Deploy and verify on Rootstock (Blockscout, or the Sourcify workaround from the
   2026-10-09 deploy). Owner = the deployer; operator = `0xcafe…083a`.
   _Done 2026-12-01: `0x8EbfD8ee6736B5797D77b1B5B22EBe7B668e2743` (block 9,459,761), Sourcify exact match. Retired 2026-12-03 for v2 (task 34)._
5. [x] Configure; every limit fails closed until it is set:
   - `setFillRoute(USDT0, USDRIF, minRateWad)`, the floor on USDRIF received per USDT0 paid;
   - `setOutflowLimit(USDT0, …)` and `setMaxOutflowPerFill(USDT0, …)`, at most the $1k beta
     cap per fill;
   - `setupTokenApproval(USDT0)` (Settlement pull) and USDRIF → MoC core;
   - `setAggregator(SwapRouter02)` + `setSellRoute(RIF, USDT0, …)`, only if the solver's
     RIF is sold from the contract (see B.4).
   _Done with the deploy: `RootstockSolverSetup.configure` in `packages/solvers/script/DeployRootstockInventorySolver.s.sol` (`setupTokenApproval(USDT0)` is done by the constructor; no MoC approval is needed — each redemption `forceApprove`s its `qTP`; no sell route: option (a))._
6. [x] Fund it: a USDT0 float moved from the EOA, and an RBTC float for exec fees
   _Obsolete: v1 was deployed with this step open (`FUND_*` = 0) and filled nothing for two
   days, the reason the [fill-path launch gate](../docs/fill-path-launch-gate.md) exists. v2
   needs no float: it borrows from the operator EOA inside the fill._
   (≈ 0.0000089 RBTC per op at today's basefee, so a few hundred ops' worth is dust).
   _Script ready: `FUND_USDT0` / `FUND_RBTC_WEI` on the deploy script (default 0)._
7. [x] Add the address and config to `docs/deployment-rootstock-beta.md`.
   _Done: section "RootstockInventorySolver (task 32)"._

### B. Filler (`packages/beta-filler`, `packages/filler-worker`)

1. [x] New executor/strategy `redeem`, which sends `executeFillAndRedeem` from the operator
   EOA to the solver. `qACmin` = `rifForUsdrif` at the **`getPACtp`** price (not `peek()`;
   the two are 4.7% apart), minus the MoC fee and `REDEEM_SLIPPAGE_BPS`. `maxSpent` = the
   quoted payout.
   _Done: `packages/beta-filler/src/redeem.ts`; `REDEEM_SOLVER` unset = off (live unchanged). Tests: `test/redeem.test.ts`._
2. [x] **Routing priority for maker-sells-USDRIF-for-USDT0 orders**: `redeem` first, then
   the EOA inventory, SPOT and DEX routes only when `redeem` is unavailable (MoC paused or
   `mocRedeemBlocker` set, solver float short, outflow budget hit). Every fallback is logged
   with its reason, because the fill is not redemption-backed.
   _Done: dispatch order redeem → inventory → route; every pass is `not redemption-backed: <why>`, logged, and stamped on the fill that follows (`TxInfo.fallback`, fills `note`)._
3. [x] **Pricing = subsidised redemption.** Quote and fill at no worse for the maker than
   the best other route at the same block, and absorb the gap: the full per-fill exec fee +
   gas, with no pro-rata batching share (`rebalanceShare` no longer applies here).
   - Add `REDEMPTION_SUBSIDY_USD`, a total subsidy budget (start at $250; estimated cost
     of $10k of redemption-backed volume is $50–150). The filler stops subsidising once the budget is spent and
     reports it on `/health`.
   - Add `REDEEM_MIN_FILL_USD`, the smallest fill that is worth fusing (start at $5, so a
     $20 raffle ticket still counts).
   _Done: fill gate `paid ≤ min(best other route's gross at the block, par)`; quote ≥ the best other candidate's net (`redeemQuoteOut`); subsidy reserved at send, settled to the receipt (reverted gas counts). `REDEMPTION_SUBSIDY_USD` 250, `REDEEM_MIN_FILL_USD` 5 — code defaults, no wrangler var._
4. [x] **RIF from redemptions lands in the solver contract, not the EOA.** Decide and
   implement one of:
   - (a) the operator periodically `withdraw`s RIF to the EOA, where the RIF band and the
     RIF rail use it as inventory (no DEX sale; recommended);
   - (b) the solver `sell`s RIF → USDT0 via SwapRouter02, which costs the 0.3% pool fee
     plus slippage.

   Whichever is chosen, the RIF band's wallet value (`rifBand`) must count the solver's RIF
   and USDT0, or it will rebalance against the wrong totals.
   _Done: option (a). `POST /withdraw-solver-rif` / CLI `withdraw-solver-rif`. ⚠ The contract's `withdraw` is OWNER-only, so with owner = the deployer the filler returns the exact `cast send` for the owner instead of sending it. `walletMix` counts the solver's RIF + USD₮0 (`extRif` / `extUsdt0`); a band drain never mints more than the EOA's own RIF._
5. [x] Track pending MoC ops per contract: the solver's ops (from the `RedemptionInitiated`
   opId) are tracked separately from the EOA's `state.pendingOp`, so one does not block the
   other.
   _Done: `state.redeem.ops` from each receipt's `RedemptionInitiated`, dropped once `firstOperId()` passes; never touches `rebalance.pendingOp`._
6. [x] `/health` adds the solver's USDT0 / RBTC floats, pending opIds, subsidy spent, and the
   count + USDRIF volume of redemption-backed fills.
   _Done: `/health` → `redemption` (floats as last read by the monitor, no RPC on the public path), also in `/status`._
7. [x] Low-float alerts: USDT0 below one max fill, RBTC below 20 ops.
   _Done: monitor alerts `low:solver-USDT0` (< `maxOutflowPerFill`), `low:solver-RBTC` (< 20 × `getExecFee(4)`), `redeem:subsidy` (budget spent)._
8. [x] The total-fill cap (`TOTAL_FILL_CAP_USD`, $25k) counts every route. Watch that
   non-redemption volume does not exhaust it before $10k of redemption-backed volume; if
   needed, raise the cap in the thread first.
   _Done in code: every route's fill counts toward the cap (redeem fills are `kind: "fill"`), and `/health` → `redemption.notRedemptionBacked` shows the non-redemption USDRIF sell volume to watch. Raising the cap stays a thread decision._

### C. Reporting (redemption-backed tx list, #1 / #43)

1. [x] Export script built from chain data only (Settlement fill events + the solver's
   `RedemptionInitiated` + MoC `OperationExecuted` / `TPRedeemed`), not from our database.
   One row per fill: fill tx, maker, USDRIF in, USDT0 out, route
   (`redemption` / `mint` / `spot` / `dex` / `inventory-eoa`), MoC opId, execution tx, RIF
   received.
   _Done: `packages/beta-filler/e2e/redemption-report.ts` (logic `src/redemptionReport.ts`, tests `test/redemptionReport.test.ts`); route rule shared with the filler's fills log (`src/fillRoute.ts`, new `route` column). Logs via Blockscout getLogs (public node has no eth_getLogs) or `LOGS=rpc`. `mint` = a fill whose tx enqueues our own `mintTP` (none today); the mint SIDE (makers buying USDRIF) is a separate `side` + total._
2. [x] Exclusion list of our own addresses (deployer `0x00001d47…`, operator `0xcafe…083a`,
   team and test wallets). Those fills are listed but never counted.
   _Done: deployer `0x00001d4754680958E7f8fe42D60842Ebde4Cb30D`, operator, every solver, plus `EXCLUDE=` for team / test wallets (the list itself is still to be supplied)._
3. [x] Totals at the top: redemption-backed USDRIF volume, fill count, independent maker
   count, plus the mint side reported separately.
   _Done: redemption-backed USDRIF volume, fills, independent makers, RIF received; all counted sells by route; the mint side apart._
4. [x] Note in the report that the caps were published on 2026-10-22 and how fills before
   that date are treated.
   _Done 2026-11-25: the report's header line says it; fills before `COUNT_FROM` (default 2026-10-22) are listed, never counted._

### D. Rollout

- Work on a branch (`deploy-freeze-main`: main auto-deploys the live beta). Deploying the
  contract and switching the filler config are separate steps, each confirmed before it is
  done.
- First live test: one small USDRIF→USDT0 fill from a non-team wallet, followed until the
  MoC op executes. Then switch routing on.
- Reply to #43 with the solver address, the reporting format and the expected timeline.

## Part 2. RBTC / WRBTC without the wait: fewer blocks, fewer prompts

Users hold RBTC, and every block on Rootstock is ~30 s. The extra cost of a wrap or an
unwrap is minor; the WAIT and the extra prompts are the problem. Goal: paying with RBTC
and receiving RBTC each feel like one step, on every fill path.

### Problem

**Paying with RBTC** (`wallet/useAllowance.ts` `fund`): the app sends the wrap, waits for
its receipt, re-reads both balances, plans the approve, sends it, waits again, and only
then asks for the order signature. That is two blocks (~60 s or more) before the user can
even sign, and a node one block behind stops the flow with "wrapped, but the balance is
still short" (fixed by `ca87140`, which is only on branch `wrap-settle-retry`, not on
main).

**Receiving RBTC** works on one path only. RBTC receipts use the `NativeBalance` view,
which needs a DIRECT order to the solver (`quote.ts` forces `nativeOut` to direct), so an
RBTC receiver gets only our pool routes: no inventory or spot fill (the EOA fills pull
orders only; `spot.ts` refuses native-out) and no API route (Sushi, Nordstern and SwaptoX
fill pull orders only; the large-ticket pull leg of `auto` quotes skips `nativeOut`). The
user must then choose between the better WRBTC price plus a separate unwrap (another
prompt and another block) and the RBTC price.

Rootstock has no EIP-7702, so a wallet cannot make an EOA's wrap + approve atomic: an
EIP-5792 batch there saves prompts, not blocks. Blocks are saved by not waiting between
transactions and by delivering RBTC inside the fill.

### Change

1. [x] **Merge `ca87140`** after review (re-read the balance until the wallet's node
   catches up).
2. [x] **One block for wrap + approve.** The approve does not depend on the wrap's
   outcome: it approves the order's exact input, whatever the balance. Send the approve
   right after the wrap is broadcast, without waiting for its receipt; the nonces keep the
   order, so both usually land in the same block. Wait once, for the last receipt, then
   re-read and re-plan as today (a short balance still re-prompts only the missing step).
3. [x] **Sign while the funding transactions mine.** Ask for the order signature as soon as
   the funding transactions are broadcast. The book refuses an order with no fillable
   amount (`orderbook/src/verify.ts`: `fillableAmount > 0n`), so the app holds the signed
   order and posts it when the last funding receipt lands. The user's interactive part ends
   after the signature; the remaining wait is shown as "funding, then posting".
   (Alternative, larger: let the book admit an order whose funding tx is pending and
   re-check it for one or two blocks.)
4. [x] **One prompt where the wallet supports it.** Send multi-call funding plans (wrap +
   approve, the strict-mode Permit3 legs, revoke-all) as one EIP-5792 `wallet_sendCalls`
   request when `wallet_getCapabilities` lists it for chain 30, atomic or not; fall back to
   item 2's back-to-back sends otherwise. Track it with `wallet_getCallsStatus` as one tx
   line. This is route 3 of `docs/account-onboarding.md`; no contract, and the bespoke
   7702 / 7579 approver stays rejected (same doc).
5. [x] **RBTC out on every path, delivered in the fill** (no follow-up unwrap):
   - inventory and spot: the deployed, dormant `NativeUnwrapModule` (`0xB6107a1D…C735`)
     pull shape (WRBTC leg to the module + one MAKE item that unwraps to the maker),
     funded from the EOA's WRBTC float. Check that the EOA's `fillUpTo` path can fill such
     an item order, then set `NATIVE_UNWRAP` and let spot / inventory quote `nativeOut`;
   - API routes on pull: the same shape through the solver's item path, or keep pool routes
     for RBTC receipts and say so in the quote;
   - the quote names the delivery it priced, so the app never has to offer "receive WRBTC,
     then unwrap".
6. [x] Tests: the funding sequence (wrap + approve without an intermediate wait, lagging
   node, rejection of the second prompt, a 5792 wallet stub) and an RBTC receipt per fill
   path on a fork.

**Done (2026-11-25, branch `beta-improvements`):**

- 1–4: `ca87140` cherry-picked; `packages/app/src/lib/fundingFlow.ts` (back-to-back
  broadcast, one wait, one re-plan with ~a block of re-reads, one re-prompt of what is
  still missing; EIP-5792 `wallet_sendCalls` with fallback; `fundThenSign` /
  `afterFunding`), wired in `wallet/useAllowance.ts` and `App.tsx` `fundAndSign`. The
  funding button goes on to the signature whenever only funding stands in the way; the
  order shows "Signed · funding confirms, then the order is posted…", and funding that does
  not complete holds the signed order ("not posted yet: finish the funding step above")
  until it is covered (market tickets ~90 s, others until a minute before expiry). 5792
  batches carry no gas price (the wallet picks it).
- 5: VERIFIED on a fork that the EOA's `fillUpTo` fills the NativeUnwrapModule shape
  (`e2e/spot-fork.sh NATIVE_OUT=1`, sell and `SIDE=buy`, live Settlement + live module:
  exact RBTC to the maker in the fill, module empty; estimate 203.7k vs 171.2k WRBTC).
  Spot now classifies, quotes (`SPOT_NATIVE_GAS` 35k, code default; no wrangler var) and
  fills it; `nativeOut` quotes keep their delivery (`direct` = NativeBalance via the route,
  `pull` = the unwrap item via spot, `auto` = both) and name the shape (`nativeShape`); the
  app asks `auto` where both can be signed and signs what was priced. Inventory directions
  never pay WRBTC, so spot is the inventory path. API routes: the solver's item path cannot
  run the pre-funded MAKE on the live Settlement (matchSettle refuses it, PostInputs refuses
  items), so RBTC receipts stay on the pool routes and a large `auto` RBTC quote carries
  `nativeNote: "api-routes-wrbtc-only"`, shown in the form.
- Open risk: an `unwrap` order is fillable by spot alone (the route refuses the shape), so
  a reserve emptied between quote and fill leaves it resting to expiry; spot quotes it only
  while the reserve covers the ticket.

## Part 3. Open gaps from earlier reviews

Each item stands alone; check that it is still open before starting it.

1. [ ] **"Time-bounded allowances" (thread #3 / #21 / #25): answer in the thread, no
   expiry mechanism.** An ERC-20 approval cannot expire. The only expiry on offer is the
   Permit3 grant's, and it buys nothing before the audit: the maker's standing ERC-20
   approval to Permit3 carries the same pre-audit risk as a direct approval to
   Settlement, since both contracts are unaudited. So we treat direct approval and the
   Permit3 grant as equivalent and keep direct funding as the default. What actually
   limits exposure, and what to state in the thread instead:
   - approvals are EXACT to the order's input, and a fill consumes them;
   - ERC-2612 tokens (USD₮0, USDC.e) use the gasless permit: nothing stands on-chain
     before the fill, and an unfilled order's permit lapses at its deadline;
   - only an order the maker signed can spend a direct approval;
   - the app shows any leftover allowance with a one-click revoke, and the $1k beta caps
     bound what can be approved per order and per wallet.
   Optional follow-up: offer a revoke of leftover allowances once the order behind them
   has expired or filled, as one batched prompt (Part 2).
   Status 2026-11-25: reply drafted in `docs/local/thread-reply-allowances.md` (gitignored);
   tick once it is posted. No code.
   Status 2026-12-31: that file is not in this checkout, and nothing here records a post.
2. [x] **Per-wallet open-order cap is enforced only in the app** (beta caps, 2026-10-22).
   An order posted straight to the orderbook skips `lib/betaCap.ts`. Enforce the $1k
   per-order and per-wallet-open cap in `packages/orderbook-worker` on announce, from the
   orders it already holds.
3. [x] **Quoted pull orders carry no priority window** (2026-11-25). Since large `auto`
   quotes may price the route on PULL (`ROUTE_AUTO_PULL_USD`), the app signs those as
   plain pull (`App.tsx`: `solver: zeroAddress`, no exclusivity), so another filler can
   take the order at the signed price and keep the route's margin. Name our solver with the
   market's window when the quote's `strategy` is `route`; keep plain pull for `inventory`
   quotes (the EOA fills those and would be locked out by a window naming the solver).
4. [x] **Live-decay patch gated on the wall clock** (amount-mismatch review 2026-10-19).
   `routeFiller.ts` decides `patchesLiveOutput` from `Date.now()`, while the preview is
   priced at the latest block (~30 s behind). In the last block of a direct Dutch SELL the
   plan goes non-live and the filler overpays by up to one block of decay (0.64 USD₮0 on a
   900 ticket), once per order. Gate on the preview block's timestamp.
5. [ ] **RIF rail float is below the size where the rail wins** (rail probe 2026-11-25).
   The rail beats every swap on RIF buys from ~$500–1k (+0.6 % at $1k, +2.8 % at $10k) and
   on sells from ~$2.5k, but the EOA held ~1,583 RIF (~$76), so large RIF buys quote
   through swaps. Decide the float (≈ 20k RIF covers the $1k ticket cap), or the relayed
   redemption flow (no float, ~30 s settlement).
   Status 2026-11-25: open, an operator funding decision (no code).
   Status 2026-12-31: still open; the EOA holds ~8,718 RIF against the ≈ 20k above.
6. [x] **API route sources fail silently.** Nordstern answered HTTP 502 for a whole day
   (2026-11-24/25) and nothing alerted; quotes just lost the source. Count per-source
   successes, timeouts and errors, expose them on `/health`, and alert when a source has
   failed every call for an hour.

## Acceptance

Part 1:


- A USDRIF→USDT0 order signed in the live app fills through `executeFillAndRedeem`. The
  fill tx contains the `redeemTP` enqueue, the solver holds 0 USDRIF afterwards, and the
  op executes within the normal ~3–6 blocks.
- With MoC paused or the float short, the order still fills through another route, and the
  fill is marked non-counting in the log and in the export.
- The maker's price is never worse than the best other route at the same block (filler
  test with a pinned quote set).
- The export script reproduces the counted totals from chain data alone, and its route
  column agrees with the filler's own log on every fill.
- The subsidy budget stops subsidised redemption once spent, and `/health` shows it.

Part 2:

- Paying with RBTC: wrap + approve land in one block where the node allows it, the user
  signs while they mine, and the order is posted on the last receipt with no further prompt.
- A lagging node or a rejected second prompt leaves the form offering only the missing step.
- An RBTC receiver is quoted and filled by every path that serves the same ticket in WRBTC
  (or the quote says why not), and the RBTC arrives in the fill transaction.

Part 3: each item's own fix lands with a test, or the item is closed with the reason it no
longer applies.
