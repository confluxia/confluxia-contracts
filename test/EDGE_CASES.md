# Contract edge-case review

Run `yarn test`, `yarn coverage` and `yarn typecheck` from the contracts directory. Hardhat measures line and statement execution. These metrics cannot establish correctness for all input combinations, operation orderings or chain-specific behaviors.

| Test file | Paths checked |
| --- | --- |
| [ConfluxiaRelayerManager.ts](ConfluxiaRelayerManager.ts) | Admin handoff and last-admin protection, fee bounds and notice boundaries, cancellation and rescheduling, treasury rotation, reentry, payout failure, whole-rao settlement, maximum uint256 quotes and multiple pools |
| [ConfluxiaRelayerStaking.ts](ConfluxiaRelayerStaking.ts) | Role conflicts and revocation, replay across operators, frozen positions, timelock bounds and snapshots, deposit deltas, slippage, top-ups, losses, rounding, last exit, retry after failed transfers, zero prices, uint64 quote limits and configurable subnets on both chains, fee-only managers |
| [TAOConfluxia.ts](TAOConfluxia.ts) | Invalid dependencies and notice periods, deposit amounts, duplicates, tree limits, root expiry, nullifiers, proof binding, attached value, refunds, recipient and relayer payouts, callbacks and rollback |
| [MerkleTreeWithHistory.ts](MerkleTreeWithHistory.ts) | Height and field limits, empty nodes, insertion and capacity, missing hasher and ring-buffer rollover |
| [ConfluxiaVerifier.ts](ConfluxiaVerifier.ts) | Valid and previous proving keys, modified public inputs, encoding length, field and curve checks |
| [ConfluxiaStack.ts](ConfluxiaStack.ts) | Full deposit and withdrawal with the real hasher and verifier, in-memory deployment, five pool denominations, shared manager, treasury, delegation target and initial roles |

## Behaviors to review before funding

- **Unowned custody.** Alpha that reaches the manager without a deposit is shared between the positions and 1e9 permanent virtual shares that nobody owns. If it arrives while no shares exist, it stays with the virtual shares: the first depositor cannot take it, and neither can an admin.
- **Share inflation.** Without the virtual shares, an attacker alone in an empty pool could reduce the supply to a few shares over several exit delays. Each exit returned the alpha donated to raise the price, so the same alpha could be reused and Bittensor's transfer minimum of 0.0001 TAO did not prevent it. A later depositor then lost up to half of the deposit to rounding. The virtual shares limit that rounding to about one billionth of the donated alpha, most of which the attacker loses. A test replays the attack with realistic amounts.
- **Deposits blocked by donations.** Raising the price just before a deposit can still make it fail its `minShares` check. An unlocked holder of most of the shares recovers most of that donation by exiting. The depositor loses only gas and can retry.
- **Dust positions.** The contract has no minimum stake, and Bittensor rejects transfers worth less than 0.0001 TAO. An exit is therefore blocked while a position is worth less than that. Stake well above it and set `minShares`. A rao or so can remain after the last exit.
- **Small exits after losses.** Above the 2 rao tolerance a loss also closes staking until the affected positions exit. A one-share-unit-equivalent position representing 1% of 99 alpha base units rounds down to zero. Exit reverts and the outstanding request prevents top-ups. The test demonstrates a retry after recovery. There is no cancellation or write-off path. Anyone can restore a zero balance by transferring alpha to the manager's coldkey under the delegate.
- **Hotkey swap or loss.** The contract cannot tell them apart until someone names the new hotkey with `followDelegateSwap`. Capacity is zero until then. Pointing the manager at an unrelated hotkey after a swap costs an attacker the full expected alpha, which the operators can then withdraw. An operator who calls `exitWithMinimum(0)` or `redeemTao(0)` during a swap gives up the position.
- **Emissions and swaps.** `followDelegateSwap` requires only the recorded alpha under the new hotkey. Emissions since the last deposit, exit or `syncCustody` are not included. Someone who sends the recorded amount to another hotkey first can leave them under the real one until an admin corrects the delegate, which takes a day. Nobody calls `syncCustody` automatically.
- **Reused netuid.** Until `startWindDown`, alpha of a new subnet with the same netuid can reopen staking and block `redeemTao`. It cannot claim TAO that arrived earlier. The contract does not detect a dissolution itself.

The tests characterize existing behavior. Revisit their expected outcomes when changing these policies.

## Remaining integration checks

The staking, mapping and pricing precompiles are simulated. Check the actual approval, stake delta, price units, exit transfer and receiving mirror balance on the configured subnet. Verify the real proof and BN254 precompiles on Bittensor, where the addition address differs from the local EVM. Randomized tests cover stakes, rewards, rounding, exits, TAO arrivals and redemptions. They do not yet cover random losses or freezes.
