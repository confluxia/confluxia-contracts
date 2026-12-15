// Confluxia

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Confluxia.sol";
import {ConfluxiaRelayerManager} from "./ConfluxiaRelayerManager.sol";

contract TAOConfluxia is Confluxia {
  ConfluxiaRelayerManager public immutable feeManager;
  // Smallest amount that the chain settles natively. Smaller fractions would be lost in transfers.
  uint256 private immutable settlementUnit;

  error InvalidFeeManager();
  error CombinedFeesExceedDenomination();
  error InvalidPrecision(uint256 amount);

  constructor(
    IVerifier _verifier,
    IHasher _hasher,
    uint256 _denomination,
    uint32 _merkleTreeHeight,
    ConfluxiaRelayerManager _feeManager
  ) Confluxia(_verifier, _hasher, _denomination, _merkleTreeHeight) {
    if (address(_feeManager).code.length == 0) revert InvalidFeeManager();
    (bool quotesFees, bytes memory quote) = address(_feeManager).staticcall(
      abi.encodeCall(ConfluxiaRelayerManager.protocolFee, (_denomination))
    );
    if (!quotesFees || quote.length != 32) revert InvalidFeeManager();
    try _feeManager.WITHDRAWAL_FEE_DELAY() returns (uint64 delay) {
      if (delay < 1 days) revert InvalidFeeManager();
    } catch {
      revert InvalidFeeManager();
    }
    try _feeManager.settlementUnit() returns (uint256 unit) {
      if (unit == 0) revert InvalidFeeManager();
      if (_denomination % unit != 0) revert InvalidPrecision(_denomination);
      settlementUnit = unit;
    } catch {
      revert InvalidFeeManager();
    }
    feeManager = _feeManager;
  }

  /// @notice Returns the fee manager for clients using the previous getter name.
  function minerPool() external view returns (address) {
    return address(feeManager);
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

    if (_fee % settlementUnit != 0) revert InvalidPrecision(_fee);

    uint256 amountAfterRelayer = denomination - _fee;
    uint256 protocolFee = feeManager.protocolFee(denomination);
    if (protocolFee > amountAfterRelayer) revert CombinedFeesExceedDenomination();
    if (protocolFee != 0) feeManager.accrueProtocolFee{ value: protocolFee }();

    (bool success, ) = _recipient.call{ value: amountAfterRelayer - protocolFee }("");
    require(success, "payment to _recipient did not go thru");
    if (_fee > 0) {
      (success, ) = _relayer.call{ value: _fee }("");
      require(success, "payment to _relayer did not go thru");
    }
  }
}
