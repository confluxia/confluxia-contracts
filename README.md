# Confluxia contracts

The build pins Solidity `0.8.24` and targets Cancun, matching Bittensor's documented deployment settings. OpenZeppelin Contracts 5.4.0 supplies role management and reentrancy protection.

Use Node.js 26 LTS. The repository includes Yarn 4.19.0, and `.yarnrc.yml` directs an existing Yarn launcher to that release. If your shell has no `yarn` command, you can run the same commands with `node .yarn/releases/yarn-4.19.0.cjs` in place of `yarn`.

```sh
yarn install --immutable
yarn build
yarn typecheck
yarn test
```

`yarn test` runs the TypeScript suite on an in-memory Hardhat network. It covers Merkle tree capacity and root expiry, native pool payments and rollback, and Groth16 verification against a Confluxia v1 proof, a legacy proof, and malformed inputs. Pool tests use a mock hasher and verifier. Verifier tests use the deployed Groth16 contract. Run `yarn coverage` to generate the Solidity coverage report.

## Deploy the verifier

Run `yarn deploy:simulate` to deploy the Confluxia v1 Groth16 verifier to an in-memory Hardhat network. To generate proofs for this verifier, use the v1 proving key and a 20-level tree. The [ceremony record](ceremony/v1/README.md) documents the artifacts and how to verify the key. The `TAOConfluxia` constructor takes the verifier address, a compatible MiMC hasher address, its denomination in EVM wei (1 TAO = 10¹⁸ wei), the required tree height of `20`, and the shared `ConfluxiaRelayerManager` address. Other heights revert during deployment.

New pools use `uint256(keccak256("confluxia")) % FIELD_SIZE` as their empty-leaf value. Off-chain proof builders should read `ZERO_VALUE()` from the target pool and derive the higher empty nodes with the same MiMC hash used by the contract.

For a local JSON-RPC deployment, start `yarn node:local` in one terminal and run `yarn deploy:local` from another. Inspect the deployment with `yarn hardhat ignition status chain-31337`. Restarting the local node starts a fresh chain. If you deploy after a restart, use a new deployment ID, for example `yarn deploy:local --deployment-id local-verifier-2`.

## ConfluxiaRelayerManager

Deploy one `ConfluxiaRelayerManager` per network with constructor arguments `(admin, treasury, delegate, freezer)`. Pass that contract's address as the last constructor argument to each `TAOConfluxia` denomination pool. Each denomination pool holds its own deposits and Merkle history. The connected pools share the fee rate and treasury.

Wallet-to-miner selections belong in access-controlled application storage off-chain. Use aggregate statistics when miners need reporting without users' wallet addresses. Links published by earlier deployments remain visible in chain history.

The fee starts at zero. An admin can schedule one withdrawal fee change at a time using `scheduleWithdrawalFeeUpdate`, with a rate from `0` through `10` basis points (0% through 0.1%). Anyone can read the scheduled rate and earliest execution time through `pendingWithdrawalFeeUpdate()` or the `WithdrawalFeeUpdateScheduled` event. The active rate changes when anyone calls `executeWithdrawalFeeUpdate()` at least 24 hours after scheduling. An admin can cancel a scheduled change, and a replacement starts a fresh 24-hour notice period.

OpenZeppelin `AccessControlEnumerable` provides `DEFAULT_ADMIN_ROLE` and `FREEZER_ROLE`. Admins control fee scheduling, treasury changes, exit delays, dispute resolution and role membership. Freezers can freeze existing positions with unique evidence. A single account cannot hold both roles. Grant a replacement admin before revoking or renouncing the last admin. A zero initial freezer leaves that role unassigned.

On testnet chain 945, miners stake existing SN727 alpha delegated to the configured hotkey. Shares track actual custody changes. A full exit request immediately removes capacity. The initial exit delay is seven days. Admins can call `setExitDelay(uint64)` with 3,600 through 31,536,000 seconds. Each request stores its unlock timestamp. Subsequent changes only affect new exits. A frozen position cannot exit until an admin resolves the case. The one-day fee notice period is independent.

