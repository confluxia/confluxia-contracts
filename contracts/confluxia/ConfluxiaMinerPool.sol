// SPDX-License-Identifier: MIT
pragma solidity ^0.9.0;

import {IVerifier} from "./Confluxia.sol";
import {IHasher} from "./MerkleTreeWithHistory.sol";
import {TAOConfluxia} from "./TAOConfluxia.sol";

contract ConfluxiaMinerPool is TAOConfluxia {
  uint16 public constant MAX_WITHDRAWAL_FEE_BPS = 10;
  uint256 private constant BASIS_POINTS = 10_000;

  address public immutable owner;
  address payable public immutable feeTreasury;
  uint16 public withdrawalFeeBps;
  uint256 public accruedProtocolFees;
  mapping(address => bytes32) public minerOf;

  error InvalidOwner();
  error InvalidTreasury();
  error Unauthorized();
  error FeeAboveMaximum(uint16 feeBps);
  error CombinedFeesExceedDenomination();
  error NoFeesToClaim();
  error TreasuryTransferFailed();

  event MinerSelected(address indexed user, bytes32 indexed previousMiner, bytes32 indexed miner);
  event WithdrawalFeeUpdated(uint16 previousFeeBps, uint16 newFeeBps);
  event ProtocolFeeAccrued(uint256 amount);
  event ProtocolFeesClaimed(address indexed treasury, uint256 amount);

  constructor(
    IVerifier _verifier,
    IHasher _hasher,
    uint256 _denomination,
    uint32 _merkleTreeHeight,
    address _owner,
    address payable _feeTreasury
  ) TAOConfluxia(_verifier, _hasher, _denomination, _merkleTreeHeight) {
    if (_owner == address(0)) revert InvalidOwner();
    if (_feeTreasury == address(0) || _feeTreasury == address(this)) revert InvalidTreasury();
    owner = _owner;
    feeTreasury = _feeTreasury;
  }

  /// @notice Select a Bittensor hotkey by its raw 32-byte public key. Zero clears the selection.
  function setMiner(bytes32 _miner) external {
    bytes32 previousMiner = minerOf[msg.sender];
    minerOf[msg.sender] = _miner;
    emit MinerSelected(msg.sender, previousMiner, _miner);
  }

  function setWithdrawalFeeBps(uint16 _feeBps) external {
    if (msg.sender != owner) revert Unauthorized();
    if (_feeBps > MAX_WITHDRAWAL_FEE_BPS) revert FeeAboveMaximum(_feeBps);
    uint16 previousFeeBps = withdrawalFeeBps;
    withdrawalFeeBps = _feeBps;
    emit WithdrawalFeeUpdated(previousFeeBps, _feeBps);
  }

  /// @notice Quote the current protocol fee in wei, rounded down.
  function protocolFee() public view returns (uint256) {
    uint256 feeBps = withdrawalFeeBps;
    // Split before multiplying so that large denominations cannot overflow.
    return (denomination / BASIS_POINTS) * feeBps + (denomination % BASIS_POINTS) * feeBps / BASIS_POINTS;
  }

  /// @notice Anyone can send accrued fees to the fixed treasury.
  function claimProtocolFees() external nonReentrant {
    uint256 amount = accruedProtocolFees;
    if (amount == 0) revert NoFeesToClaim();

    accruedProtocolFees = 0;
    (bool success, ) = feeTreasury.call{ value: amount }("");
    if (!success) revert TreasuryTransferFailed();
    emit ProtocolFeesClaimed(feeTreasury, amount);
  }

  function _deductWithdrawalFee(uint256 _amountAfterRelayerFee) internal override returns (uint256) {
    uint256 amount = protocolFee();
    if (amount > _amountAfterRelayerFee) revert CombinedFeesExceedDenomination();
    if (amount != 0) {
      accruedProtocolFees += amount;
      emit ProtocolFeeAccrued(amount);
    }
    return _amountAfterRelayerFee - amount;
  }
}
