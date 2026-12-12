# Confluxia contracts

The Confluxia contracts in `contracts/confluxia/` are based on Tornado Cash Core commit `1ef6a263ac6a0e476d063fcb269a9df65a1bd56a`. [Upstream Solidity sources](https://github.com/tornadocash/tornado-core/tree/1ef6a263ac6a0e476d063fcb269a9df65a1bd56a/contracts) · [Upstream license](contracts/confluxia/LICENSE)

The build pins Solidity `0.9.0` and targets the Paris EVM to avoid newer opcodes on Bittensor. A Yarn patch updates the existing OpenZeppelin `ReentrancyGuard` pragma and constructor syntax for Solidity 0.9. [Solidity release](https://www.soliditylang.org/blog/2026/12/08/solidity-0.9.0-release-announcement/) · [Bittensor opcode compatibility](https://guides.learnbittensor.org/evm-tutorials/troubleshooting)

Use Node.js 26 LTS. The repository includes Yarn 4.19.0, and `.yarnrc.yml` directs an existing Yarn launcher to that release. If your shell has no `yarn` command, you can run the same commands with `node .yarn/releases/yarn-4.19.0.cjs` in place of `yarn`.

```sh
yarn install --immutable
yarn build
yarn typecheck
yarn test
```

`yarn test` runs the TypeScript suite on an in-memory Hardhat network. It covers Merkle tree capacity and root expiry, native pool payments and rollback, and Groth16 verification against a public proof and malformed inputs. Pool tests use a mock hasher and verifier. Verifier tests use the deployed Groth16 contract. Run `yarn coverage` to generate the Solidity coverage report.

## Deploy the verifier

Run `yarn deploy:simulate` to deploy the Confluxia Groth16 verifier to an in-memory Hardhat network. The `TAOConfluxia` pool takes the verifier address, a compatible MiMC hasher address, its denomination in EVM wei (1 TAO = 10¹⁸ wei), and the tree height used by the proof circuit. [Bittensor EVM units](https://www.bittensor.com/docs/guides/evm)

For a local JSON-RPC deployment, start `yarn node:local` in one terminal and run `yarn deploy:local` from another. Inspect the deployment with `yarn hardhat ignition status chain-31337`. Restarting the local node starts a fresh chain. If you deploy after a restart, use a new deployment ID, for example `yarn deploy:local --deployment-id local-verifier-2`.

## ConfluxiaMinerPool

Deploy `ConfluxiaMinerPool` with the verifier, MiMC hasher, denomination, tree height, fee owner, and EVM treasury. The owner and treasury are fixed at deployment. Each EVM user can call `setMiner(bytes32)` to record a Bittensor miner's hotkey for their own wallet. Use `btcli evm pubkey <SS58>` to convert the hotkey to its raw public key. Passing zero clears the public selection. [Bittensor public key format](https://www.bittensor.com/docs/guides/evm/read-chain-state)

The fee starts at zero. The owner can call `setWithdrawalFeeBps` with `0` through `10` basis points (0% through 0.1%). `protocolFee()` quotes the fee in wei at the current rate. When a withdrawal executes, the recipient gets the denomination minus the proof-bound relayer fee and the protocol fee. The protocol fee rounds down to whole wei and accrues separately. Anyone can call `claimProtocolFees()` to send the accrued amount to the treasury.

## Deploy to Bittensor EVM

| Hardhat network | Chain ID | RPC URL |
| --- | ---: | --- |
| `bittensorMainnet` | 964 | `https://lite.chain.opentensor.ai` |
| `bittensorTestnet` | 945 | `https://test.chain.opentensor.ai` |

Set the key for a funded Bittensor EVM account on the network you will use. These commands deploy the verifier. [Bittensor EVM networks](https://www.bittensor.com/docs/guides/evm)

```sh
# Testnet
yarn hardhat keystore set BITTENSOR_TESTNET_PRIVATE_KEY
yarn deploy:bittensor:testnet

# Mainnet
yarn hardhat keystore set BITTENSOR_MAINNET_PRIVATE_KEY
yarn deploy:bittensor:mainnet
```

The verifier uses Bittensor's BN254 addition precompile at `0x09` on both Bittensor chains. It uses the standard Ethereum address `0x06` on other chains. [Bittensor precompile addresses](https://guides.learnbittensor.org/evm-tutorials/examples)

## Deploy to Sepolia

Use the Hardhat keystore to configure a Sepolia RPC URL and a funded testnet account. Add an Etherscan API key if you want to verify the source.

```sh
yarn hardhat keystore set SEPOLIA_RPC_URL
yarn hardhat keystore set SEPOLIA_PRIVATE_KEY
yarn hardhat keystore set ETHERSCAN_API_KEY
yarn deploy:sepolia --verify
```

Run `yarn deploy:sepolia` to deploy without source verification. Ignition records deployed addresses and its deployment journal in `ignition/deployments/chain-11155111/`. Rerunning the same command uses that journal to resume the deployment.
