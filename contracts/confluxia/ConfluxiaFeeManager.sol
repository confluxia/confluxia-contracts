// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract ConfluxiaFeeManager is Ownable, ReentrancyGuard {
  uint16 public constant MAX_WITHDRAWAL_FEE_BPS = 10;
  uint64 public constant WITHDRAWAL_FEE_DELAY = 1 days;
  uint256 private constant BASIS_POINTS = 10_000;
  // Bittensor settles native transfers in whole rao even when msg.value includes fractional rao.
  uint256 private immutable settlementUnit;

  address payable public feeTreasury;
  uint16 public withdrawalFeeBps;
  uint256 public accruedProtocolFees;

  struct FeeUpdate {
    uint16 feeBps;
    uint64 executeAfter;
  }

  FeeUpdate public pendingWithdrawalFeeUpdate;

  error InvalidOwner();
  error InvalidTreasury();
  error FeeAboveMaximum(uint16 feeBps);
  error FeeUnchanged();
  error FeeUpdateAlreadyScheduled();
  error NoScheduledFeeUpdate();
  error FeeUpdateNotReady(uint64 executeAfter);
  error EmptyProtocolFee();
  error InvalidProtocolFeePrecision();
  error NoFeesToClaim();
  error TreasuryTransferFailed();

  event WithdrawalFeeUpdated(uint16 previousFeeBps, uint16 newFeeBps);
  event WithdrawalFeeUpdateScheduled(uint16 feeBps, uint64 executeAfter);
  event WithdrawalFeeUpdateCancelled(uint16 feeBps, uint64 executeAfter);
  event FeeTreasuryUpdated(address indexed previousTreasury, address indexed newTreasury);
  event ProtocolFeeAccrued(address indexed source, uint256 amount);
  event ProtocolFeesClaimed(address indexed treasury, uint256 amount);

  constructor(address _owner, address payable _feeTreasury) {
    settlementUnit = (block.chainid == 964 || block.chainid == 945) ? 1e9 : 1;
    if (_owner == address(0)) revert InvalidOwner();
    if (_owner != owner()) transferOwnership(_owner);
    _setFeeTreasury(_feeTreasury);
  }

  function scheduleWithdrawalFeeUpdate(uint16 _feeBps) external onlyOwner {
    if (_feeBps > MAX_WITHDRAWAL_FEE_BPS) revert FeeAboveMaximum(_feeBps);
    if (pendingWithdrawalFeeUpdate.executeAfter != 0) revert FeeUpdateAlreadyScheduled();
    if (_feeBps == withdrawalFeeBps) revert FeeUnchanged();

    uint64 executeAfter = uint64(block.timestamp) + WITHDRAWAL_FEE_DELAY;
    pendingWithdrawalFeeUpdate = FeeUpdate(_feeBps, executeAfter);
    emit WithdrawalFeeUpdateScheduled(_feeBps, executeAfter);
  }

  function cancelWithdrawalFeeUpdate() external onlyOwner {
    FeeUpdate memory update = pendingWithdrawalFeeUpdate;
    if (update.executeAfter == 0) revert NoScheduledFeeUpdate();
    _cancelWithdrawalFeeUpdate(update);
  }

  /// @notice Anyone can apply the scheduled rate once the notice period has passed.
  function executeWithdrawalFeeUpdate() external {
    FeeUpdate memory update = pendingWithdrawalFeeUpdate;
    if (update.executeAfter == 0) revert NoScheduledFeeUpdate();
    if (block.timestamp < update.executeAfter) revert FeeUpdateNotReady(update.executeAfter);

    delete pendingWithdrawalFeeUpdate;
    uint16 previousFeeBps = withdrawalFeeBps;
    withdrawalFeeBps = update.feeBps;
    emit WithdrawalFeeUpdated(previousFeeBps, update.feeBps);
  }

  function renounceOwnership() public override {
    super.renounceOwnership();
    FeeUpdate memory update = pendingWithdrawalFeeUpdate;
    if (update.executeAfter != 0) _cancelWithdrawalFeeUpdate(update);
  }

  /// @notice Set the treasury that will receive the next claim, including already-accrued fees.
  function setFeeTreasury(address payable _feeTreasury) external onlyOwner {
    _setFeeTreasury(_feeTreasury);
  }

  /// @notice Quote the current protocol fee in wei, rounded down to the chain's settlement unit.
  function protocolFee(uint256 _denomination) external view returns (uint256) {
    uint256 feeBps = withdrawalFeeBps;
    // Split before multiplying so that large denominations cannot overflow.
    uint256 fee = (_denomination / BASIS_POINTS) * feeBps + (_denomination % BASIS_POINTS) * feeBps / BASIS_POINTS;
    return fee - fee % settlementUnit;
  }

  /// @notice Accrue the native currency sent by a pool for the treasury.
  function accrueProtocolFee() external payable {
    if (msg.value == 0) revert EmptyProtocolFee();
    if (msg.value % settlementUnit != 0) revert InvalidProtocolFeePrecision();
    accruedProtocolFees += msg.value;
    emit ProtocolFeeAccrued(msg.sender, msg.value);
  }

  /// @notice Anyone can send accrued fees to the current treasury.
  function claimProtocolFees() external nonReentrant {
    uint256 amount = accruedProtocolFees;
    if (amount == 0) revert NoFeesToClaim();

    address payable treasury = feeTreasury;
    accruedProtocolFees = 0;
    (bool success, ) = treasury.call{ value: amount }("");
    if (!success) revert TreasuryTransferFailed();
    emit ProtocolFeesClaimed(treasury, amount);
  }

  function _setFeeTreasury(address payable _feeTreasury) private {
    if (_feeTreasury == address(0) || _feeTreasury == address(this)) revert InvalidTreasury();
    address previousTreasury = feeTreasury;
    feeTreasury = _feeTreasury;
    emit FeeTreasuryUpdated(previousTreasury, _feeTreasury);
  }

  function _cancelWithdrawalFeeUpdate(FeeUpdate memory _update) private {
    delete pendingWithdrawalFeeUpdate;
    emit WithdrawalFeeUpdateCancelled(_update.feeBps, _update.executeAfter);
  }
}
