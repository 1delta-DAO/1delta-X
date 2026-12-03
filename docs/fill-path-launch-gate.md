# Fill-path launch gate

**Rule.** A new fill path is not live until a ticket **placed the way a real user places it**
has filled through that path on mainnet. Unit tests, fork tests, a deployed contract and a
merged branch are each necessary, and none of them is sufficient. Until the gate below
passes, the path is described as "deployed, not live" everywhere: in task files, in docs and
in grant updates.

A "fill path" is a new solver contract, a new filler strategy, or a new route for an
existing strategy.

## Why this exists: the redeem solver (2026-12-01 → 12-03)

`RootstockInventorySolver` (task 32, Part 1) was specified with care. It had fork tests, an
audit suite and a written acceptance criterion: *"A USDRIF → USD₮0 order signed in the live
app fills through `executeFillAndRedeem`."* It went live on 2026-12-01 and filled nothing
for two days. Every cause below would have shown up in the first real ticket. None of them
was visible in any test we ran.

| # | What blocked it | Why tests missed it | Gate item |
| --- | --- | --- | --- |
| 1 | Deployed **unfunded** (no RBTC for MoC's fee, no USD₮0). Task 32 step A.6 "Fund it" stayed unchecked, and the deploy script defaulted `FUND_*` to 0. | Fork tests fund the contract in `setUp`. | B1, B2 |
| 2 | The EOA never **approved** the solver to borrow its RIF and USDRIF. | Tests mock the funder's allowance. | B3 |
| 3 | A filler rule (the spot reserve's `keep`, 3,200 RIF) was larger than the EOA's whole RIF balance (1,583). The solver could borrow 0. | Each rule was tested on its own; nobody ran them together at the live balances. | C2 |
| 4 | **Gasless makers excluded.** The app's default ticket is funded by an ERC-2612 permit, and the redeem solver's fill cannot run a permit. Most real tickets could never reach the path. | Test orders were approval-funded. Nobody asked "how does the app sign by default?" | A1 |
| 5 | **Our own spot inventory out-quoted it** on the same pair, paying out the same wallet's RIF. | Quotes were tested against a pinned set where redeem was cheapest. | A3 |
| 6 | **The price edge was assumed, not measured.** MoC's RIF price was 1.3 % under the pools on 12-02 and above them on 12-03. | No live quote probe at launch. | A4 |
| 7 | The contract can borrow RIF and USDRIF from the EOA, but **not USD₮0 or RBTC**. Funds split across holders, and only the owner key can withdraw. | A design gap: nobody wrote down who holds each payout token. | B4 |
| 8 | The acceptance criterion was **never executed**. Part 1 was merged and deployed with it open. | Process: "done" meant "code merged". | D |
| 9 | Alerts that already existed (`low:solver-RBTC`, `ALERT_MIN_RBTC`) fire constantly or go unread. | An alert that is always on is the same as none. | B5 |

## The gate

Fill in every item in the task file **before** the deploy, with the answer written out (not
just ticked). After the deploy, run D. Mark the task done only after D.

### A. Who can actually reach the path

1. **Funding modes.** For each way the app funds an order (approval, ERC-2612 permit,
   Permit3 strict mode, RBTC wrap), say whether the path fills it. If it doesn't, say what
   share of real tickets uses that mode (check the book) and how they will be served.
2. **Order shapes.** Pull, direct (delta-verify), native-out, exclusivity windows, partial
   fills. Which shapes does the app sign for this pair today?
3. **Competition.** List every strategy that quotes the same pair: route, spot, rail, redeem,
   and external fillers. For a typical ticket ($20, $70, $500) at **today's** prices, which
   one wins the quote? If it's not the new path, it won't fill, whatever the tests say.
4. **Economics.** The condition the path needs (for example "MoC's RIF price below the
   pool"), and today's measured value. State what happens to the quote when the condition
   flips.

### B. Money and keys

1. **Every balance the path pays from**: which address holds it (EOA or contract), the
   amount at launch, and who funds it.
2. **Every fee the path pays** (gas, MoC exec fee, permit relay): which balance pays it.
3. **Every approval** the path needs, its spender, and who sends it.
4. **Who can move funds out** of each contract (operator or owner key) and how: an admin
   page, a script, or a raw transaction.
5. **The alert for each balance above at zero**, and who receives it. An alert that is
   firing today does not count.

### C. Interaction with what is already live

1. Every existing rule that touches the same tokens or wallet (reserves, `keep`, bands,
   automatic rebalancing).
2. The path's capacity **at today's balances**, after those rules: the largest ticket it can
   fill right now. If it is 0 or below the typical ticket, stop.

### D. Live acceptance (after the deploy, before "done")

1. **Quote probe.** `POST /api/quote` for the app's **default** ticket on each pair the path
   serves, at two sizes, once with approval funding and once with permit funding. Record the
   `strategy` each one returns. The new path must win where section A says it should.
2. **One real fill.** Place the default ticket in the live app with a real wallet. Record
   the transaction, and check its logs show the path (for the redeem solver: the
   `RedemptionInitiated` / `MintInitiated` event).
3. **Fallbacks.** Confirm the path steps aside when its condition fails (paused, empty, price
   flipped) and the ticket still fills elsewhere.
4. Write the transaction hash, the date and the balances into the task file and the
   deployment doc. Only then mark the task done.

## Applying it now

The redeem solver is **deployed, not live** until D passes (see
[INVENTORY-POLICY §10–§11](../packages/beta-filler/INVENTORY-POLICY.md)). Open items
against this gate as of 2026-12-03:

- B1/B2: contract RBTC still 0; USD₮0 not funded (USD₮0-paying paths off by choice).
- B3: RIF and USDRIF approvals still 0.
- A1: permit-funded (gasless) tickets: the EOA now relays the maker's permit first, as spot
  does, and the redemption-backed fill follows on the next block. Built, not pushed.
- A3: `REDEEM_OVER_INVENTORY` (commit `0842c04`) lets redemptions win over our own spot
  inventory when they beat the DEX. Not pushed.
- B5: `ALERT_MIN_RBTC` (0.001) sits above the usual RBTC top-up.
- D: not run.
