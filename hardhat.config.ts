import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import hardhatToolboxViem from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig, task } from "hardhat/config";

const envFile = new URL("./.env", import.meta.url);
if (existsSync(envFile)) {
  loadEnvFile(envFile);
}

export default defineConfig({
  plugins: [hardhatToolboxViem],
  tasks: [
    task("update-withdrawal-fee", "Manage the shared withdrawal fee schedule")
      .addPositionalArgument({ name: "operation", description: "Fee rate (0 to 10 bps), status, execute, or cancel" })
      .setAction(() => import("./scripts/update-withdrawal-fee.js"))
      .build(),
  ],
  solidity: {
    version: "0.8.24",
    settings: {
      evmVersion: "cancun",
      optimizer: { enabled: true, runs: 200 },
    },
  },
  networks: {
    localhost: {
      type: "http",
      chainType: "l1",
      chainId: 31337,
      url: "http://127.0.0.1:8545",
    },
    bittensorMainnet: {
      type: "http",
      chainType: "l1",
      chainId: 964,
      url: process.env.BITTENSOR_MAINNET_RPC_URL?.trim() || "https://lite.chain.opentensor.ai",
      accounts: [configVariable("BITTENSOR_MAINNET_PRIVATE_KEY")],
    },
    bittensorTestnet: {
      type: "http",
      chainType: "l1",
      chainId: 945,
      url: process.env.BITTENSOR_TESTNET_RPC_URL?.trim() || "https://test.chain.opentensor.ai",
      accounts: [configVariable("BITTENSOR_TESTNET_PRIVATE_KEY")],
    },
    sepolia: {
      type: "http",
      chainType: "l1",
      chainId: 11155111,
      url: configVariable("SEPOLIA_RPC_URL"),
      accounts: [configVariable("SEPOLIA_PRIVATE_KEY")],
    },
  },
  verify: {
    etherscan: {
      apiKey: configVariable("ETHERSCAN_API_KEY"),
    },
  },
});
