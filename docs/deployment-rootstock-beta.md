# Rootstock (chain 30) pre-audit beta deployment

Deployed 2026-10-09 from commit `b23ec90e5188d8a0f3f04b8e698d3d35398db37b` (clean tree),
deployer `0x00001d4754680958E7f8fe42D60842Ebde4Cb30D`, gas price 23,696,000 wei
(the block `minimumGasPrice`). Pre-audit: these addresses are NOT the audited rollout's.

## Core (CREATE2 via the shared deploy factory, `make deploy-core`, profile `core-deploy`)

- Salt preimage: `pre_audit_deployment_b23ec90e5188d8a0f3f04b8e698d3d35398db37b`
- `CORE_SALT` = keccak256(preimage) = `0x90ed0c47b686da6a02ccb92eef150e9e79c14acf9156e8fd6d2e5c6feed04498`

| contract | address | init-code hash |
| --- | --- | --- |
| Permit3 | `0xabaefb5ae495Dcbce40d1e057346f31A500668a8` | `0x670d5f8442a88fcb0710d2a59c324965a3cc7f90f1f739c1d5520c604d42b6df` |
| Settlement | `0xe6EDbb5c49Fb4CFb313476e3B78E274D3584ddf5` | `0x70c119ce23bedb327e433e969997b77d59eec491b2a90922bb7b69d3b2697dcf` |
| SettlementLens | `0xF9e905EdCC376FDaBF62Ca0966624611721C5206` | `0x65bf396fbe9a0949c9a84bb0e4a39e0e7920823009dce836117fcc9278f35db9` |
| SolverCallbackExecutor (Settlement's CREATE child) | `0x9685D6c5e9934C667680444429B9922D9C598bA0` | — |
| SettlementLensChecks (the lens's CREATE child) | `0x70f88812a449D35F5A42908cB7268A472b9c90B6` | — |

## AggregatorFillSolver (plain CREATE, deployer nonce 3, `make deploy-aggregator-fill`, profile `solvers-deploy`)

| contract | address | constructor |
| --- | --- | --- |
| AggregatorFillSolver | `0x33ccAcb24DA5c7f335819Da877FC03E4bf62E287` | settlement = Settlement, operators = [`0xcafe35944e3195d59b4a354Ea23D60a0445c083a`], policy = (maker 0, protocol 0, recipient 0x0) |
| RouteSandbox (the solver's child) | `0xdadE4B0F9dEa9f2CC371E07f76653971b2c62C04` | (Settlement, Permit3, SolverCallbackExecutor); owner = the solver |

## AggregatorFillSolver v2 (2026-10-12, commit 5388a6f) — LIVE (the filler still drives it; superseded by v3 below once the filler switches)

Direct Uniswap-v3-style pool routes + ERC-2612 permits + gas pass (see packages/solvers
README). Plain CREATE from the same deployer (nonce 4), profile `solvers-deploy` (via-IR,
runs 1,000,000, Cancun), tx `0x3708f6ca34056e4de0ad362a7c269ccad2cab03e55d1864b994e388b780bd8b2`
(block 9,318,298, 5,102,404 gas at 23,696,000 wei = 0.000120907 RBTC).

| contract | address | constructor |
| --- | --- | --- |
| AggregatorFillSolver | `0x48dbdC43507767BD51ec0AF2cb9bfa5E35B332F1` | settlement = Settlement, operators = [`0xcafe35944e3195d59b4a354Ea23D60a0445c083a`], policy = (0, 0, 0x0), venues = [Oku `0xaF37EC98A00FD63689CF3060BF3B6784E00caD82`, Sushi v3 `0x46B3fDF7b5CDe91Ac049936bF0bDb12c5d22202e`] (init code hash `0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54`) |
| RouteSandbox (child) | `0xda2Db66B3Ae47a1f5F89640666b7802423828c8b` | read from `SANDBOX()` — the script's log printed `0x7891F32f…` (forge's simulated child address, wrong) |

Read back: `SETTLEMENT()` = Settlement, `EXECUTOR()` = `0x9685D6c5…8bA0`, `POOL_VENUES()` = 2,
`poolFor(0, WRBTC, USDT0, 3000)` = `0xaeF6fABf…9Bbd` (the live Oku pool), surplus policy 0/0,
`isOperator(0xcafe…)` = true, `isOperator(deployer)` = false, sandbox `OWNER()` = the solver.

The v1 solver `0x33ccAcb24DA5c7f335819Da877FC03E4bf62E287` (table above) is SUPERSEDED: the
filler no longer drives it; delta-verify orders signed naming it can only be filled by it.

**Retain mode (2026-10-12).** The filler sets `ROUTE_PROFIT_RECIPIENT` = the solver itself,
so its spread stays on `0x48dbdC43…32F1` (no per-fill payout transfer: −5.2k gas direct,
−6.2k pull). Recover it in batches from the operator:
`cast send 0x48dbdC43507767BD51ec0AF2cb9bfa5E35B332F1 'sweep(address,address,uint256)' <token> <to> <amount>`.
Leave one wei of each token behind — the solver's balance floor keeps the slot warm.
Or run `packages/beta-filler/e2e/sweep-solver.sh`. It signs with a Foundry keystore
(`ACCOUNT`, default `operator`; import the key once with
`cast wallet import operator --interactive`) and asks for the password once. It is a dry
run by default; `--send` broadcasts after you type `yes`. It leaves the 1-wei floors
unless `--all` is given, which is for retiring a solver. `SOLVER` takes a comma list, and
`SWEEP_TO` sets the destination.

## NativeUnwrapModule (2026-10-14, commit 8001ccc) — task 28, RBTC receipts

Plain CREATE from the same deployer (nonce 5), `make deploy-native-unwrap`, profile
`modules-transfer-deploy` (Cancun, runs 20,000), tx
`0xe5f7fc5e4371ca2b9068aa4c75ca404d1c400a7a53985538b6c7133757a31439` (block 9,324,838,
405,258 gas at 26,065,600 wei = 0.0000105633 RBTC). Blockscout: verified.

| contract | address | constructor |
| --- | --- | --- |
| NativeUnwrapModule | `0xB6107a1DEa7Ae04129aBc27ce607249049f3C735` | weth = WRBTC `0x542fDA317318eBF1d3DEAf76E0b632741A7e677d`, settlement = Settlement |

Read back: `WETH()` = WRBTC, `SETTLEMENT()` = Settlement, runtime 1,633 B. Stateless, no
owner.

⚠ **Not fillable by the route solver** (2026-10-14, fork-proven). Its MAKE item needs
outputs delivered before inputs, which `AggregatorFillSolver` (PostInputs; `matchSettle`
refuses pre-funded MAKE) cannot do without capital. It serves fillers that hold WRBTC. The
app's RBTC receipts move to the capital-free `NativeBalance` + solver v3 design:
docs/native-rbtc-delivery-plan.md. Order shape and fork proof: tasks/28 and
`packages/modules/transfer/test/fork/NativeUnwrapRootstock.fork.t.sol`.

**Filled by the filler's spot reserve** (task 32 Part 2, 2026-11-25, fork-proven). The
operator EOA's `fillUpTo` pays the WRBTC leg from its spot reserve and the item unwraps it
to the maker in the same transaction (`packages/beta-filler/e2e/spot-fork.sh NATIVE_OUT=1`,
SELL and `SIDE=buy`, against the live Settlement and this module: the maker received exactly
the owed RBTC, the module was left empty; estimate 203.7k vs 171.2k for the WRBTC fill).
Spot quotes `nativeOut` tickets on this shape (`nativeShape: "unwrap"`, pull) whenever
`NATIVE_UNWRAP_MODULE` (default: this address) is set and WRBTC is a spot reserve; the app
signs it only on such a quote (its code default for this Settlement). The route solver still
cannot fill it.

## AggregatorFillSolver v3 + NativeBalance (2026-10-15) — task 30, native RBTC delivery

Deployed with `make deploy-native-delivery BROADCAST=1`
(`packages/solvers/script/deploy-native-delivery.sh`). That is ONE `forge script` run of
`DeployAggregatorFill` with `DEPLOY_NATIVE_BALANCE=true`, profile `solvers-deploy` (via-IR,
runs 1e6, Cancun), plain CREATE from the deployer at nonces 6 and 7.

- **Source:** branch `zero-capital-item-fills` on top of `06fac81`, with uncommitted changes
  (solver v3 with `sweepAll` and the hand-encoded `matchSettle` call; task 31's core changes
  are in the tree but do not touch these two contracts).
- **Gas price:** 24,406,880 wei (minimum gas price × 1.03).
- **Cost:** 5,634,314 gas = 0.0001375 RBTC. The deployer is left with 0.0000238 RBTC.

| contract | address | tx | gas |
| --- | --- | --- | --- |
| NativeBalance | `0xA45ec37619C9F9B2f9d54692d578D1b1246c854c` | `0x258791704294374fb6dbccf65135669f9ed55b00f4669a3491bc14e8b20aa4fd` (block 9,326,807) | 106,623 |
| AggregatorFillSolver v3 | `0x5987A4AFE1b680DAC657506B69C56b06FFe86cD1` | `0xa22a7988da96b391c89fa0c7be22491b1ab8d1064c2a1d0ba90804418acab583` (block 9,326,809) | 5,527,691 |
| RouteSandbox (child) | `0xeBbBf5719B699a450b2537852E4286A7e69Bb1aD` | read from `SANDBOX()`. The script's forge log printed `0x31611a70…`, forge's simulated child address, which is wrong, as on v2 | — |

**Constructor:**
- settlement = Settlement;
- operators = [`0xcafe35944e3195d59b4a354Ea23D60a0445c083a`];
- policy = (0, 0, 0x0);
- venues = [Oku `0xaF37…cAD82`, Sushi v3 `0x46B3…202e`], both with init code hash `0xe34f…8b54`;
- nativeBalance = `0xA45e…854c`, wnative = WRBTC `0x542f…677d`.

**Read back 2026-10-15:**
- Code sizes: NativeBalance 246 B, solver 22,777 B, sandbox 2,309 B. The sandbox's `OWNER()` is the solver.
- Solver: `SETTLEMENT()` = Settlement, `EXECUTOR()` = `0x9685…8bA0`, `POOL_VENUES()` = 2, surplus policy 0/0.
- `nativeDelivery()` = (NativeBalance, WRBTC).
- `isOperator(0xcafe…)` = true; `isOperator(deployer)` = false.
- `NativeBalance.balanceOf(deployer)` equals the deployer's RBTC balance; `decimals()` = 18.
- The script's simulation re-derived both live WRBTC/USD₮0 pools through the venues.

**Verified:** Sourcify exact match for both, jobs `00f57d55-70f8-4fe7-bddc-7a451461ab72`
(NativeBalance) and `34443224-7ea3-49e8-8a6e-61ff8706c278` (solver).

**Status: DORMANT until the off-chain switch.** The filler's `AGGREGATOR_SOLVER` still names
v2, and native delivery is off until `NATIVE_BALANCE` (filler, book) and
`VITE_DEPLOYMENTS[30].nativeBalance` (app) are set. Orders signed with v2 as their exclusive
filler can only be filled by v2 until they expire: market orders within 5 minutes, limit
orders up to 7 days. Retained spread on v3 is paid out with
`sweepAll(tokens, to, 1)`; `e2e/sweep-solver.sh` does this.

## UsdrifInventorySolver (task 32 Part 1) — NOT YET DEPLOYED (script ready)

Redemption-backed USDRIF sells: `executeFillAndRedeem` pays the maker from the solver's
USD₮0 float and `redeemTP`s the received USDRIF at MoC in the same transaction
(`packages/solvers/src/inventory/UsdrifInventorySolver.sol`, unchanged since b23ec90).

**Compatibility with the live core (checked 2026-11-25).** `git diff b23ec90 HEAD --
packages/core/src` touches only `Batch.sol` (`matchSettle`: the task-31 pull rule and
delivery ledger) and comments in `Base.sol` / `Structs.sol`. `fill`, `fillWithCallback`,
`CallbackMode`, the packed `Order` and the `PackedArrays*` / `DutchAuction` libraries the
solver compiles against are byte-for-byte the b23ec90 sources, and the solver itself has
no commit since. Proven against the LIVE addresses by
`packages/solvers/test/UsdrifInventorySolverLive.fork.t.sol` (block 9,443,000; orders
hashed by the live lens and signed for the live domain): the app's pull market and limit
shapes through `fill`, a direct order through `fillWithCallback(…, PreDeliveryTyped)` and
the live executor, `RedemptionInitiated` in the fill tx, solver USDRIF 0 afterwards, the
queue (driven by the permissionless guard) delivering RIF above `qACmin`. No rebuild from
b23ec90 is needed.

**Deploy + configure** (one `forge script`, plain CREATE from the deployer = `owner`;
dry run first — without `--broadcast` forge simulates every call against the live chain
and the script reads every knob back):

```sh
FOUNDRY_PROFILE=solvers-deploy forge script packages/solvers/script/DeployUsdrifInventorySolver.s.sol \
  --rpc-url https://public-node.rsk.co --account deployer \
  --sender 0x00001d4754680958E7f8fe42D60842Ebde4Cb30D --legacy          # add --broadcast to send
forge verify-contract --verifier sourcify --chain 30 <address> \
  packages/solvers/src/inventory/UsdrifInventorySolver.sol:UsdrifInventorySolver   # the 2026-10-09 workaround
```

The dry run (2026-11-25) estimated 5,011,147 gas ≈ 0.000131 RBTC at 26.07 Mwei; the deployer
held ~0.0000238 RBTC after the 2026-10-15 deploy — top it up first.

The calls it sends, in order (every limit fails closed until set):

| call | value | why |
| --- | --- | --- |
| constructor | `(Permit3, Settlement, SwapRouter02 0x0B14…947A, MoC core 0xA270…A36A, MoC queue 0x47f5…3Bf1, USDRIF, USD₮0)` | also runs `setupTokenApproval(USD₮0)` (USD₮0 → Permit3 max, `Permit3.approveToken(Settlement, USD₮0)`) and whitelists SwapRouter02 — inert: no sell route is set |
| `setOperator(0xcafe35944e3195d59b4a354Ea23D60a0445c083a, true)` | operator EOA | the filler's key sends `executeFillAndRedeem` |
| `setFillRoute(USD₮0, USDRIF, 1e30)` | ≥ 1 USDRIF per USD₮0 paid | never pays above par (`FILL_MIN_RATE_WAD`, bounded to [0.9e30, 1.1e30]) |
| `setMaxOutflowPerFill(USD₮0, 1000e6)` | $1,000 per fill | the beta per-order cap (`MAX_FILL_USDT0`, refused above 1000e6) |
| `setOutflowLimit(USD₮0, 2000e6)` | $2,000 per hour | = the EOA's `HOURLY_USDT0` (`OUTFLOW_LIMIT_USDT0`) |

Not sent, on purpose: no USDRIF → MoC approval (each redemption `forceApprove`s exactly
its `qTP` to the MoC core), no `setSellRoute` / extra `setAggregator` (the RIF is withdrawn
to the EOA, task 32 B.4 option (a), not sold; `RIF_SELL_MIN_RATE_WAD` / `RIF_SELL_MAX_IN`
open that route if ever wanted). The operator EOA needs no approval to the solver.

**Fund** (separate step, or `FUND_USDT0` / `FUND_RBTC_WEI` on the same run): a USD₮0 float
moved from the EOA (≥ one max fill, 1,000 USD₮0, else the low-float alert fires), and an
RBTC float for exec fees — `(121,491 + 255,000) × basefee` ≈ 8.9e12 wei per op at 23.7 Mwei,
so 0.0005 RBTC ≈ 56 ops (the alert fires below 20 ops). The whole `msg.value` is consumed
and a failed op's fee is not refunded.

**Switch the filler on** (after a first live test, task 32 D): set `REDEEM_SOLVER=<address>`
for `filler-1delta-rsk`. `wrangler.toml` is at the 128-binding cap: set it as a dashboard
variable / secret (the worker hands every string binding to the config), or replace a line
that equals its code default (e.g. `REDEEM_MIN_USDRIF = "1000"`). Every other knob has a code
default: `REDEMPTION_SUBSIDY_USD` 250, `REDEEM_MIN_FILL_USD` 5, `REDEEM_GAS_ESTIMATE`
470000, `REDEEM_SLIPPAGE_BPS` 50. `/health` → `redemption` then shows the floats, open
opIds, the subsidy and the redemption-backed count / volume.

**The RIF** accumulates on the solver. `withdraw` is OWNER-only, so with the deployer as
owner the operator's `POST /withdraw-solver-rif` returns the exact call instead of sending
it; send it from the deployer:
`cast send <solver> 'withdraw(address,uint256,address)' 0x2AcC95758f8b5F583470ba265EB685a8F45fC9D5 <amount> 0xcafe35944e3195d59b4a354Ea23D60a0445c083a --account deployer --legacy`.
(Handing ownership to the operator — `transferOwnership(0xcafe…)` then `acceptOwnership()`
from it — would let the filler do this itself, at the cost of the owner/operator split.)

**Report:** `cd packages/beta-filler && REDEEM_SOLVERS=<address> EXCLUDE=<team,test wallets>
npx tsx e2e/redemption-report.ts` (chain data only; `FORMAT=md` for the thread).

## Read back on mainnet (2026-10-09)

Settlement `PERMIT3()` = Permit3; lens `SETTLEMENT()` and `CHECKS()` as above; solver
`SETTLEMENT()`, `EXECUTOR()`, `SANDBOX()` as above, `isOperator(0xcafe…083a)` = true,
`isOperator(deployer)` = false, surplus policy 0 / 0 / 0x0; sandbox `OWNER()` = the solver.

## Verification

Blockscout: Permit3, Settlement, SolverCallbackExecutor (forge `--verify`; the solver
step hit Blockscout's API rate limit). Sourcify (Blockscout imports it): solver and
RouteSandbox exact match; SettlementLens and SettlementLensChecks match.

## Cloudflare: Git-linked builds (repo `1delta-DAO/1delta-X`, branch `main`)

Deploy the two Workers first (the Pages project binds to them by name), then Pages.
Checked from a fresh clone (2026-10-09): both `cf:build` + `wrangler deploy --dry-run`
and the app build succeed. pnpm is pinned by the root `packageManager` (10.16.1),
Node by `.node-version` (22).

### Workers Builds — one per worker (Workers → Create → Import a repository)

| setting | orderbook | filler |
| --- | --- | --- |
| Worker name (must equal `name` in wrangler.toml) | `orderbook-1delta-rsk` | `filler-1delta-rsk` |
| Root directory | `packages/orderbook-worker` | `packages/filler-worker` |
| Build command | `pnpm install --frozen-lockfile && pnpm run cf:build` | same |
| Deploy command | `pnpm exec wrangler deploy` | same |
| Build variables | `NODE_VERSION=22` | same |
| Build watch paths | `packages/orderbook-worker/*`, `packages/orderbook/*`, `packages/sdk/*`, `pnpm-lock.yaml` | `packages/filler-worker/*`, `packages/beta-filler/*`, `packages/sdk/*`, `pnpm-lock.yaml` |

`cf:build` builds the worker's workspace dependencies (`@1delta-x/sdk`, and
`@1delta-x/orderbook` for the book): a clone has no `dist/`. Plain vars live in
wrangler.toml and are re-applied on every deploy; set SECRETS in the dashboard
(Settings → Variables and Secrets), they persist across Git deploys:

- orderbook: `BINDING_KEY`, `RPC_URL_SECRET` (keyed Rootstock RPC, required)
- filler: `PRIVATE_KEY` (the key of operator `0xcafe35944e3195d59b4a354Ea23D60a0445c083a`),
  `ADMIN_TOKEN`, `RPC_URL_SECRET`, `QUOTE_BINDING_KEY`, optional `ALERT_WEBHOOK_URL`,
  `ORDERBOOK_BINDING_KEY`

### Pages — the app (Workers & Pages → Pages → Connect to Git)

| setting | value |
| --- | --- |
| Production branch | `main` |
| Framework preset | None |
| Root directory | `/` (repo root) |
| Build command | `pnpm install --frozen-lockfile && pnpm --filter @1delta-x/app build` |
| Build output directory | `packages/app/dist` |
| Build variables | `NODE_VERSION=22`, `PNPM_VERSION=10.16.1`, optional `VITE_GRAPH_KEY` |

The public addresses come from `packages/app/.env.production`; a Pages build
variable of the same name overrides them. `dist/_worker.js` (advanced mode) proxies
`/api/book` and `/api/quote`. After the first build, in Settings → Functions:

- service bindings `ORDERBOOK` → `orderbook-1delta-rsk`, `FILLER` → `filler-1delta-rsk`
- secrets `ORDERBOOK_BINDING_KEY` (= the book's `BINDING_KEY`) and
  `FILLER_BINDING_KEY` (= the filler's `QUOTE_BINDING_KEY`)

then retry the deployment so the bindings take effect.
