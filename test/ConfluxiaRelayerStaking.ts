import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { artifacts, network } from "hardhat";
import { encodeDeployData, getAddress, pad, toHex, zeroAddress, zeroHash } from "viem";

const { viem, networkHelpers: helpers } = await network.create({ network: "default", override: { chainId: 945 } });
const client = await viem.getPublicClient();
const { revertWithCustomError: rejects } = viem.assertions;
const word = (n: bigint) => toHex(n, { size: 32 });
const unit = 10n ** 9n;
const day = 86400n;

async function fixture() {
  const [admin, freezer, alice, bob, treasury] = (await viem.getWalletClients()).map(w => w.account);
  const m = await viem.deployContract("ConfluxiaRelayerManager", [admin.address, treasury.address, word(727n), freezer.address]);
  const { deployedBytecode } = await artifacts.readArtifact("RelayPrecompiles");
  for (const address of ["0x805", "0x808", "0x80c"] as const) {
    await helpers.setCode(pad(address, { size: 20 }), deployedBytecode);
  }
  const stake = await viem.getContractAt("RelayPrecompiles", pad("0x805", { size: 20 }));
  const prices = await viem.getContractAt("RelayPrecompiles", pad("0x808", { size: 20 }));
  const role = await m.read.FREEZER_ROLE();
  return { m, admin, freezer, alice, bob, treasury, stake, prices, role };
}

