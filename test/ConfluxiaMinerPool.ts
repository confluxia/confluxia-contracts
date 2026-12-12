import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { artifacts, network } from "hardhat";
import {
  encodeAbiParameters,
  encodeDeployData,
  getAddress,
  getContractAddress,
  maxUint256,
  parseEther,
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
const maxFee = denomination / 1_000n;
const relayerFee = parseEther("0.01");
const word = (value: bigint) => toHex(value, { size: 32 });

async function deployPool() {
  const hasher = await viem.deployContract("MockFieldHasher");
  const verifier = await viem.deployContract("MockInputVerifier");
  const [deployer, owner, recipient, relayer, treasury] = await viem.getWalletClients();
  const poolArgs = [verifier.address, hasher.address, denomination, 6, owner.account.address, treasury.account.address] as const;
  const pool = await viem.deployContract("ConfluxiaMinerPool", poolArgs);
  return { pool, poolArgs, deployer, owner, recipient, relayer, treasury };
}

function withdrawalArgs(root: Hex, nullifier: Hex, recipient: Address, relayer: Address, fee = relayerFee) {
  const proof = encodeAbiParameters([{ type: "uint256[6]" }], [[
    BigInt(root), BigInt(nullifier), BigInt(recipient), BigInt(relayer), fee, 0n,
  ]]);
  return [proof, root, nullifier, recipient, relayer, fee, 0n] as const;
}

describe("ConfluxiaMinerPool", () => {
  test("lets each EVM account select, replace, or clear its own hotkey", async () => {
    const { pool, recipient, relayer } = await networkHelpers.loadFixture(deployPool);
    const userAddress = getAddress(recipient.account.address);
    const firstMiner = word(1n);
    const secondMiner = word(2n);

    assert.equal(await pool.read.minerOf([userAddress]), zeroHash);
    await viem.assertions.emitWithArgs(
      pool.write.setMiner([firstMiner], { account: recipient.account }),
      pool, "MinerSelected", [userAddress, zeroHash, firstMiner],
    );
    await pool.write.setMiner([firstMiner], { account: relayer.account });
    await viem.assertions.emitWithArgs(
      pool.write.setMiner([secondMiner], { account: recipient.account }),
      pool, "MinerSelected", [userAddress, firstMiner, secondMiner],
    );
    assert.equal(await pool.read.minerOf([userAddress]), secondMiner);
    assert.equal(await pool.read.minerOf([relayer.account.address]), firstMiner);

    await viem.assertions.emitWithArgs(
      pool.write.setMiner([zeroHash], { account: recipient.account }),
      pool, "MinerSelected", [userAddress, secondMiner, zeroHash],
    );
    assert.equal(await pool.read.minerOf([userAddress]), zeroHash);
  });

  test("starts with a zero fee and lets only the owner set rates from zero through ten basis points", async () => {
    const { pool, owner, recipient, treasury } = await networkHelpers.loadFixture(deployPool);
    assert.equal(getAddress(await pool.read.owner()), getAddress(owner.account.address));
    assert.equal(getAddress(await pool.read.feeTreasury()), getAddress(treasury.account.address));
    assert.equal(await pool.read.withdrawalFeeBps(), 0);
    assert.equal(await pool.read.protocolFee(), 0n);
    assert.equal(await pool.read.MAX_WITHDRAWAL_FEE_BPS(), 10);

    await viem.assertions.revertWithCustomError(
      pool.write.setWithdrawalFeeBps([10], { account: recipient.account }), pool, "Unauthorized",
    );
    await viem.assertions.revertWithCustomErrorWithArgs(
      pool.write.setWithdrawalFeeBps([11], { account: owner.account }), pool, "FeeAboveMaximum", [11],
    );
    await viem.assertions.emitWithArgs(
      pool.write.setWithdrawalFeeBps([10], { account: owner.account }), pool, "WithdrawalFeeUpdated", [0, 10],
    );
    assert.equal(await pool.read.protocolFee(), maxFee);
    await pool.write.setWithdrawalFeeBps([0], { account: owner.account });
    assert.equal(await pool.read.protocolFee(), 0n);
  });

  test("rejects zero owner, zero treasury, and the pool itself as treasury", async () => {
    const { deployer, pool, poolArgs } = await networkHelpers.loadFixture(deployPool);
    const [verifier, hasher, amount, height, owner, treasury] = poolArgs;
    const account = deployer.account.address;
    const nonce = await publicClient.getTransactionCount({ address: account });
    const newPoolAddress = getContractAddress({ from: account, nonce: BigInt(nonce) });
    const { bytecode } = await artifacts.readArtifact("ConfluxiaMinerPool");
    const cases = [
      [zeroAddress, treasury, "InvalidOwner"],
      [owner, zeroAddress, "InvalidTreasury"],
      [owner, newPoolAddress, "InvalidTreasury"],
    ] as const;

    for (const [feeOwner, feeTreasury, expectedError] of cases) {
      const data = encodeDeployData({
        abi: pool.abi,
        bytecode,
        args: [verifier, hasher, amount, height, feeOwner, feeTreasury],
      });
      await viem.assertions.revertWithCustomError(publicClient.call({ account, data }), pool, expectedError);
    }
  });

  test("rounds down in wei and quotes the fee at uint256.max without overflow", async () => {
    const { poolArgs, owner } = await networkHelpers.loadFixture(deployPool);
    const [verifier, hasher, , height, ownerAddress, treasury] = poolArgs;
    for (const [amount, expected] of [[999n, 0n], [1_501n, 1n], [maxUint256, maxUint256 / 1_000n]]) {
      const pool = await viem.deployContract("ConfluxiaMinerPool", [verifier, hasher, amount, height, ownerAddress, treasury]);
      await pool.write.setWithdrawalFeeBps([10], { account: owner.account });
      assert.equal(await pool.read.protocolFee(), expected);
    }
  });

  test("charges zero wei below the rounding threshold and one wei at the threshold", async () => {
    const { poolArgs, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPool);
    const [verifier, hasher, , height, ownerAddress, treasury] = poolArgs;
    const recipientAddress = recipient.account.address;
    for (const [amount, expectedFee] of [[999n, 0n], [1_000n, 1n]]) {
      const pool = await viem.deployContract("ConfluxiaMinerPool", [verifier, hasher, amount, height, ownerAddress, treasury]);
      await pool.write.setWithdrawalFeeBps([10], { account: owner.account });
      await pool.write.deposit([word(1n)], { value: amount });
      const root = await pool.read.getLastRoot();
      const hash = await pool.write.withdraw(withdrawalArgs(root, word(11n), recipientAddress, relayer.account.address, 0n));
      await viem.assertions.balancesHaveChanged(hash, [
        { address: recipientAddress, amount: amount - expectedFee },
        { address: pool.address, amount: expectedFee - amount },
      ]);
      assert.equal(await pool.read.accruedProtocolFees(), expectedFee);

      const { logs } = await publicClient.waitForTransactionReceipt({ hash });
      const events = parseEventLogs({ abi: pool.abi, logs, eventName: "ProtocolFeeAccrued" });
      assert.deepEqual(events.map((event) => event.args.amount), expectedFee === 0n ? [] : [expectedFee]);
    }
  });

  test("applies the fee in force at withdrawal and keeps earlier accruals at their original amounts", async () => {
    const { pool, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPool);
    const recipientAddress = recipient.account.address;
    const relayerAddress = relayer.account.address;
    await pool.write.deposit([word(1n)], { value: denomination });
    await pool.write.deposit([word(2n)], { value: denomination });
    const root = await pool.read.getLastRoot();
    const first = withdrawalArgs(root, word(11n), recipientAddress, relayerAddress);
    const second = withdrawalArgs(root, word(12n), recipientAddress, relayerAddress);

    await pool.write.setWithdrawalFeeBps([1], { account: owner.account });
    const firstFee = denomination / 10_000n;
    await viem.assertions.emitWithArgs(pool.write.withdraw(first), pool, "ProtocolFeeAccrued", [firstFee]);

    await viem.assertions.emitWithArgs(
      pool.write.setWithdrawalFeeBps([5], { account: owner.account }), pool, "WithdrawalFeeUpdated", [1, 5],
    );
    await viem.assertions.revertWith(pool.write.withdraw(first), "The note has been already spent");
    assert.equal(await pool.read.accruedProtocolFees(), firstFee);

    const secondFee = 5n * firstFee;
    const hash = await pool.write.withdraw(second);
    await viem.assertions.emitWithArgs(hash, pool, "ProtocolFeeAccrued", [secondFee]);
    await viem.assertions.balancesHaveChanged(hash, [
      { address: recipientAddress, amount: denomination - relayerFee - secondFee },
    ]);
    assert.equal(await pool.read.accruedProtocolFees(), firstFee + secondFee);
  });

  test("accrues only the protocol fee and lets anyone pay it out to the fixed treasury", async () => {
    const { pool, owner, recipient, relayer, treasury } = await networkHelpers.loadFixture(deployPool);
    const recipientAddress = recipient.account.address;
    const relayerAddress = relayer.account.address;
    const treasuryAddress = getAddress(treasury.account.address);
    await viem.assertions.revertWithCustomError(pool.write.claimProtocolFees(), pool, "NoFeesToClaim");
    for (const leaf of [word(1n), word(2n), word(3n)]) {
      await pool.write.deposit([leaf], { value: denomination });
    }
    const root = await pool.read.getLastRoot();
    await pool.write.setWithdrawalFeeBps([10], { account: owner.account });

    for (const nullifier of [word(11n), word(12n)]) {
      const hash = await pool.write.withdraw(withdrawalArgs(root, nullifier, recipientAddress, relayerAddress));
      await viem.assertions.emitWithArgs(hash, pool, "ProtocolFeeAccrued", [maxFee]);
      await viem.assertions.balancesHaveChanged(hash, [
        { address: pool.address, amount: maxFee - denomination },
        { address: recipientAddress, amount: denomination - maxFee - relayerFee },
        { address: relayerAddress, amount: relayerFee },
        { address: treasuryAddress, amount: 0n },
      ]);
    }

    await pool.write.setWithdrawalFeeBps([0], { account: owner.account });
    assert.equal(await pool.read.accruedProtocolFees(), 2n * maxFee);
    const sweep = await pool.write.claimProtocolFees({ account: recipient.account });
    await viem.assertions.emitWithArgs(sweep, pool, "ProtocolFeesClaimed", [treasuryAddress, 2n * maxFee]);
    await viem.assertions.balancesHaveChanged(sweep, [
      { address: treasuryAddress, amount: 2n * maxFee },
      { address: pool.address, amount: -2n * maxFee },
    ]);
    assert.equal(await pool.read.accruedProtocolFees(), 0n);
    assert.equal(await publicClient.getBalance({ address: pool.address }), denomination);

    const withdrawal = await pool.write.withdraw(withdrawalArgs(root, word(13n), recipientAddress, relayerAddress));
    await viem.assertions.balancesHaveChanged(withdrawal, [
      { address: pool.address, amount: -denomination },
      { address: recipientAddress, amount: denomination - relayerFee },
    ]);
    assert.equal(await pool.read.accruedProtocolFees(), 0n);
  });

  test("rejects combined fees above the denomination and accepts the exact bound", async () => {
    const { pool, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPool);
    await pool.write.deposit([word(1n)], { value: denomination });
    const root = await pool.read.getLastRoot();
    const nullifier = word(11n);
    await pool.write.setWithdrawalFeeBps([10], { account: owner.account });
    const maximumRelayerFee = denomination - maxFee;
    const args = (fee: bigint) => withdrawalArgs(root, nullifier, recipient.account.address, relayer.account.address, fee);
    await viem.assertions.revertWithCustomError(
      pool.write.withdraw(args(maximumRelayerFee + 1n)), pool, "CombinedFeesExceedDenomination",
    );
    assert.equal(await pool.read.isSpent([nullifier]), false);
    assert.equal(await pool.read.accruedProtocolFees(), 0n);

    const hash = await pool.write.withdraw(args(maximumRelayerFee));
    await viem.assertions.balancesHaveChanged(hash, [
      { address: relayer.account.address, amount: maximumRelayerFee },
      { address: recipient.account.address, amount: 0n },
    ]);
    assert.equal(await pool.read.isSpent([nullifier]), true);
    assert.equal(await pool.read.accruedProtocolFees(), maxFee);
  });

  test("rolls back a failed withdrawal and keeps earned fees when the treasury rejects payment", async () => {
    const { poolArgs, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPool);
    const badRecipient = await viem.deployContract("BadRecipient");
    const [verifier, hasher, amount, height, ownerAddress] = poolArgs;
    const pool = await viem.deployContract(
      "ConfluxiaMinerPool", [verifier, hasher, amount, height, ownerAddress, badRecipient.address],
    );
    await pool.write.setWithdrawalFeeBps([10], { account: owner.account });
    await pool.write.deposit([word(1n)], { value: denomination });
    const root = await pool.read.getLastRoot();
    const nullifier = word(11n);
    await viem.assertions.revertWith(
      pool.write.withdraw(withdrawalArgs(root, nullifier, recipient.account.address, badRecipient.address)),
      "payment to _relayer did not go thru",
    );
    assert.equal(await pool.read.accruedProtocolFees(), 0n);
    assert.equal(await pool.read.isSpent([nullifier]), false);

    await pool.write.withdraw(withdrawalArgs(root, nullifier, recipient.account.address, relayer.account.address));
    await viem.assertions.revertWithCustomError(pool.write.claimProtocolFees(), pool, "TreasuryTransferFailed");
    assert.equal(await pool.read.accruedProtocolFees(), maxFee);
    assert.equal(await publicClient.getBalance({ address: pool.address }), maxFee);
  });

  test("preserves earlier fees and leaves the note unspent when proof validation or recipient payout fails", async () => {
    const { pool, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPool);
    const badRecipient = await viem.deployContract("BadRecipient");
    const recipientAddress = recipient.account.address;
    const relayerAddress = relayer.account.address;
    await pool.write.setWithdrawalFeeBps([10], { account: owner.account });
    await pool.write.deposit([word(1n)], { value: denomination });
    await pool.write.deposit([word(2n)], { value: denomination });
    const root = await pool.read.getLastRoot();
    await pool.write.withdraw(withdrawalArgs(root, word(11n), recipientAddress, relayerAddress));

    const nullifier = word(12n);
    const [, ...inputs] = withdrawalArgs(root, nullifier, recipientAddress, relayerAddress);
    await viem.assertions.revertWith(pool.write.withdraw(["0x", ...inputs]), "Invalid withdraw proof");
    const rejectedPayout = withdrawalArgs(root, nullifier, badRecipient.address, relayerAddress);
    await viem.assertions.revertWith(pool.write.withdraw(rejectedPayout), "payment to _recipient did not go thru");
    assert.equal(await pool.read.isSpent([nullifier]), false);
    assert.equal(await pool.read.accruedProtocolFees(), maxFee);
    assert.equal(await publicClient.getBalance({ address: pool.address }), denomination + maxFee);

    await pool.write.withdraw(withdrawalArgs(root, nullifier, recipientAddress, relayerAddress));
    assert.equal(await pool.read.isSpent([nullifier]), true);
    assert.equal(await pool.read.accruedProtocolFees(), 2n * maxFee);
  });

  test("retries a failed treasury claim, blocks reentry, and pays only tracked fees", async () => {
    const { poolArgs, owner, recipient, relayer } = await networkHelpers.loadFixture(deployPool);
    const treasury = await viem.deployContract("ReentrantFeeTreasury");
    const [verifier, hasher, amount, height, ownerAddress] = poolArgs;
    const pool = await viem.deployContract(
      "ConfluxiaMinerPool", [verifier, hasher, amount, height, ownerAddress, treasury.address],
    );
    const excessBalance = 7n;
    await networkHelpers.setBalance(pool.address, excessBalance);
    await viem.assertions.revertWithCustomError(pool.write.claimProtocolFees(), pool, "NoFeesToClaim");

    await pool.write.setWithdrawalFeeBps([10], { account: owner.account });
    await pool.write.deposit([word(1n)], { value: denomination });
    const root = await pool.read.getLastRoot();
    await pool.write.withdraw(withdrawalArgs(root, word(11n), recipient.account.address, relayer.account.address));
    await viem.assertions.revertWithCustomError(pool.write.claimProtocolFees(), pool, "TreasuryTransferFailed");
    assert.equal(await pool.read.accruedProtocolFees(), maxFee);
    assert.equal(await publicClient.getBalance({ address: treasury.address }), 0n);

    await treasury.write.acceptPaymentsFrom([pool.address]);
    const claim = await pool.write.claimProtocolFees();
    await viem.assertions.balancesHaveChanged(claim, [
      { address: treasury.address, amount: maxFee },
      { address: pool.address, amount: -maxFee },
    ]);
    assert.equal(await treasury.read.reentryError(), "ReentrancyGuard: reentrant call");
    assert.equal(await pool.read.accruedProtocolFees(), 0n);
    assert.equal(await publicClient.getBalance({ address: pool.address }), excessBalance);
    await viem.assertions.revertWithCustomError(pool.write.claimProtocolFees(), pool, "NoFeesToClaim");
  });
});
