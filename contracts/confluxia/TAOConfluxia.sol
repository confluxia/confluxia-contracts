// Confluxia

// SPDX-License-Identifier: MIT
pragma solidity ^0.9.0;

import "./Confluxia.sol";

contract TAOConfluxia is Confluxia {
  constructor(
    IVerifier _verifier,
    IHasher _hasher,
    uint256 _denomination,
    uint32 _merkleTreeHeight
  ) Confluxia(_verifier, _hasher, _denomination, _merkleTreeHeight) {}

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

    uint256 recipientAmount = _deductWithdrawalFee(denomination - _fee);
    (bool success, ) = _recipient.call{ value: recipientAmount }("");
    require(success, "payment to _recipient did not go thru");
    if (_fee > 0) {
      (success, ) = _relayer.call{ value: _fee }("");
      require(success, "payment to _relayer did not go thru");
    }
  }

  function _deductWithdrawalFee(uint256 _amountAfterRelayerFee) internal virtual returns (uint256) {
    return _amountAfterRelayerFee;
  }
}
