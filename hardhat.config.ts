import hardhatToolboxViem from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";

export default defineConfig({
  plugins: [hardhatToolboxViem],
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
      url: "https://lite.chain.opentensor.ai",
      accounts: [configVariable("BITTENSOR_MAINNET_PRIVATE_KEY")],
    },
    bittensorTestnet: {
      type: "http",
      chainType: "l1",
      chainId: 945,
      url: "https://test.chain.opentensor.ai",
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
