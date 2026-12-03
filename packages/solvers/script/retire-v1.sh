#!/usr/bin/env bash
# Retire the redeem solver v1 (RootstockInventorySolver), signed by its owner (the deployer
# keystore). Task 34 §8 step 4. Run AFTER the filler runs v2 (status: redemption.solver).
#
#   packages/solvers/script/retire-v1.sh            # preflight only
#   packages/solvers/script/retire-v1.sh --send     # … then send after "yes"
#
# Sends, skipping whatever is already done:
#   1. withdraw every RIF / USDRIF / USD₮0 / RBTC balance v1 holds to the operator EOA
#      (v2 keeps nothing: the EOA is the only treasury, and pays v2's exec fees);
#   2. setFunder(0): v1 can no longer draw from the EOA, whatever allowances remain
#      (the EOA's own approvals to v1 can only be revoked with the EOA's key);
#   3. setOperator(EOA, false): nobody can call v1's fill entries.
#
# Env (defaults = the live Rootstock beta):
#   RPC_URL      https://public-node.rsk.co
#   ACCOUNT      deployer       keystore name in ~/.foundry/keystores
#   V1           0x8EbfD8ee6736B5797D77b1B5B22EBe7B668e2743
#   TO           0xcafe35944e3195d59b4a354Ea23D60a0445c083a (the operator EOA)
#   GAS_MULT_BPS 10300          gas price = minimumGasPrice × this / 10000
set -euo pipefail
RPC="${RPC_URL:-https://public-node.rsk.co}"
ACCOUNT="${ACCOUNT:-deployer}"
V1="${V1:-0x8EbfD8ee6736B5797D77b1B5B22EBe7B668e2743}"
TO="${TO:-0xcafe35944e3195d59b4a354Ea23D60a0445c083a}"
GAS_MULT_BPS="${GAS_MULT_BPS:-10300}"
ZERO=0x0000000000000000000000000000000000000000
TOKENS=("RIF 0x2AcC95758f8b5F583470ba265EB685a8F45fC9D5" "USDRIF 0x3A15461d8aE0F0Fb5Fa2629e9DA7D66A794a6e37" "USDT0 0x779Ded0c9e1022225f8E0630b35a9b54bE713736")
SEND=0
[ "${1:-}" = "--send" ] && SEND=1

[ "$(cast chain-id --rpc-url "$RPC")" = "30" ] || { echo "not Rootstock mainnet (chain 30)" >&2; exit 1; }
OWNER=$(cast call "$V1" "owner()(address)" --rpc-url "$RPC")
MIN=$(cast to-dec "$(cast rpc eth_getBlockByNumber latest false --rpc-url "$RPC" | jq -r .minimumGasPrice)")
GP=$(echo "($MIN * $GAS_MULT_BPS + 9999) / 10000" | bc)
echo "v1         $V1"
echo "owner      $OWNER (signs; must be the '$ACCOUNT' keystore)"
echo "gas price  $GP wei (minimumGasPrice $MIN × $GAS_MULT_BPS/10000)"

# Each planned call as "label|sig|args…"; simulated as the owner before anything is signed.
CALLS=()
for entry in "${TOKENS[@]}"; do
  set -- $entry
  bal=$(cast call "$2" "balanceOf(address)(uint256)" "$V1" --rpc-url "$RPC" | cut -d' ' -f1)
  [ "$bal" != "0" ] && CALLS+=("withdraw $(cast from-wei "$bal" "$( [ "$1" = USDT0 ] && echo 6 || echo 18 )" 2>/dev/null || echo "$bal") $1|withdraw(address,uint256,address)|$2 $bal $TO")
done
rbtc=$(cast balance "$V1" --rpc-url "$RPC")
[ "$rbtc" != "0" ] && CALLS+=("withdraw $(cast from-wei "$rbtc") RBTC|withdraw(address,uint256,address)|$ZERO $rbtc $TO")
[ "$(cast call "$V1" "funder()(address)" --rpc-url "$RPC")" != "$ZERO" ] && CALLS+=("setFunder(0)|setFunder(address)|$ZERO")
[ "$(cast call "$V1" "operators(address)(bool)" "$TO" --rpc-url "$RPC")" = "true" ] && CALLS+=("setOperator($TO, false)|setOperator(address,bool)|$TO false")
[ ${#CALLS[@]} -gt 0 ] || { echo "v1 already retired"; exit 0; }

for c in "${CALLS[@]}"; do
  IFS='|' read -r label sig args <<<"$c"
  cast call "$V1" "$sig" $args --from "$OWNER" --rpc-url "$RPC" >/dev/null
  echo "  ok (simulated)  $label"
done
[ "$SEND" = "1" ] || { echo "dry run; add --send to retire v1"; exit 0; }

read -r -p "Send these ${#CALLS[@]} txs from $OWNER? Type yes: " ok
[ "$ok" = "yes" ] || { echo "aborted"; exit 1; }
for c in "${CALLS[@]}"; do
  IFS='|' read -r label sig args <<<"$c"
  echo "→ $label"
  cast send "$V1" "$sig" $args --account "$ACCOUNT" --rpc-url "$RPC" --legacy --gas-price "$GP" | grep -E "^(status|transactionHash)"
done
echo "v1 funder  $(cast call "$V1" "funder()(address)" --rpc-url "$RPC")"
echo "v1 RBTC    $(cast balance "$V1" --rpc-url "$RPC" --ether)"
