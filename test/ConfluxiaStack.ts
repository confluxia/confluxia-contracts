import assert from "node:assert/strict";
import { test } from "node:test";
import { network } from "hardhat";
import { getAddress, parseEther, toHex, zeroHash } from "viem";
import { buildConfluxiaStack, poolDenominationsTao } from "../ignition/modules/ConfluxiaStack.js";

test("a fresh deployment wires every pool to one role-managed SN727 manager", async () => {
  const { viem, ignition } = await network.create("default");
  const [admin, treasury, freezer] = await viem.getWalletClients();
  const delegate = toHex(727, { size: 32 });
  const stack = await ignition.deploy(buildConfluxiaStack("LocalStack"), {
    parameters: { LocalStack: { treasury: treasury.account.address, delegate, freezer: freezer.account.address } },
  });
  const manager = stack.feeManager;
  assert.equal(await manager.read.NETUID(), 727);
  assert.equal(await manager.read.delegate(), delegate);
  assert.equal(await manager.read.feeTreasury(), getAddress(treasury.account.address));
  assert.ok(await manager.read.hasRole([zeroHash, admin.account.address]));
  assert.ok(await manager.read.hasRole([await manager.read.FREEZER_ROLE(), freezer.account.address]));
  for (const denomination of poolDenominationsTao) {
    const pool = stack[denomination];
    assert.equal(await pool.read.feeManager(), getAddress(manager.address));
    assert.equal(await pool.read.denomination(), parseEther(denomination));
  }
});