describe("ConfluxiaRelayerManager staking", () => {
  test("rejects invalid delegation and overlapping roles at deployment", async () => {
    const { m, admin, treasury } = await helpers.loadFixture(fixture);
    const { bytecode } = await artifacts.readArtifact("ConfluxiaRelayerManager");
    for (const [delegate, signer, reason] of [
      [zeroHash, zeroAddress, "InvalidDelegate"], [word(727n), admin.address, "ConflictingRoles"],
    ] as const) {
      const data = encodeDeployData({ abi: m.abi, bytecode, args: [admin.address, treasury.address, delegate, signer] });
      await rejects(client.call({ account: admin, data }), m, reason);
    }
  });

  test("separates roles, prevents invalid grants and revokes freezer access immediately", async () => {
    const { m, freezer, admin, alice, bob, role } = await helpers.loadFixture(fixture);
    assert.equal(await m.read.getRoleAdmin([role]), zeroHash);
    await rejects(m.write.grantRole([role, admin.address]), m, "ConflictingRoles");
    await rejects(m.write.grantRole([zeroHash, freezer.address]), m, "ConflictingRoles");
    for (const invalid of [zeroAddress, m.address]) {
      await rejects(m.write.grantRole([zeroHash, invalid]), m, "InvalidRoleAccount");
    }
    await rejects(m.write.setFeeTreasury([bob.address], { account: freezer }), m, "AccessControlUnauthorizedAccount");
    await rejects(m.write.setExitDelay([day], { account: freezer }), m, "AccessControlUnauthorizedAccount");
    await rejects(m.write.grantRole([role, bob.address], { account: freezer }), m, "AccessControlUnauthorizedAccount");
    await m.write.stake([100n, 1n], { account: alice });
    await m.write.revokeRole([role, freezer.address]);
    await rejects(m.write.freeze([alice.address, word(1n)], { account: freezer }), m, "AccessControlUnauthorizedAccount");
    await m.write.grantRole([role, bob.address]);
    await m.write.freeze([alice.address, word(1n)], { account: bob });
    await rejects(m.write.resolve([alice.address, word(1n)], { account: bob }), m, "AccessControlUnauthorizedAccount");
    await m.write.resolve([alice.address, word(1n)]);
  });

  test("limits the delay and snapshots it at request time, including the unlock boundary", async () => {
    const { m, alice, bob, stake } = await helpers.loadFixture(fixture);
    assert.equal(await m.read.exitDelay(), 7n * day);
    for (const invalid of [0n, 3599n, 365n * day + 1n]) {
      await rejects(m.write.setExitDelay([invalid]), m, "InvalidTimelock");
    }
    await rejects(m.write.requestExit({ account: alice }), m, "InvalidPosition");
    await rejects(m.write.exit({ account: alice }), m, "ExitLocked");
    for (const account of [alice, bob]) await m.write.stake([100n, 1n], { account });
    await m.write.requestExit({ account: alice });
    const first = await m.read.unlockAt([alice.address]);
    assert.equal(first, (await client.getBlock()).timestamp + 7n * day);
    await viem.assertions.emitWithArgs(m.write.setExitDelay([3600n]), m, "ExitDelayUpdated", [day * 7n, 3600n]);
    await m.write.requestExit({ account: bob });
    const second = await m.read.unlockAt([bob.address]);
    assert.equal(second, (await client.getBlock()).timestamp + 3600n);
    await m.write.setExitDelay([365n * day]);
    assert.equal(await m.read.unlockAt([alice.address]), first);
    assert.equal(await m.read.unlockAt([bob.address]), second);
    assert.equal(await m.read.WITHDRAWAL_FEE_DELAY(), day);
    await rejects(m.write.requestExit({ account: bob }), m, "InvalidPosition");
    await rejects(m.write.stake([1n, 1n], { account: bob }), m, "InvalidPosition");
    await helpers.time.setNextBlockTimestamp(second - 1n);
    await rejects(m.write.exit({ account: bob }), m, "ExitLocked");
    await helpers.time.setNextBlockTimestamp(second);
    await m.write.exit({ account: bob });
    assert.equal(await stake.read.destination(), pad(bob.address, { size: 32 }).toLowerCase());
    assert.equal(await m.read.unlockAt([bob.address]), 0n);
    await rejects(m.write.exit({ account: bob }), m, "ExitLocked");
  });

  test("freezes an exiting position, rejects replay and restores the original exit", async () => {
    const { m, freezer, alice } = await helpers.loadFixture(fixture);
    const freeze = (id: bigint) => m.write.freeze([alice.address, word(id)], { account: freezer });
    await rejects(freeze(1n), m, "InvalidPosition");
    await m.write.stake([100n, 0n], { account: alice });
    await rejects(freeze(0n), m, "InvalidEvidence");
    await freeze(1n);
    await rejects(freeze(2n), m, "InvalidPosition");
    await rejects(m.write.stake([1n, 1n], { account: alice }), m, "InvalidPosition");
    await rejects(m.write.requestExit({ account: alice }), m, "InvalidPosition");
    await rejects(m.write.resolve([alice.address, word(2n)]), m, "InvalidEvidence");
    await m.write.resolve([alice.address, word(1n)]);
    await rejects(freeze(1n), m, "InvalidEvidence");
    await m.write.requestExit({ account: alice });
    await freeze(2n);
    await helpers.time.increase(8n * day);
    await rejects(m.write.exit({ account: alice }), m, "ExitLocked");
    await m.write.resolve([alice.address, word(2n)]);
    await m.write.exit({ account: alice });
    assert.equal(await m.read.totalShares(), 0n);
  });

  test("credits actual receipts, shares emissions and losses, and rolls back slippage", async () => {
    const { m, alice, bob, stake } = await helpers.loadFixture(fixture);
    await rejects(m.write.stake([0n, 0n]), m, "InvalidPosition");
    await stake.write.configure([1n, false, false]);
    await rejects(m.write.stake([1n, 0n]), m, "InvalidStakeTransfer");
    await rejects(m.write.stake([101n, 101n * unit]), m, "InsufficientShares");
    assert.equal(await stake.read.custody(), 0n);
    await m.write.stake([101n, 100n * unit], { account: alice });
    await stake.write.setCustody([200n]);
    await m.write.stake([101n, 50n * unit], { account: bob });
    assert.equal(await m.read.alpha([alice.address]), 200n);
    assert.equal(await m.read.alpha([bob.address]), 100n);
    await stake.write.setCustody([150n]);
    assert.equal(await m.read.alpha([bob.address]), 50n);
    await stake.write.setCustody([0n]);
    await rejects(m.write.stake([101n, 1n]), m, "InvalidStakeTransfer");
  });

  test("preserves shares and the original deadline on failed and no-op transfers", async () => {
    const { m, stake } = await helpers.loadFixture(fixture);
    await stake.write.configure([0n, true, false]);
    await rejects(m.write.stake([10n, 0n]), m, "InvalidStakeTransfer");
    await stake.write.configure([0n, false, true]);
    await m.write.stake([10n, 1n]);
    await m.write.requestExit();
    await helpers.time.increase(7n * day);
    await rejects(m.write.exit(), m, "InvalidStakeTransfer");
    assert.equal(await m.read.totalShares(), 10n * unit);
    await stake.write.configure([0n, false, false]);
    await m.write.exit();
    assert.equal(await m.read.balance(), 0n);
  });

  test("uses the lowest SN727 valuation and disables capacity on freeze or exit", async () => {
    const { m, alice, prices, freezer } = await helpers.loadFixture(fixture);
    const capacity = () => m.read.capacity([alice.address]);
    assert.equal(await capacity(), 0n);
    await m.write.stake([unit, 1n], { account: alice });
    const tao = unit * unit;
    for (const [spot, moving, sale, expected] of [
      [1n, 0n, 2n, 0n], [0n, 1n, 2n, 0n], [1n, 2n, 0n, 0n],
      [2n, 3n, 1n, 1n], [2n, 1n, 3n, 1n], [1n, 3n, 2n, 1n],
    ]) {
      await prices.write.prices([spot * tao, moving * tao, sale * unit]);
      assert.equal(await capacity(), expected * tao);
    }
    await m.write.freeze([alice.address, word(1n)], { account: freezer });
    assert.equal(await capacity(), 0n);
    await m.write.resolve([alice.address, word(1n)]);
    await m.write.requestExit({ account: alice });
    assert.equal(await capacity(), 0n);
  });

  test("keeps treasury claims and pending fee changes independent from frozen collateral", async () => {
    const { m, alice, freezer } = await helpers.loadFixture(fixture);
    await m.write.stake([unit, 1n], { account: alice });
    await m.write.scheduleWithdrawalFeeUpdate([5]);
    const [, execution] = await m.read.pendingWithdrawalFeeUpdate();
    await m.write.setExitDelay([3600n]);
    await m.write.freeze([alice.address, word(1n)], { account: freezer });
    await m.write.accrueProtocolFee({ value: unit });
    await m.write.claimProtocolFees({ account: alice });
    assert.equal(await m.read.accruedProtocolFees(), 0n);
    assert.equal(await m.read.alpha([alice.address]), unit);
    assert.equal(await m.read.frozen([alice.address]), word(1n));
    await helpers.time.increase(3600n);
    await rejects(m.write.executeWithdrawalFeeUpdate(), m, "FeeUpdateNotReady");
    await helpers.time.increaseTo(execution);
    await m.write.executeWithdrawalFeeUpdate();
    assert.equal(await m.read.withdrawalFeeBps(), 5);
  });

  test("rejects SN727 stake outside testnet even if the manager accepts fees", async () => {
    const local = await network.create({ network: "default", override: { chainId: 964 } });
    const [admin, treasury] = await local.viem.getWalletClients();
    const m = await local.viem.deployContract("ConfluxiaRelayerManager", [
      admin.account.address, treasury.account.address, word(727n), zeroAddress,
    ]);
    await local.viem.assertions.revertWithCustomError(m.write.stake([1n, 1n]), m, "WrongNetwork");
    assert.equal(await m.read.getRoleMemberCount([await m.read.FREEZER_ROLE()]), 0n);
  });
  test("rolls back excess credit without changing another operator's position", async () => {
    const { m, alice, bob, stake } = await helpers.loadFixture(fixture);
    await m.write.stake([100n, 1n], { account: alice });
    await stake.write.setExtra([1n]);
    await rejects(m.write.stake([10n, 0n], { account: bob }), m, "InvalidStakeTransfer");
    assert.equal(await m.read.balance(), 100n);
    assert.equal(await m.read.alpha([alice.address]), 100n);
    assert.equal(await m.read.shares([bob.address]), 0n);
    assert.equal(await m.read.totalShares(), 100n * unit);
  });

  test("preserves a rounded-to-zero exit and allows retry after custody recovers", async () => {
    const { m, stake, alice, bob } = await helpers.loadFixture(fixture);
    await m.write.stake([1n, 1n], { account: alice });
    await m.write.stake([99n, 1n], { account: bob });
    await m.write.requestExit({ account: alice });
    const deadline = await m.read.unlockAt([alice.address]);
    await stake.write.setCustody([99n]);
    await helpers.time.increaseTo(deadline);
    await rejects(m.write.exit({ account: alice }), m, "InvalidPosition");
    assert.equal(await m.read.unlockAt([alice.address]), deadline);
    assert.equal(await m.read.shares([alice.address]), unit);
    assert.equal(await m.read.totalShares(), 100n * unit);
    await stake.write.setCustody([100n]);
    await m.write.exit({ account: alice });
    assert.equal(await m.read.alpha([bob.address]), 99n);
    assert.equal(await m.read.balance(), 99n);
  });

  test("conserves custody through top-ups, fractional rewards and the last exit", async () => {
    const { m, stake, alice, bob } = await helpers.loadFixture(fixture);
    await m.write.stake([1n, unit], { account: alice });
    await m.write.stake([1n, unit], { account: alice });
    await m.write.stake([1n, unit], { account: bob });
    await stake.write.setCustody([5n]);
    assert.equal(await m.read.alpha([alice.address]), 3n);
    assert.equal(await m.read.alpha([bob.address]), 1n);
    for (const account of [alice, bob]) await m.write.requestExit({ account });
    await helpers.time.increase(7n * day);
    await m.write.exit({ account: alice });
    assert.equal(await m.read.balance(), 2n);
    assert.equal(await m.read.alpha([bob.address]), 2n);
    await m.write.exit({ account: bob });
    assert.equal(await m.read.balance(), 0n);
    assert.equal(await m.read.totalShares(), 0n);
    assert.equal(await m.read.alpha([alice.address]), 0n);
    await m.write.stake([1n, unit], { account: alice });
    assert.equal(await m.read.shares([alice.address]), unit);
  });

  test("rejects zero-share deposits even when the caller sets no minimum", async () => {
    const { m, stake, alice, bob } = await helpers.loadFixture(fixture);
    await m.write.stake([1n, 1n], { account: alice });
    await stake.write.setCustody([unit + 1n]);
    await rejects(m.write.stake([1n, 0n], { account: bob }), m, "InsufficientShares");
    assert.equal(await m.read.balance(), unit + 1n);
    assert.equal(await m.read.shares([bob.address]), 0n);
  });

  test("quotes the largest uint64 position and refuses to truncate larger balances", async () => {
    const { m, stake, prices, alice } = await helpers.loadFixture(fixture);
    const max = (1n << 64n) - 1n;
    await m.write.stake([max, 1n], { account: alice });
    await prices.write.prices([unit * unit, unit * unit, max]);
    assert.equal(await m.read.capacity([alice.address]), max * unit);
    await stake.write.setCustody([max + 1n]);
    assert.equal(await m.read.capacity([alice.address]), 0n);
    assert.equal(await m.read.alpha([alice.address]), max + 1n);
  });

  test("prevents cross-operator evidence replay and keeps existing freezes after key rotation", async () => {
    const { m, alice, bob, admin, freezer, role } = await helpers.loadFixture(fixture);
    for (const account of [alice, bob]) await m.write.stake([100n, 1n], { account });
    const evidence = word(42n);
    await rejects(m.write.freeze([alice.address, evidence], { account: admin }), m, "AccessControlUnauthorizedAccount");
    await m.write.freeze([alice.address, evidence], { account: freezer });
    await m.write.revokeRole([role, freezer.address]);
    await m.write.grantRole([role, bob.address]);
    assert.equal(await m.read.frozen([alice.address]), evidence);
    await rejects(m.write.resolve([bob.address, evidence]), m, "InvalidEvidence");
    await m.write.resolve([alice.address, evidence]);
    await rejects(m.write.resolve([alice.address, evidence]), m, "InvalidEvidence");
    await rejects(m.write.freeze([bob.address, evidence], { account: bob }), m, "InvalidEvidence");
    assert.equal(await m.read.frozen([bob.address]), zeroHash);
  });

  // Characterization tests document current accounting, not an endorsement of this policy.
  test("assigns any pre-existing unowned custody to the first share holder", async () => {
    const { m, stake, alice } = await helpers.loadFixture(fixture);
    await stake.write.setCustody([50n]);
    assert.equal(await m.read.totalShares(), 0n);
    await m.write.stake([1n, unit], { account: alice });
    assert.equal(await m.read.alpha([alice.address]), 51n);
    await m.write.requestExit({ account: alice });
    await helpers.time.increase(7n * day);
    await viem.assertions.emitWithArgs(m.write.exit({ account: alice }), m, "Exited", [getAddress(alice.address), 51n]);
  });

  test("keeps a pending exit intact when the transfer precompile explicitly reverts", async () => {
    const { m, stake, alice } = await helpers.loadFixture(fixture);
    await m.write.stake([100n, 1n], { account: alice });
    await m.write.requestExit({ account: alice });
    const deadline = await m.read.unlockAt([alice.address]);
    await stake.write.configure([0n, true, false]);
    await helpers.time.increaseTo(deadline);
    await rejects(m.write.exit({ account: alice }), m, "InvalidStakeTransfer");
    assert.equal(await m.read.unlockAt([alice.address]), deadline);
    assert.equal(await m.read.alpha([alice.address]), 100n);
    await stake.write.configure([0n, false, false]);
    await m.write.exit({ account: alice });
    assert.equal(await m.read.totalShares(), 0n);
  });
});
