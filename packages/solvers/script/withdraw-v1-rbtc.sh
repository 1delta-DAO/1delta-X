#!/usr/bin/env bash
# Withdraw the RBTC float from the redeem solver v1 (RootstockInventorySolver) to the
# operator EOA, signed by v1's owner (the deployer keystore). Task 34 §8 step 4.
#
#   packages/solvers/script/withdraw-v1-rbtc.sh            # preflight only
#   packages/solvers/script/withdraw-v1-rbtc.sh --send     # … then send after "yes"
#
# Why the EOA and not v2: v2 keeps no RBTC. The exec fee is the operator's `msg.value`
# in the fill, and anything native v2 holds is swept back to the funder (the same EOA)
# at the end of the next fill. Sending it to v2 only costs one extra hop.
#
# Env (defaults = the live Rootstock beta):
#   RPC_URL      https://public-node.rsk.co
#   ACCOUNT      deployer       keystore name in ~/.foundry/keystores
#   V1           0x8EbfD8ee6736B5797D77b1B5B22EBe7B668e2743
#   TO           0xcafe35944e3195d59b4a354Ea23D60a0445c083a (the operator EOA)
#   AMOUNT       v1's whole RBTC balance, in wei
#   GAS_MULT_BPS 10300          gas price = minimumGasPrice × this / 10000
set -euo pipefail
RPC="${RPC_URL:-https://public-node.rsk.co}"
ACCOUNT="${ACCOUNT:-deployer}"
V1="${V1:-0x8EbfD8ee6736B5797D77b1B5B22EBe7B668e2743}"
TO="${TO:-0xcafe35944e3195d59b4a354Ea23D60a0445c083a}"
GAS_MULT_BPS="${GAS_MULT_BPS:-10300}"
SEND=0
[ "${1:-}" = "--send" ] && SEND=1

[ "$(cast chain-id --rpc-url "$RPC")" = "30" ] || { echo "not Rootstock mainnet (chain 30)" >&2; exit 1; }
OWNER=$(cast call "$V1" "owner()(address)" --rpc-url "$RPC")
BAL=$(cast balance "$V1" --rpc-url "$RPC")
AMOUNT="${AMOUNT:-$BAL}"
MIN=$(cast to-dec "$(cast rpc eth_getBlockByNumber latest false --rpc-url "$RPC" | jq -r .minimumGasPrice)")
GP=$(echo "($MIN * $GAS_MULT_BPS + 9999) / 10000" | bc)

echo "v1         $V1"
echo "owner      $OWNER (signs; must be the '$ACCOUNT' keystore)"
echo "balance    $(cast from-wei "$BAL") RBTC"
echo "withdraw   $(cast from-wei "$AMOUNT") RBTC -> $TO"
echo "gas price  $GP wei (minimumGasPrice $MIN × $GAS_MULT_BPS/10000)"
[ "$AMOUNT" != "0" ] || { echo "nothing to withdraw"; exit 0; }
[ "$(echo "$AMOUNT <= $BAL" | bc)" = "1" ] || { echo "AMOUNT exceeds v1's balance" >&2; exit 1; }
# Simulate as the owner: catches a wrong owner or a reverting recipient before signing.
cast call "$V1" "withdraw(address,uint256,address)" 0x0000000000000000000000000000000000000000 "$AMOUNT" "$TO" \
  --from "$OWNER" --rpc-url "$RPC" >/dev/null
echo "simulation ok"
[ "$SEND" = "1" ] || { echo "dry run; add --send to withdraw"; exit 0; }

read -r -p "Withdraw from v1 as $OWNER? Type yes: " ok
[ "$ok" = "yes" ] || { echo "aborted"; exit 1; }
cast send "$V1" "withdraw(address,uint256,address)" 0x0000000000000000000000000000000000000000 "$AMOUNT" "$TO" \
  --account "$ACCOUNT" --rpc-url "$RPC" --legacy --gas-price "$GP"
echo "v1 now     $(cast balance "$V1" --rpc-url "$RPC" --ether) RBTC"
echo "$TO   $(cast balance "$TO" --rpc-url "$RPC" --ether) RBTC"
