import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config, globalOptions, network } from "hardhat";
import { getAddress, isAddress, isAddressEqual, parseAbi, parseEventLogs, zeroAddress } from "viem";

import { paceBittensorRpc } from "./bittensor-rpc.js";

const minerPoolAbi = parseAbi([
  "function owner() view returns (address)",
  "function withdrawalFeeBps() view returns (uint16)",
  "function setWithdrawalFeeBps(uint16 feeBps)",
  "event WithdrawalFeeUpdated(uint16 previousFeeBps, uint16 newFeeBps)",
]);

export default async function updateWithdrawalFee({ feeBps: requestedFee }: { feeBps: string }) {
  const networkName = globalOptions.network;
  if (networkName !== "bittensorTestnet" && networkName !== "bittensorMainnet") {
    throw new Error("Select bittensorTestnet or bittensorMainnet to update the withdrawal fee");
  }

  const isTestnet = networkName === "bittensorTestnet";
  const chainId = isTestnet ? 945 : 964;
  const envPrefix = isTestnet ? "CONFLUXIA_TESTNET" : "CONFLUXIA_MAINNET";
  if (!/^(?:[0-9]|10)$/.test(requestedFee)) {
    throw new Error("Pass the withdrawal fee as a whole number from 0 to 10 basis points");
  }
  const feeBps = Number(requestedFee);

  const addressKey = `${envPrefix}_MINER_POOL_ADDRESS`;
  const addressesPath = join(config.paths.ignition, "deployments", `chain-${chainId}`, "deployed_addresses.json");
  let address = process.env[addressKey]?.trim();
  if (!address && existsSync(addressesPath)) {
    const addresses = JSON.parse(readFileSync(addressesPath, "utf8")) as Record<string, unknown>;
    const recordedAddress = addresses[`Confluxia${isTestnet ? "Testnet" : "Mainnet"}#ConfluxiaMinerPool`];
    if (typeof recordedAddress === "string") address = recordedAddress;
  }
  if (!address || !isAddress(address) || isAddressEqual(address, zeroAddress)) {
    throw new Error(`Set ${addressKey} in .env to a valid miner pool address or use a completed Ignition deployment`);
  }
  const minerPool = { address: getAddress(address), abi: minerPoolAbi };

  paceBittensorRpc(networkName);
  const connection = await network.create(networkName);
  try {
    const publicClient = await connection.viem.getPublicClient();
    if (await publicClient.getChainId() !== chainId) {
      throw new Error(`The ${networkName} RPC must report chain ID ${chainId}`);
    }
    const currentFee = await publicClient.readContract({ ...minerPool, functionName: "withdrawalFeeBps" });
    if (currentFee === feeBps) {
      console.log(`${networkName} miner pool ${minerPool.address} already charges ${feeBps} bps`);
      return;
    }

    const [walletClient] = await connection.viem.getWalletClients();
    const owner = await publicClient.readContract({ ...minerPool, functionName: "owner" });
    if (!walletClient || !isAddressEqual(walletClient.account.address, owner)) {
      throw new Error(`Use the private key for the miner pool owner ${owner} on ${networkName}`);
    }

    const { request } = await publicClient.simulateContract({
      ...minerPool,
      functionName: "setWithdrawalFeeBps",
      args: [feeBps],
      account: walletClient.account,
    });
    const hash = await walletClient.writeContract(request);
    console.log(`Submitted ${networkName} fee update for ${minerPool.address}: ${hash}`);

    const receipt = await publicClient.waitForTransactionReceipt({ hash, pollingInterval: 12_000 });
    const feeUpdates = parseEventLogs({ abi: minerPoolAbi, eventName: "WithdrawalFeeUpdated", logs: receipt.logs });
    const update = feeUpdates.find((event) => isAddressEqual(event.address, minerPool.address));
    if (receipt.status !== "success" || update?.args.newFeeBps !== feeBps) {
      throw new Error(`Transaction ${hash} did not confirm the requested fee of ${feeBps} bps`);
    }
    console.log(`Confirmed ${update.args.previousFeeBps} bps → ${update.args.newFeeBps} bps`);
  } finally {
    await connection.close();
  }
}
