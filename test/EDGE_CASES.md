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

- **Unowned custody.** If the manager already holds 50 alpha base units while total shares are zero, depositing one unit produces a claim on all 51. The setup uses a simulated pre-existing balance. Determine whether unsolicited stake can reach the manager and define who owns any surplus.
- **Dust positions and share rounding.** Share precision comes from the first deposit, and the contract has no minimum stake. Bittensor rejects stake transfers worth less than 0.0001 TAO, so positions of a few rao, and the donation attack that needs them, are not possible there. Reducing the pool to one share would take more alpha than can exist at any realistic alpha price. The same minimum blocks an exit while a position is worth less than that. Stake well above it and set `minShares`.
- **Small exits after losses.** Above the 2 rao tolerance a loss also closes staking until the affected positions exit. A one-share-unit-equivalent position representing 1% of 99 alpha base units rounds down to zero. Exit reverts and the outstanding request prevents top-ups. The test demonstrates a retry after recovery. There is no cancellation or write-off path. Anyone can restore a zero balance by transferring alpha to the manager's coldkey under the delegate.
- **Hotkey swap or loss.** The contract cannot tell them apart until someone names the new hotkey with `followDelegateSwap`. Capacity is zero until then. Pointing the manager at an unrelated hotkey after a swap costs an attacker the full expected alpha, which the operators can then withdraw. An operator who calls `exitWithMinimum(0)` or `redeemTao(0)` during a swap gives up the position.

The tests characterize existing behavior. Revisit their expected outcomes when changing these policies.

## Remaining integration checks

The staking, mapping and pricing precompiles are simulated. Check the actual approval, stake delta, price units, exit transfer and receiving mirror balance on the configured subnet. Verify the real proof and BN254 precompiles on Bittensor, where the addition address differs from the local EVM. Randomized tests cover stakes, rewards, rounding and exits. They do not yet cover random losses or freezes.
