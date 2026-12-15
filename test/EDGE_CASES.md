# Contract edge-case review

Run `yarn test`, `yarn coverage` and `yarn typecheck` from the contracts directory. Hardhat measures line and statement execution. These metrics cannot establish correctness for all input combinations, operation orderings or chain-specific behaviors.

| Test file | Paths checked |
| --- | --- |
| [ConfluxiaRelayerManager.ts](ConfluxiaRelayerManager.ts) | Admin handoff and last-admin protection, fee bounds and notice boundaries, cancellation and rescheduling, treasury rotation, reentry, payout failure, whole-rao settlement, maximum uint256 quotes and multiple pools |
| [ConfluxiaRelayerStaking.ts](ConfluxiaRelayerStaking.ts) | Role conflicts and revocation, replay across operators, frozen positions, timelock bounds and snapshots, deposit deltas, slippage, top-ups, losses, rounding, last exit, retry after failed transfers, zero prices, uint64 quote limits and SN727 chain restrictions |
| [TAOConfluxia.ts](TAOConfluxia.ts) | Invalid dependencies and notice periods, deposit amounts, duplicates, tree limits, root expiry, nullifiers, proof binding, attached value, refunds, recipient and relayer payouts, callbacks and rollback |
| [MerkleTreeWithHistory.ts](MerkleTreeWithHistory.ts) | Height and field limits, empty nodes, insertion and capacity, missing hasher and ring-buffer rollover |
| [ConfluxiaVerifier.ts](ConfluxiaVerifier.ts) | Valid and previous proving keys, modified public inputs, encoding length, field and curve checks |
| [ConfluxiaStack.ts](ConfluxiaStack.ts) | In-memory deployment, five pool denominations, shared manager, treasury, delegation target and initial roles |

## Behaviors to review before funding

- **Unowned custody.** If the manager already holds 50 alpha base units while total shares are zero, depositing one unit produces a claim on all 51. The setup uses a simulated pre-existing balance. Determine whether unsolicited stake can reach the manager and define who owns any surplus.
- **Small exits after losses.** A one-share-unit-equivalent position representing 1% of 99 alpha base units rounds down to zero. Exit reverts and the outstanding request prevents top-ups. The test demonstrates a retry after recovery. Without recovery there is no cancellation or dust write-off path.
- **Zero destination.** With the input-binding mock verifier, a withdrawal to the zero address can consume the nullifier and empty the pool. Check nonzero destinations on-chain if this should never be allowed. The mock test does not establish that the real proving circuit accepts this destination.

The tests characterize existing behavior. Revisit their expected outcomes when changing these policies.

## Remaining integration checks

The staking, mapping and pricing precompiles are simulated. Check the actual approval, stake delta, price units, exit transfer and receiving mirror balance on SN727. Verify the real proof and BN254 precompiles on Bittensor, where the addition address differs from the local EVM. Randomized sequences of stake, stake rewards, losses, freezes and exits would complement the deterministic scenarios.
