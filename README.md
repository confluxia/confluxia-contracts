# Confluxia contracts

The build pins Solidity `0.8.24` and targets Cancun, matching Bittensor's documented deployment settings. A Yarn patch adapts the pinned OpenZeppelin `Ownable`, `Context`, and `ReentrancyGuard` to Solidity 0.8.24.

Use Node.js 26 LTS. The repository includes Yarn 4.19.0, and `.yarnrc.yml` directs an existing Yarn launcher to that release. If your shell has no `yarn` command, you can run the same commands with `node .yarn/releases/yarn-4.19.0.cjs` in place of `yarn`.

```sh
yarn install --immutable
yarn build
yarn typecheck
yarn test
```

`yarn test` runs the TypeScript suite on an in-memory Hardhat network. It covers Merkle tree capacity and root expiry, native pool payments and rollback, and Groth16 verification against a Confluxia v1 proof, a legacy proof, and malformed inputs. Pool tests use a mock hasher and verifier. Verifier tests use the deployed Groth16 contract. Run `yarn coverage` to generate the Solidity coverage report.

## Deploy the verifier

Run `yarn deploy:simulate` to deploy the Confluxia v1 Groth16 verifier to an in-memory Hardhat network. To generate proofs for this verifier, use the v1 proving key and a 20-level tree. The [ceremony record](ceremony/v1/README.md) documents the artifacts and how to verify the key. The `TAOConfluxia` constructor takes the verifier address, a compatible MiMC hasher address, its denomination in EVM wei (1 TAO = 10¹⁸ wei), the required tree height of `20`, and the shared `ConfluxiaMinerPool` address. Other heights revert during deployment.

New pools use `uint256(keccak256("confluxia")) % FIELD_SIZE` as their empty-leaf value. Off-chain proof builders should read `ZERO_VALUE()` from the target pool and derive the higher empty nodes with the same MiMC hash used by the contract.

For a local JSON-RPC deployment, start `yarn node:local` in one terminal and run `yarn deploy:local` from another. Inspect the deployment with `yarn hardhat ignition status chain-31337`. Restarting the local node starts a fresh chain. If you deploy after a restart, use a new deployment ID, for example `yarn deploy:local --deployment-id local-verifier-2`.

## ConfluxiaMinerPool

Deploy one `ConfluxiaMinerPool` per network with a fee owner and an EVM treasury. Pass that contract's address as the last constructor argument to each `TAOConfluxia` denomination pool. Each denomination pool holds its own deposits and Merkle history. The connected pools share the fee rate and treasury.

Wallet-to-miner selections belong in access-controlled application storage off-chain. Use aggregate statistics when miners need reporting without users' wallet addresses. Links published by earlier deployments remain visible in chain history.

The fee starts at zero. The owner can call `setWithdrawalFeeBps` with `0` through `10` basis points (0% through 0.1%) and `setFeeTreasury(address)` to update the treasury. OpenZeppelin's `transferOwnership` hands off both controls. `renounceOwnership` permanently freezes the current rate and treasury.

`protocolFee(denomination)` quotes the fee in wei at the current rate. On Bittensor mainnet and testnet, the quote rounds down to whole rao (1 rao = 10⁹ EVM wei). The shared contract accepts fee contributions in whole rao on those networks. Each successful withdrawal pays the denomination minus the relayer and protocol fees to the recipient and forwards the protocol fee to the shared contract. Anyone can call `claimProtocolFees()` to send all accrued fees to the treasury configured at the start of the claim, including fees accrued before a treasury change.

### Update the withdrawal fee

Set the corresponding `BITTENSOR_TESTNET_PRIVATE_KEY` or `BITTENSOR_MAINNET_PRIVATE_KEY` in the contracts project's `.env` to the shared miner pool owner's key. Pass the fee as an integer from `0` to `10` basis points. For example, `5` charges `0.05%` and `0` disables the fee.

```sh
yarn fees:bittensor:testnet 5
yarn fees:bittensor:mainnet 5
```

Run the command for the network you want to update. The script reads the shared miner pool address from that chain's Ignition deployment. Set `CONFLUXIA_TESTNET_MINER_POOL_ADDRESS` or `CONFLUXIA_MAINNET_MINER_POOL_ADDRESS` in `.env` to target a specific miner pool. The update applies to all denomination pools that share that contract. Rerunning with the current fee skips the transaction.

## Deploy to Bittensor EVM

| Hardhat network | Chain ID | RPC URL |
| --- | ---: | --- |
| `bittensorMainnet` | 964 | `https://lite.chain.opentensor.ai` |
| `bittensorTestnet` | 945 | `https://test.chain.opentensor.ai` |

Copy `.env.example` to `.env` in the project root if you do not already have one. Fill in the private key for a funded account and the treasury address for the network you want to deploy to. The script deploys separate pools for `0.1`, `1`, `10`, `100`, and `1000` TAO. Each pool uses a 20-level tree and shares the network's verifier, MiMC hasher, and fee pool. A new fee pool starts with a zero withdrawal fee.

### Testnet

```sh
yarn deploy:bittensor:testnet:stack
```

### Mainnet

```sh
yarn deploy:bittensor:mainnet:stack
```

The script uses the deployer as fee owner. Git ignores the local `.env` file.

Ignition records addresses in `ignition/deployments/chain-945/` for testnet and `ignition/deployments/chain-964/` for mainnet. Rerun the same command with the same settings to resume an interrupted deployment. Keep the journal when moving to the stricter verifier. Ignition reuses the MiMC hasher and miner pool recorded there and deploys a new verifier and denomination pools. Earlier pools retain the verifier address set by their constructor. The verifier-only commands `yarn deploy:bittensor:testnet` and `yarn deploy:bittensor:mainnet` use the same journals.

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
