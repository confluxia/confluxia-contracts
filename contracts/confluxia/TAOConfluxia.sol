// Confluxia

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Confluxia.sol";
import {ConfluxiaMinerPool} from "./ConfluxiaMinerPool.sol";

contract TAOConfluxia is Confluxia {
  ConfluxiaMinerPool public immutable minerPool;

  error InvalidMinerPool();
  error CombinedFeesExceedDenomination();

  constructor(
    IVerifier _verifier,
    IHasher _hasher,
    uint256 _denomination,
    uint32 _merkleTreeHeight,
    ConfluxiaMinerPool _minerPool
  ) Confluxia(_verifier, _hasher, _denomination, _merkleTreeHeight) {
    if (address(_minerPool).code.length == 0) revert InvalidMinerPool();
    (bool quotesFees, bytes memory quote) = address(_minerPool).staticcall(
      abi.encodeCall(ConfluxiaMinerPool.protocolFee, (_denomination))
    );
    if (!quotesFees || quote.length != 32) revert InvalidMinerPool();
    minerPool = _minerPool;
  }

  function _processDeposit() internal override {
    require(msg.value == denomination, "Deposit must equal the pool denomination");
  }

  function _processWithdraw(
    address payable _recipient,
    address payable _relayer,
    uint256 _fee,
    uint256 _refund
  ) internal override {
    // sanity checks
    require(msg.value == 0, "Native withdrawals must not send value");
    require(_refund == 0, "Native withdrawals do not support refunds");

    uint256 amountAfterRelayer = denomination - _fee;
    uint256 protocolFee = minerPool.protocolFee(denomination);
    if (protocolFee > amountAfterRelayer) revert CombinedFeesExceedDenomination();
    if (protocolFee != 0) minerPool.accrueProtocolFee{ value: protocolFee }();

    (bool success, ) = _recipient.call{ value: amountAfterRelayer - protocolFee }("");
    require(success, "payment to _recipient did not go thru");
    if (_fee > 0) {
      (success, ) = _relayer.call{ value: _fee }("");
      require(success, "payment to _relayer did not go thru");
    }
  }
}
