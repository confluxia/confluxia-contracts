// SPDX-License-Identifier: MIT
pragma solidity ^0.9.0;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract ConfluxiaMinerPool is Ownable, ReentrancyGuard {
  uint16 public constant MAX_WITHDRAWAL_FEE_BPS = 10;
  uint256 private constant BASIS_POINTS = 10_000;

  address payable public feeTreasury;
  uint16 public withdrawalFeeBps;
  uint256 public accruedProtocolFees;
  mapping(address => bytes32) public minerOf;

  error InvalidOwner();
  error InvalidTreasury();
  error FeeAboveMaximum(uint16 feeBps);
  error EmptyProtocolFee();
  error NoFeesToClaim();
  error TreasuryTransferFailed();

  event MinerSelected(address indexed user, bytes32 indexed previousMiner, bytes32 indexed miner);
  event WithdrawalFeeUpdated(uint16 previousFeeBps, uint16 newFeeBps);
  event FeeTreasuryUpdated(address indexed previousTreasury, address indexed newTreasury);
  event ProtocolFeeAccrued(address indexed source, uint256 amount);
  event ProtocolFeesClaimed(address indexed treasury, uint256 amount);

  constructor(address _owner, address payable _feeTreasury) {
    if (_owner == address(0)) revert InvalidOwner();
    if (_owner != owner()) transferOwnership(_owner);
    _setFeeTreasury(_feeTreasury);
  }

  /// @notice Select a Bittensor hotkey by its raw 32-byte public key. Zero clears the selection.
  function setMiner(bytes32 _miner) external {
    bytes32 previousMiner = minerOf[msg.sender];
    minerOf[msg.sender] = _miner;
    emit MinerSelected(msg.sender, previousMiner, _miner);
  }

  function setWithdrawalFeeBps(uint16 _feeBps) external onlyOwner {
    if (_feeBps > MAX_WITHDRAWAL_FEE_BPS) revert FeeAboveMaximum(_feeBps);
    uint16 previousFeeBps = withdrawalFeeBps;
    withdrawalFeeBps = _feeBps;
    emit WithdrawalFeeUpdated(previousFeeBps, _feeBps);
  }

  /// @notice Set the treasury that will receive the next claim, including already-accrued fees.
  function setFeeTreasury(address payable _feeTreasury) external onlyOwner {
    _setFeeTreasury(_feeTreasury);
  }

  /// @notice Quote the current protocol fee in wei, rounded down.
  function protocolFee(uint256 _denomination) external view returns (uint256) {
    uint256 feeBps = withdrawalFeeBps;
    // Split before multiplying so that large denominations cannot overflow.
    return (_denomination / BASIS_POINTS) * feeBps + (_denomination % BASIS_POINTS) * feeBps / BASIS_POINTS;
  }

  /// @notice Accrue the native currency sent by a pool for the treasury.
  function accrueProtocolFee() external payable {
    if (msg.value == 0) revert EmptyProtocolFee();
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
}
