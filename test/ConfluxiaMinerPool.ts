import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { artifacts, network } from "hardhat";
import {
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  maxUint256,
  parseEther,
  parseAbi,
  parseEventLogs,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";

const { viem, networkHelpers } = await network.create("default");
const publicClient = await viem.getPublicClient();
const denomination = parseEther("1");
const treeHeight = 20;
const maxFee = denomination / 1_000n;
const relayerFee = parseEther("0.01");
const word = (value: bigint) => toHex(value, { size: 32 });

async function deployPools() {
  const hasher = await viem.deployContract("MockFieldHasher");
  const verifier = await viem.deployContract("MockInputVerifier");
  const [deployer, owner, recipient, relayer, treasury] = await viem.getWalletClients();
  const minerPool = await viem.deployContract("ConfluxiaMinerPool", [owner.account.address, treasury.account.address]);
  const taoArgs = [verifier.address, hasher.address, denomination, treeHeight, minerPool.address] as const;
  const taoPool = await viem.deployContract("TAOConfluxia", taoArgs);
  return { minerPool, taoPool, taoArgs, deployer, owner, recipient, relayer, treasury };
}

function withdrawalArgs(root: Hex, nullifier: Hex, recipient: Address, relayer: Address, fee = relayerFee) {
  const proof = encodeAbiParameters([{ type: "uint256[6]" }], [[
    BigInt(root), BigInt(nullifier), BigInt(recipient), BigInt(relayer), fee, 0n,
  ]]);
  return [proof, root, nullifier, recipient, relayer, fee, 0n] as const;
}

describe("ConfluxiaMinerPool", () => {
  test("rejects legacy miner-link calls and omits the link event from its ABI", async () => {
    const { minerPool, recipient } = await networkHelpers.loadFixture(deployPools);
    const userAddress = getAddress(recipient.account.address);
    const legacyAbi = parseAbi([
      "function setMiner(bytes32 miner)",
      "function minerOf(address user) view returns (bytes32)",
    ]);
    const formerCalls = [
      encodeFunctionData({ abi: legacyAbi, functionName: "setMiner", args: [word(1n)] }),
      encodeFunctionData({ abi: legacyAbi, functionName: "minerOf", args: [userAddress] }),
    ];
    for (const data of formerCalls) {
      await viem.assertions.revert(publicClient.call({ account: userAddress, to: minerPool.address, data }));
    }
    const removedNames = new Set(["setMiner", "minerOf", "MinerSelected"]);
    assert.ok(minerPool.abi.every((entry) => !("name" in entry && removedNames.has(entry.name))));
  });

  test("starts at zero and lets only the owner set the shared rate from zero to ten basis points", async () => {
    const { minerPool, deployer, owner, recipient, treasury } = await networkHelpers.loadFixture(deployPools);
    assert.equal(getAddress(await minerPool.read.owner()), getAddress(owner.account.address));
    assert.equal(getAddress(await minerPool.read.feeTreasury()), getAddress(treasury.account.address));
    assert.equal(await minerPool.read.withdrawalFeeBps(), 0);
    assert.equal(await minerPool.read.protocolFee([denomination]), 0n);
    assert.equal(await minerPool.read.MAX_WITHDRAWAL_FEE_BPS(), 10);

    for (const { account } of [deployer, recipient, treasury]) {
      await viem.assertions.revertWith(
        minerPool.write.setWithdrawalFeeBps([10], { account }), "Ownable: caller is not the owner",
      );
    }
    await viem.assertions.revertWithCustomErrorWithArgs(
      minerPool.write.setWithdrawalFeeBps([11], { account: owner.account }), minerPool, "FeeAboveMaximum", [11],
    );
    await viem.assertions.emitWithArgs(
      minerPool.write.setWithdrawalFeeBps([10], { account: owner.account }),
      minerPool, "WithdrawalFeeUpdated", [0, 10],
    );
    assert.equal(await minerPool.read.protocolFee([denomination]), maxFee);
    await minerPool.write.setWithdrawalFeeBps([0], { account: owner.account });
    assert.equal(await minerPool.read.protocolFee([denomination]), 0n);
  });

  test("transfers control of the fee rate and treasury through OpenZeppelin ownership", async () => {
    const { minerPool, owner, recipient, relayer, treasury } = await networkHelpers.loadFixture(deployPools);
    const nextOwner = getAddress(recipient.account.address);
    const nextTreasury = getAddress(relayer.account.address);
    await viem.assertions.revertWith(
      minerPool.write.transferOwnership([nextOwner], { account: treasury.account }), "Ownable: caller is not the owner",
    );
    await viem.assertions.revertWith(
      minerPool.write.transferOwnership([zeroAddress], { account: owner.account }), "Ownable: new owner is the zero address",
    );
    await viem.assertions.emitWithArgs(
      minerPool.write.transferOwnership([nextOwner], { account: owner.account }),
      minerPool, "OwnershipTransferred", [getAddress(owner.account.address), nextOwner],
    );
    assert.equal(await minerPool.read.owner(), nextOwner);
    await viem.assertions.revertWith(
      minerPool.write.setWithdrawalFeeBps([5], { account: owner.account }), "Ownable: caller is not the owner",
    );
    await viem.assertions.revertWith(
      minerPool.write.setFeeTreasury([nextTreasury], { account: owner.account }), "Ownable: caller is not the owner",
    );
    await minerPool.write.setWithdrawalFeeBps([5], { account: recipient.account });
    assert.equal(await minerPool.read.withdrawalFeeBps(), 5);
    await viem.assertions.emitWithArgs(
      minerPool.write.setFeeTreasury([nextTreasury], { account: recipient.account }),
      minerPool, "FeeTreasuryUpdated", [getAddress(treasury.account.address), nextTreasury],
    );
    assert.equal(await minerPool.read.feeTreasury(), nextTreasury);
  });

  test("freezes the fee rate and treasury when the owner renounces ownership", async () => {
    const { minerPool, owner, recipient } = await networkHelpers.loadFixture(deployPools);
    await minerPool.write.setWithdrawalFeeBps([5], { account: owner.account });
    await viem.assertions.revertWith(
      minerPool.write.renounceOwnership({ account: recipient.account }), "Ownable: caller is not the owner",
    );
    await viem.assertions.emitWithArgs(
      minerPool.write.renounceOwnership({ account: owner.account }),
      minerPool, "OwnershipTransferred", [getAddress(owner.account.address), zeroAddress],
    );
    assert.equal(await minerPool.read.owner(), zeroAddress);
    await viem.assertions.revertWith(
      minerPool.write.setWithdrawalFeeBps([0], { account: owner.account }), "Ownable: caller is not the owner",
    );
    await viem.assertions.revertWith(
      minerPool.write.setFeeTreasury([recipient.account.address], { account: owner.account }),
      "Ownable: caller is not the owner",
    );
    assert.equal(await minerPool.read.withdrawalFeeBps(), 5);
  });

  test("rejects a zero owner, a zero treasury, and its own address as treasury", async () => {
    const { deployer, minerPool, owner, treasury } = await networkHelpers.loadFixture(deployPools);
    const account = deployer.account.address;
    const nonce = await publicClient.getTransactionCount({ address: account });
    const ownAddress = getContractAddress({ from: account, nonce: BigInt(nonce) });
    const { bytecode } = await artifacts.readArtifact("ConfluxiaMinerPool");
    const cases = [
      [zeroAddress, treasury.account.address, "InvalidOwner"],
      [owner.account.address, zeroAddress, "InvalidTreasury"],
      [owner.account.address, ownAddress, "InvalidTreasury"],
    ] as const;

    for (const [feeOwner, feeTreasury, expectedError] of cases) {
      const data = encodeDeployData({ abi: minerPool.abi, bytecode, args: [feeOwner, feeTreasury] });
      await viem.assertions.revertWithCustomError(publicClient.call({ account, data }), minerPool, expectedError);
    }
  });

  test("rejects treasury updates by non-owners and invalid treasury addresses", async () => {
    const { minerPool, owner, recipient, treasury } = await networkHelpers.loadFixture(deployPools);
    await viem.assertions.revertWith(
      minerPool.write.setFeeTreasury([recipient.account.address], { account: treasury.account }),
      "Ownable: caller is not the owner",
    );
    for (const address of [zeroAddress, minerPool.address]) {
      await viem.assertions.revertWithCustomError(
        minerPool.write.setFeeTreasury([address], { account: owner.account }), minerPool, "InvalidTreasury",
      );
    }
    assert.equal(getAddress(await minerPool.read.feeTreasury()), getAddress(treasury.account.address));
  });

  test("recovers accrued fees by replacing a treasury that rejects payment", async () => {
    const { minerPool, taoPool, owner, recipient, relayer, treasury } = await networkHelpers.loadFixture(deployPools);
    const refusingTreasury = await viem.deployContract("BadRecipient");
    const initialTreasury = getAddress(treasury.account.address);
    const nextTreasury = getAddress(relayer.account.address);

    await minerPool.write.setWithdrawalFeeBps([10], { account: owner.account });
    await taoPool.write.deposit([word(1n)], { value: denomination });
    const root = await taoPool.read.getLastRoot();
    await taoPool.write.withdraw(withdrawalArgs(root, word(11n), recipient.account.address, relayer.account.address));
    await viem.assertions.emitWithArgs(
      minerPool.write.setFeeTreasury([refusingTreasury.address], { account: owner.account }),
      minerPool, "FeeTreasuryUpdated", [initialTreasury, getAddress(refusingTreasury.address)],
    );
    await viem.assertions.revertWithCustomError(minerPool.write.claimProtocolFees(), minerPool, "TreasuryTransferFailed");
    assert.equal(await minerPool.read.accruedProtocolFees(), maxFee);

    await minerPool.write.setFeeTreasury([nextTreasury], { account: owner.account });
    assert.equal(await minerPool.read.accruedProtocolFees(), maxFee);
    const claim = await minerPool.write.claimProtocolFees({ account: recipient.account });
    await viem.assertions.emitWithArgs(claim, minerPool, "ProtocolFeesClaimed", [nextTreasury, maxFee]);
    await viem.assertions.balancesHaveChanged(claim, [
      { address: initialTreasury, amount: 0n },
      { address: refusingTreasury.address, amount: 0n },
      { address: nextTreasury, amount: maxFee },
    ]);
    assert.equal(await minerPool.read.accruedProtocolFees(), 0n);
  });

  test("records the actual claim recipient when the treasury updates its address during payment", async () => {
    const { treasury } = await networkHelpers.loadFixture(deployPools);
    const rotatingTreasury = await viem.deployContract("RotatingFeeTreasury");
    const minerPool = await viem.deployContract("ConfluxiaMinerPool", [rotatingTreasury.address, rotatingTreasury.address]);
    const newTreasury = getAddress(treasury.account.address);
    const claimRecipient = getAddress(rotatingTreasury.address);
    await rotatingTreasury.write.configure([minerPool.address, newTreasury]);
    await minerPool.write.accrueProtocolFee({ value: maxFee });

    const claim = await minerPool.write.claimProtocolFees();
    await viem.assertions.emitWithArgs(claim, minerPool, "FeeTreasuryUpdated", [claimRecipient, newTreasury]);
    await viem.assertions.emitWithArgs(claim, minerPool, "ProtocolFeesClaimed", [claimRecipient, maxFee]);
    await viem.assertions.balancesHaveChanged(claim, [
      { address: claimRecipient, amount: maxFee },
      { address: newTreasury, amount: 0n },
    ]);
    assert.equal(await minerPool.read.feeTreasury(), newTreasury);
    assert.equal(await minerPool.read.accruedProtocolFees(), 0n);
  });

  test("rounds fee quotes down and handles uint256.max without overflow", async () => {
    const { minerPool, owner } = await networkHelpers.loadFixture(deployPools);
    await minerPool.write.setWithdrawalFeeBps([10], { account: owner.account });
    for (const [amount, expected] of [[0n, 0n], [999n, 0n], [1_501n, 1n], [maxUint256, maxUint256 / 1_000n]]) {
      assert.equal(await minerPool.read.protocolFee([amount]), expected);
    }
  });

  test("rejects a fee contribution without native currency", async () => {
    const { minerPool } = await networkHelpers.loadFixture(deployPools);
    await viem.assertions.revertWithCustomError(minerPool.write.accrueProtocolFee(), minerPool, "EmptyProtocolFee");
    assert.equal(await minerPool.read.accruedProtocolFees(), 0n);
  });

  test("aggregates fees from two denominations while each TAO pool keeps its own deposits and notes", async () => {
    const { minerPool, taoPool, taoArgs, owner, recipient, relayer, treasury } = await networkHelpers.loadFixture(deployPools);
    const [verifier, hasher, , height] = taoArgs;
    const largerDenomination = parseEther("10");
    const largerPool = await viem.deployContract(
      "TAOConfluxia", [verifier, hasher, largerDenomination, height, minerPool.address],
    );
    const recipientAddress = recipient.account.address;
    const relayerAddress = relayer.account.address;
    const treasuryAddress = getAddress(treasury.account.address);
    for (const pool of [taoPool, largerPool]) {
      assert.equal(getAddress(await pool.read.minerPool()), getAddress(minerPool.address));
    }

    await taoPool.write.deposit([word(1n)], { value: denomination });
    await taoPool.write.deposit([word(2n)], { value: denomination });
    await largerPool.write.deposit([word(3n)], { value: largerDenomination });
    const root = await taoPool.read.getLastRoot();
    const largerRoot = await largerPool.read.getLastRoot();
    assert.equal(await largerPool.read.isKnownRoot([root]), false);
    await minerPool.write.setWithdrawalFeeBps([10], { account: owner.account });

    const nullifier = word(11n);
    const first = await taoPool.write.withdraw(withdrawalArgs(root, nullifier, recipientAddress, relayerAddress));
    await viem.assertions.emitWithArgs(first, minerPool, "ProtocolFeeAccrued", [getAddress(taoPool.address), maxFee]);
    await viem.assertions.balancesHaveChanged(first, [
      { address: taoPool.address, amount: -denomination },
      { address: largerPool.address, amount: 0n },
      { address: minerPool.address, amount: maxFee },
      { address: recipientAddress, amount: denomination - maxFee - relayerFee },
      { address: relayerAddress, amount: relayerFee },
      { address: treasuryAddress, amount: 0n },
    ]);
    assert.equal(await taoPool.read.isSpent([nullifier]), true);
    assert.equal(await largerPool.read.isSpent([nullifier]), false);

    const largerFee = largerDenomination / 1_000n;
    const second = await largerPool.write.withdraw(withdrawalArgs(largerRoot, word(12n), recipientAddress, relayerAddress));
    await viem.assertions.emitWithArgs(second, minerPool, "ProtocolFeeAccrued", [getAddress(largerPool.address), largerFee]);
    await viem.assertions.balancesHaveChanged(second, [
      { address: largerPool.address, amount: -largerDenomination },
      { address: minerPool.address, amount: largerFee },
      { address: recipientAddress, amount: largerDenomination - largerFee - relayerFee },
    ]);

    await minerPool.write.setWithdrawalFeeBps([0], { account: owner.account });
    const combinedFees = maxFee + largerFee;
    assert.equal(await minerPool.read.accruedProtocolFees(), combinedFees);
    const claim = await minerPool.write.claimProtocolFees({ account: recipient.account });
    await viem.assertions.emitWithArgs(claim, minerPool, "ProtocolFeesClaimed", [treasuryAddress, combinedFees]);
    await viem.assertions.balancesHaveChanged(claim, [
      { address: treasuryAddress, amount: combinedFees },
      { address: minerPool.address, amount: -combinedFees },
    ]);
    assert.equal(await minerPool.read.accruedProtocolFees(), 0n);
    assert.equal(await publicClient.getBalance({ address: taoPool.address }), denomination);

    const third = await taoPool.write.withdraw(withdrawalArgs(root, word(13n), recipientAddress, relayerAddress));
    await viem.assertions.balancesHaveChanged(third, [
      { address: taoPool.address, amount: -denomination },
      { address: recipientAddress, amount: denomination - relayerFee },
    ]);
    assert.equal(await minerPool.read.accruedProtocolFees(), 0n);
  });

  test("charges zero wei below the rounding threshold and one wei at the threshold", async () => {
    const { minerPool, taoArgs, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPools);
    const [verifier, hasher, , height] = taoArgs;
    await minerPool.write.setWithdrawalFeeBps([10], { account: owner.account });
    for (const [amount, expectedFee] of [[999n, 0n], [1_000n, 1n]]) {
      const pool = await viem.deployContract("TAOConfluxia", [verifier, hasher, amount, height, minerPool.address]);
      await pool.write.deposit([word(1n)], { value: amount });
      const root = await pool.read.getLastRoot();
      const withdrawal = withdrawalArgs(root, word(11n), recipient.account.address, relayer.account.address, 0n);
      const hash = await pool.write.withdraw(withdrawal);
      await viem.assertions.balancesHaveChanged(hash, [
        { address: recipient.account.address, amount: amount - expectedFee },
        { address: pool.address, amount: -amount },
        { address: minerPool.address, amount: expectedFee },
      ]);
      assert.equal(await minerPool.read.accruedProtocolFees(), expectedFee);
      const { logs } = await publicClient.waitForTransactionReceipt({ hash });
      const events = parseEventLogs({ abi: minerPool.abi, logs, eventName: "ProtocolFeeAccrued" });
      assert.deepEqual(events.map((event) => event.args.amount), expectedFee === 0n ? [] : [expectedFee]);
    }
  });

  test("applies the rate in force at withdrawal and preserves earlier fee accruals", async () => {
    const { minerPool, taoPool, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPools);
    const recipientAddress = recipient.account.address;
    const relayerAddress = relayer.account.address;
    const poolAddress = getAddress(taoPool.address);
    await taoPool.write.deposit([word(1n)], { value: denomination });
    await taoPool.write.deposit([word(2n)], { value: denomination });
    const root = await taoPool.read.getLastRoot();
    const first = withdrawalArgs(root, word(11n), recipientAddress, relayerAddress);
    const second = withdrawalArgs(root, word(12n), recipientAddress, relayerAddress);

    await minerPool.write.setWithdrawalFeeBps([1], { account: owner.account });
    const firstFee = denomination / 10_000n;
    await viem.assertions.emitWithArgs(
      taoPool.write.withdraw(first), minerPool, "ProtocolFeeAccrued", [poolAddress, firstFee],
    );
    await minerPool.write.setWithdrawalFeeBps([5], { account: owner.account });
    await viem.assertions.revertWith(taoPool.write.withdraw(first), "The note has been already spent");
    assert.equal(await minerPool.read.accruedProtocolFees(), firstFee);

    const secondFee = 5n * firstFee;
    const hash = await taoPool.write.withdraw(second);
    await viem.assertions.emitWithArgs(hash, minerPool, "ProtocolFeeAccrued", [poolAddress, secondFee]);
    await viem.assertions.balancesHaveChanged(hash, [{ address: recipientAddress, amount: denomination - relayerFee - secondFee }]);
    assert.equal(await minerPool.read.accruedProtocolFees(), firstFee + secondFee);
  });

  test("rejects combined fees above the denomination and accepts the exact bound", async () => {
    const { minerPool, taoPool, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPools);
    await taoPool.write.deposit([word(1n)], { value: denomination });
    const root = await taoPool.read.getLastRoot();
    const nullifier = word(11n);
    await minerPool.write.setWithdrawalFeeBps([10], { account: owner.account });
    const maximumRelayerFee = denomination - maxFee;
    const args = (fee: bigint) => withdrawalArgs(root, nullifier, recipient.account.address, relayer.account.address, fee);
    await viem.assertions.revertWithCustomError(
      taoPool.write.withdraw(args(maximumRelayerFee + 1n)), taoPool, "CombinedFeesExceedDenomination",
    );
    assert.equal(await taoPool.read.isSpent([nullifier]), false);
    assert.equal(await minerPool.read.accruedProtocolFees(), 0n);

    const hash = await taoPool.write.withdraw(args(maximumRelayerFee));
    await viem.assertions.balancesHaveChanged(hash, [
      { address: relayer.account.address, amount: maximumRelayerFee },
      { address: recipient.account.address, amount: 0n },
      { address: minerPool.address, amount: maxFee },
    ]);
    assert.equal(await taoPool.read.isSpent([nullifier]), true);
    assert.equal(await minerPool.read.accruedProtocolFees(), maxFee);
  });

  test("rolls back forwarded fees and preserves earlier accruals when a withdrawal fails", async () => {
    const { minerPool, taoPool, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPools);
    const badRecipient = await viem.deployContract("BadRecipient");
    const recipientAddress = recipient.account.address;
    const relayerAddress = relayer.account.address;
    await minerPool.write.setWithdrawalFeeBps([10], { account: owner.account });
    await taoPool.write.deposit([word(1n)], { value: denomination });
    await taoPool.write.deposit([word(2n)], { value: denomination });
    const root = await taoPool.read.getLastRoot();
    await taoPool.write.withdraw(withdrawalArgs(root, word(11n), recipientAddress, relayerAddress));

    const nullifier = word(12n);
    const valid = withdrawalArgs(root, nullifier, recipientAddress, relayerAddress);
    const [, ...inputs] = valid;
    const rejectedRecipient = withdrawalArgs(root, nullifier, badRecipient.address, relayerAddress);
    const rejectedRelayer = withdrawalArgs(root, nullifier, recipientAddress, badRecipient.address);
    await viem.assertions.revertWith(taoPool.write.withdraw(["0x", ...inputs]), "Invalid withdraw proof");
    await viem.assertions.revertWith(taoPool.write.withdraw(rejectedRecipient), "payment to _recipient did not go thru");
    await viem.assertions.revertWith(taoPool.write.withdraw(rejectedRelayer), "payment to _relayer did not go thru");
    assert.equal(await taoPool.read.isSpent([nullifier]), false);
    assert.equal(await minerPool.read.accruedProtocolFees(), maxFee);
    assert.equal(await publicClient.getBalance({ address: minerPool.address }), maxFee);
    assert.equal(await publicClient.getBalance({ address: taoPool.address }), denomination);

    await taoPool.write.withdraw(valid);
    assert.equal(await taoPool.read.isSpent([nullifier]), true);
    assert.equal(await minerPool.read.accruedProtocolFees(), 2n * maxFee);
  });

  test("retries a failed treasury claim, blocks reentry, and pays only tracked fees", async () => {
    const { taoArgs, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPools);
    const treasury = await viem.deployContract("ReentrantFeeTreasury");
    const minerPool = await viem.deployContract("ConfluxiaMinerPool", [owner.account.address, treasury.address]);
    const [verifier, hasher, amount, height] = taoArgs;
    const taoPool = await viem.deployContract("TAOConfluxia", [verifier, hasher, amount, height, minerPool.address]);
    const excessBalance = 7n;
    await networkHelpers.setBalance(minerPool.address, excessBalance);
    await viem.assertions.revertWithCustomError(minerPool.write.claimProtocolFees(), minerPool, "NoFeesToClaim");

    await minerPool.write.setWithdrawalFeeBps([10], { account: owner.account });
    await taoPool.write.deposit([word(1n)], { value: denomination });
    const root = await taoPool.read.getLastRoot();
    await taoPool.write.withdraw(withdrawalArgs(root, word(11n), recipient.account.address, relayer.account.address));
    await viem.assertions.revertWithCustomError(minerPool.write.claimProtocolFees(), minerPool, "TreasuryTransferFailed");
    assert.equal(await minerPool.read.accruedProtocolFees(), maxFee);
    assert.equal(await publicClient.getBalance({ address: treasury.address }), 0n);

    await treasury.write.acceptPaymentsFrom([minerPool.address]);
    const claim = await minerPool.write.claimProtocolFees();
    await viem.assertions.balancesHaveChanged(claim, [
      { address: treasury.address, amount: maxFee },
      { address: minerPool.address, amount: -maxFee },
    ]);
    assert.equal(await treasury.read.reentryError(), "ReentrancyGuard: reentrant call");
    assert.equal(await minerPool.read.accruedProtocolFees(), 0n);
    assert.equal(await publicClient.getBalance({ address: minerPool.address }), excessBalance);
    await viem.assertions.revertWithCustomError(minerPool.write.claimProtocolFees(), minerPool, "NoFeesToClaim");
  });
});

describe("ConfluxiaMinerPool on Bittensor", () => {
  for (const chainId of [945, 964]) {
    test(`settles and claims only whole rao on chain ${chainId}`, async () => {
      // Hardhat transfers exact wei. The chain ID activates the contract's Bittensor precision checks.
      const { viem: bittensorViem } = await network.create({ network: "default", override: { chainId } });
      const client = await bittensorViem.getPublicClient();
      const [owner, recipient, relayer, treasury] = await bittensorViem.getWalletClients();
      const minerPool = await bittensorViem.deployContract("ConfluxiaMinerPool", [owner.account.address, treasury.account.address]);
      const weiPerRao = 1_000_000_000n;
      assert.equal(await client.getChainId(), chainId);

      await minerPool.write.accrueProtocolFee({ value: weiPerRao });
      for (const value of [weiPerRao - 1n, weiPerRao + 1n]) {
        await bittensorViem.assertions.revertWithCustomError(
          minerPool.write.accrueProtocolFee({ value }),
          minerPool,
          "InvalidProtocolFeePrecision",
        );
      }
      assert.equal(await minerPool.read.accruedProtocolFees(), weiPerRao);
      assert.equal(await client.getBalance({ address: minerPool.address }), weiPerRao);

      const poolDenomination = 1_501n * weiPerRao;
      const hasher = await bittensorViem.deployContract("MockFieldHasher");
      const verifier = await bittensorViem.deployContract("MockInputVerifier");
      const pool = await bittensorViem.deployContract("TAOConfluxia", [
        verifier.address, hasher.address, poolDenomination, treeHeight, minerPool.address,
      ]);
      await minerPool.write.setWithdrawalFeeBps([10]);
      assert.equal(await minerPool.read.protocolFee([999n * weiPerRao]), 0n);
      assert.equal(await minerPool.read.protocolFee([poolDenomination]), weiPerRao);

      await pool.write.deposit([word(1n)], { value: poolDenomination });
      const root = await pool.read.getLastRoot();
      const withdrawal = await pool.write.withdraw(withdrawalArgs(root, word(11n), recipient.account.address, relayer.account.address, 0n));
      await bittensorViem.assertions.balancesHaveChanged(withdrawal, [
        { address: minerPool.address, amount: weiPerRao },
        { address: recipient.account.address, amount: poolDenomination - weiPerRao },
      ]);

      const settledFees = 2n * weiPerRao;
      assert.equal(await minerPool.read.accruedProtocolFees(), settledFees);
      const claim = await minerPool.write.claimProtocolFees();
      await bittensorViem.assertions.emitWithArgs(claim, minerPool, "ProtocolFeesClaimed", [
        getAddress(treasury.account.address), settledFees,
      ]);
      await bittensorViem.assertions.balancesHaveChanged(claim, [
        { address: treasury.account.address, amount: settledFees },
        { address: minerPool.address, amount: -settledFees },
      ]);
      assert.equal(await minerPool.read.accruedProtocolFees(), 0n);
    });
  }
});