`protocolFee(denomination)` quotes the fee in wei at the current rate. On Bittensor mainnet and testnet, the quote rounds down to whole rao (1 rao = 10⁹ EVM wei). The shared contract accepts fee contributions in whole rao on those networks. Each successful withdrawal pays the denomination minus the relayer and protocol fees to the recipient and forwards the protocol fee to the shared contract. Anyone can call `claimProtocolFees()` to send all accrued fees to the treasury configured at the start of the claim, including fees accrued before a treasury change.

### Update the withdrawal fee

To schedule or cancel, set the corresponding `BITTENSOR_TESTNET_PRIVATE_KEY` or `BITTENSOR_MAINNET_PRIVATE_KEY` in the contracts project's `.env` to the manager admin's key. Pass the proposed fee as an integer from `0` to `10` basis points. For example, `5` is `0.05%` and `0` disables the fee once executed.

```sh
yarn fees:bittensor:testnet 5
yarn fees:bittensor:testnet status
yarn fees:bittensor:testnet execute
yarn fees:bittensor:testnet cancel
```

Use `fees:bittensor:mainnet` for mainnet. The `status` command is read-only and can run without a private key. The `execute` command uses any funded signer after the deadline. The script reads the fee manager address from that chain's Ignition deployment. Set `CONFLUXIA_TESTNET_FEE_MANAGER_ADDRESS` or `CONFLUXIA_MAINNET_FEE_MANAGER_ADDRESS` in `.env` to target a specific fee manager. The executed rate applies to all denomination pools connected to it.

## Deploy to Bittensor EVM

| Hardhat network | Chain ID | RPC URL |
| --- | ---: | --- |
| `bittensorMainnet` | 964 | `https://lite.chain.opentensor.ai` |
| `bittensorTestnet` | 945 | `https://test.chain.opentensor.ai` |

Copy `.env.example` to `.env` in the project root if you do not already have one. Fill in the private key for a funded account and the treasury address for the network you want to deploy to. The script deploys separate pools for `0.1`, `1`, `10`, `100`, and `1000` TAO. Each pool uses a 20-level tree and shares the network's verifier, MiMC hasher, and fee manager. A new fee manager starts with a zero withdrawal fee.

### Testnet

```sh
yarn deploy:bittensor:testnet:stack
```

### Mainnet

```sh
yarn deploy:bittensor:mainnet:stack
```

The stack uses the deployer as the initial admin. Set `CONFLUXIA_TESTNET_DELEGATE` to the 32-byte public key of the delegation target and optionally set `CONFLUXIA_TESTNET_FREEZER` to a separate EVM address. Mainnet uses the corresponding `MAINNET` variables and disables SN727 staking. Git ignores the local `.env` file.

Ignition records addresses in `ignition/deployments/chain-945/` for testnet and `ignition/deployments/chain-964/` for mainnet. Rerun the same command with the same settings to resume an interrupted deployment. A clean journal deploys a new verifier, hasher, manager and pools. Earlier pools keep their original fee contract and their notes must be redeemed at the pool that accepted them. The verifier-only commands `yarn deploy:bittensor:testnet` and `yarn deploy:bittensor:mainnet` use the same journals.

The stack script spaces its RPC calls and retries reads after rate limits, transient connection failures, and gateway errors. It uses the server's `Retry-After` delay when provided. If the endpoint remains unreliable, keep the deployment journal and set `BITTENSOR_TESTNET_RPC_URL` or `BITTENSOR_MAINNET_RPC_URL` in `.env` to use another endpoint on the same chain.

The verifier uses Bittensor's BN254 addition precompile at `0x09` on both Bittensor chains. It uses the standard Ethereum address `0x06` on other chains. The stricter verifier requires exactly 256 proof bytes and accepts a pairing only when the precompile returns the 32-byte encoding of `1`. It uses the existing Confluxia v1 proving key and circuit.

## Deploy to Sepolia

Use the Hardhat keystore to configure a Sepolia RPC URL and a funded testnet account. Add an Etherscan API key if you want to verify the source.

```sh
yarn hardhat keystore set SEPOLIA_RPC_URL
yarn hardhat keystore set SEPOLIA_PRIVATE_KEY
yarn hardhat keystore set ETHERSCAN_API_KEY
yarn deploy:sepolia --verify
```

Run `yarn deploy:sepolia` to deploy without source verification. Ignition records deployed addresses and its deployment journal in `ignition/deployments/chain-11155111/`. Rerunning the same command uses that journal to resume the deployment.
