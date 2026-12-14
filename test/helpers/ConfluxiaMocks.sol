// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IHasher} from "../../contracts/confluxia/MerkleTreeWithHistory.sol";
import {Confluxia, IVerifier} from "../../contracts/confluxia/Confluxia.sol";
import {ConfluxiaFeeManager} from "../../contracts/confluxia/ConfluxiaFeeManager.sol";
import {TAOConfluxia} from "../../contracts/confluxia/TAOConfluxia.sol";

contract MockFieldHasher is IHasher {
  uint256 private constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

  // A deterministic test hash for exercising tree updates without a MiMC deployment.
  function MiMCSponge(uint256 left, uint256 right) external pure returns (uint256, uint256) {
    return (uint256(keccak256(abi.encode(left, right))) % FIELD, left);
  }
}

contract MockInputVerifier is IVerifier {
  // Test proofs encode the exact public inputs so that pool tests can check input binding.
  function verifyProof(bytes memory proof, uint256[6] memory inputs) external pure returns (bool) {
    return keccak256(proof) == keccak256(abi.encode(inputs));
  }
}

contract FullTAOConfluxiaMock is TAOConfluxia {
  constructor(IVerifier verifier_, IHasher hasher_, uint256 denomination_, ConfluxiaFeeManager feeManager_)
    TAOConfluxia(verifier_, hasher_, denomination_, 20, feeManager_)
  {
    nextIndex = uint32(1) << levels;
  }
}

contract ReentrantPoolRecipient {
  Confluxia private immutable pool;
  bytes32 private immutable commitment;
  string public reentryError;

  constructor(Confluxia _pool, bytes32 _commitment) {
    pool = _pool;
    commitment = _commitment;
  }

  receive() external payable {
    try pool.deposit{value: msg.value}(commitment) {} catch Error(string memory reason) {
      reentryError = reason;
    }
  }
}

contract ReentrantFeeTreasury {
  ConfluxiaFeeManager private pool;
  bool public rejectPayment = true;
  string public reentryError;

  function acceptPaymentsFrom(ConfluxiaFeeManager _pool) external {
    pool = _pool;
    rejectPayment = false;
  }

  receive() external payable {
    require(!rejectPayment, "Treasury rejected payment");
    try pool.claimProtocolFees() {} catch Error(string memory reason) {
      reentryError = reason;
    }
  }
}

contract RotatingFeeTreasury {
  ConfluxiaFeeManager private pool;
  address payable private nextTreasury;

  function configure(ConfluxiaFeeManager _pool, address payable _nextTreasury) external {
    pool = _pool;
    nextTreasury = _nextTreasury;
  }

  receive() external payable {
    pool.setFeeTreasury(nextTreasury);
  }
}
