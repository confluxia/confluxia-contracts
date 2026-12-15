import { globalOptions, network } from "hardhat";
import { getAddress, isAddress, parseEther, zeroAddress } from "viem";

import { buildConfluxiaStack, poolDenominationsTao } from "../ignition/modules/ConfluxiaStack.js";
import { paceBittensorRpc } from "./bittensor-rpc.js";

const networkName = globalOptions.network;
if (networkName !== "bittensorTestnet" && networkName !== "bittensorMainnet") {
  throw new Error("Select bittensorTestnet or bittensorMainnet for this deployment");
}
const isTestnet = networkName === "bittensorTestnet";
const chainId = isTestnet ? 945 : 964;
const moduleId = isTestnet ? "ConfluxiaTestnet" : "ConfluxiaMainnet";
const envPrefix = isTestnet ? "CONFLUXIA_TESTNET" : "CONFLUXIA_MAINNET";

const treasuryKey = `${envPrefix}_TREASURY`;
const treasuryInput = process.env[treasuryKey]?.trim();
if (!treasuryInput || !isAddress(treasuryInput) || treasuryInput === zeroAddress) {
  throw new Error(`Set ${treasuryKey} in .env to a nonzero EVM address`);
}
const treasury = getAddress(treasuryInput);
const delegate = process.env[`${envPrefix}_DELEGATE`]?.trim();
if (!delegate || !/^0x[0-9a-f]{64}$/i.test(delegate) || BigInt(delegate) === 0n) {
  throw new Error(`Set ${envPrefix}_DELEGATE to the 32-byte delegation public key`);
}
const freezer = getAddress(process.env[`${envPrefix}_FREEZER`]?.trim() || zeroAddress);

paceBittensorRpc(networkName);
const { ignition, viem } = await network.create(networkName);
const client = await viem.getPublicClient();
if (await client.getChainId() !== chainId) {
  throw new Error(`The ${networkName} RPC must report chain ID ${chainId}`);
}

const deploymentModule = buildConfluxiaStack(moduleId);
const { verifier, hasher, feeManager, ...pools } = await ignition.deploy(deploymentModule, {
  config: { blockPollingInterval: 12_000 },
  parameters: { [moduleId]: { treasury, delegate, freezer } },
  displayUi: true,
});

const pool = pools[poolDenominationsTao[0]];
const emptyLeaf = await pool.read.zeros([0n]);
const hashedEmptyLeaf = await pool.read.hashLeftRight([hasher.address, emptyLeaf, emptyLeaf]);
if (hashedEmptyLeaf !== await pool.read.zeros([1n])) {
  throw new Error("The deployed MiMC hasher does not match the pool's empty nodes");
}

const poolAddresses = await Promise.all(poolDenominationsTao.map(async (denominationTao) => {
  const denominationPool = pools[denominationTao];
  if (await denominationPool.read.denomination() !== parseEther(denominationTao)) {
    throw new Error(`Unexpected denomination at pool ${denominationPool.address}`);
  }
  if (getAddress(await denominationPool.read.feeManager()) !== getAddress(feeManager.address)) {
    throw new Error(`Unexpected fee manager at pool ${denominationPool.address}`);
  }
  return { denominationTao, address: denominationPool.address };
}));

console.log({
  network: networkName,
  chainId,
  verifier: verifier.address,
  hasher: hasher.address,
  feeManager: feeManager.address,
  pools: poolAddresses,
});
