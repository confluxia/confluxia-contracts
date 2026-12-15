// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControlEnumerable} from "@openzeppelin/contracts/access/extensions/AccessControlEnumerable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IStakeV2 {
    function getStake(bytes32, bytes32, uint256) external view returns (uint256);
    function transferStakeFrom(address, address, bytes32, uint256, uint256, uint256) external;
    function transferStake(bytes32, bytes32, uint256, uint256, uint256) external;
}
interface IMapping {
    function addressMapping(address) external view returns (bytes32);
}
interface IPrices {
    function getAlphaPrice(uint16) external view returns (uint256);
    function getMovingAlphaPrice(uint16) external view returns (uint256);
    function simSwapAlphaForTao(uint16, uint64) external view returns (uint256);
}

/// SN727 staking is restricted to testnet. Fees are independent of staking.
contract ConfluxiaRelayerManager is AccessControlEnumerable, ReentrancyGuard {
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

  error InvalidRoleAccount();
  error LastAdmin();
  error ConflictingRoles();
  error InvalidDelegate();
  error InvalidTimelock();
  error InvalidEvidence();
  error InvalidPosition();
  error InvalidStakeTransfer();
  error InsufficientShares();
  error ExitLocked();
  error WrongNetwork();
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

  IStakeV2 constant STAKE = IStakeV2(address(0x805));
  IPrices constant PRICES = IPrices(address(0x808));
  IMapping constant MAPPING = IMapping(address(0x80c));
  uint16 public constant NETUID = 727;
  uint64 public exitDelay = 7 days;
  bytes32 public immutable delegate;
  uint256 public totalShares;
  mapping(address => uint256) public shares;
  mapping(address => uint256) public unlockAt;
  mapping(address => bytes32) public frozen;
  mapping(bytes32 => bool) public usedEvidence;
  event Staked(address indexed operator, uint256 alpha, uint256 units);
  event ExitRequested(address indexed operator, uint256 when);
  event Exited(address indexed operator, uint256 alpha);
  event FreezeChanged(address indexed operator, bytes32 indexed evidence, bool active);

  bytes32 public constant FREEZER_ROLE = keccak256("FREEZER_ROLE");
  event ExitDelayUpdated(uint64 previousDelay, uint64 newDelay);

  constructor(address admin, address payable treasury, bytes32 target, address freezer) {
    settlementUnit = (block.chainid == 964 || block.chainid == 945) ? 1e9 : 1;
    if (target == 0) revert InvalidDelegate();
    delegate = target;
    _grantRole(DEFAULT_ADMIN_ROLE, admin);
    if (freezer != address(0)) _grantRole(FREEZER_ROLE, freezer);
    _setFeeTreasury(treasury);
  }

  function _grantRole(bytes32 role, address account) internal override returns (bool) {
    if (account == address(0) || account == address(this)) revert InvalidRoleAccount();
    if ((role == DEFAULT_ADMIN_ROLE && hasRole(FREEZER_ROLE, account)) ||
        (role == FREEZER_ROLE && hasRole(DEFAULT_ADMIN_ROLE, account))) revert ConflictingRoles();
    return super._grantRole(role, account);
  }

  function _revokeRole(bytes32 role, address account) internal override returns (bool) {
    if (role == DEFAULT_ADMIN_ROLE && hasRole(role, account) && getRoleMemberCount(role) == 1) {
      revert LastAdmin();
    }
    return super._revokeRole(role, account);
  }

  /// Existing exit requests retain their original unlock timestamp.
  function setExitDelay(uint64 newDelay) external onlyRole(DEFAULT_ADMIN_ROLE) {
    if (newDelay < 1 hours || newDelay > 365 days) revert InvalidTimelock();
    emit ExitDelayUpdated(exitDelay, newDelay);
    exitDelay = newDelay;
  }

  function freeze(address operator, bytes32 evidence) external onlyRole(FREEZER_ROLE) {
    if (shares[operator] == 0 || frozen[operator] != 0) revert InvalidPosition();
    if (evidence == 0 || usedEvidence[evidence]) revert InvalidEvidence();
    usedEvidence[evidence] = true;
    frozen[operator] = evidence;
    emit FreezeChanged(operator, evidence, true);
  }

  function resolve(address operator, bytes32 evidence) external onlyRole(DEFAULT_ADMIN_ROLE) {
    if (evidence == 0 || frozen[operator] != evidence) revert InvalidEvidence();
    delete frozen[operator];
    emit FreezeChanged(operator, evidence, false);
  }

  function scheduleWithdrawalFeeUpdate(uint16 _feeBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
    if (_feeBps > MAX_WITHDRAWAL_FEE_BPS) revert FeeAboveMaximum(_feeBps);
    if (pendingWithdrawalFeeUpdate.executeAfter != 0) revert FeeUpdateAlreadyScheduled();
    if (_feeBps == withdrawalFeeBps) revert FeeUnchanged();

    uint64 executeAfter = uint64(block.timestamp) + WITHDRAWAL_FEE_DELAY;
    pendingWithdrawalFeeUpdate = FeeUpdate(_feeBps, executeAfter);
    emit WithdrawalFeeUpdateScheduled(_feeBps, executeAfter);
  }

  function cancelWithdrawalFeeUpdate() external onlyRole(DEFAULT_ADMIN_ROLE) {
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

  /// @notice Set the treasury that will receive the next claim, including already-accrued fees.
  function setFeeTreasury(address payable _feeTreasury) external onlyRole(DEFAULT_ADMIN_ROLE) {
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

  function balance() public view returns (uint256) {
    return STAKE.getStake(delegate, MAPPING.addressMapping(address(this)), NETUID);
  }

  // 0x805 is a native precompile with no bytecode. Solidity checks EXTCODESIZE
  // on high-level calls without return values. Verify actual custody deltas below.
  function moveStake(bytes memory data) private {
    (bool success,) = address(STAKE).call(data);
    if (!success) revert InvalidStakeTransfer();
  }

  function stake(uint64 amount, uint256 minShares) external nonReentrant {
    if (block.chainid != 945) revert WrongNetwork();
    if (amount == 0 || unlockAt[msg.sender] != 0 || frozen[msg.sender] != 0) revert InvalidPosition();
    uint256 beforeBalance = balance();
    moveStake(abi.encodeCall(IStakeV2.transferStakeFrom,
        (msg.sender, address(this), delegate, NETUID, NETUID, amount)));
    uint256 afterBalance = balance();
    if (afterBalance <= beforeBalance || (beforeBalance == 0 && totalShares != 0)) revert InvalidStakeTransfer();
    uint256 received = afterBalance - beforeBalance;
    if (received > amount) revert InvalidStakeTransfer();
    uint256 units = totalShares == 0 ? received * 1e9 : received * totalShares / beforeBalance;
    if (units == 0 || units < minShares) revert InsufficientShares();
    shares[msg.sender] += units;
    totalShares += units;
    emit Staked(msg.sender, received, units);
  }

  function alpha(address operator) public view returns (uint256) {
    return totalShares == 0 ? 0 : balance() * shares[operator] / totalShares;
  }

  function capacity(address operator) external view returns (uint256) {
    if (unlockAt[operator] != 0 || frozen[operator] != 0) return 0;
    uint256 amount = alpha(operator);
    if (amount == 0 || amount > type(uint64).max) return 0;
    uint256 spot = PRICES.getAlphaPrice(NETUID);
    uint256 moving = PRICES.getMovingAlphaPrice(NETUID);
    uint256 mark = amount * (spot < moving ? spot : moving) / 1e9;
    uint256 sale = PRICES.simSwapAlphaForTao(NETUID, uint64(amount)) * 1e9;
    return mark < sale ? mark : sale;
  }

  function requestExit() external {
    if (shares[msg.sender] == 0 || unlockAt[msg.sender] != 0 || frozen[msg.sender] != 0) revert InvalidPosition();
    unlockAt[msg.sender] = block.timestamp + exitDelay;
    emit ExitRequested(msg.sender, unlockAt[msg.sender]);
  }

  function exit() external nonReentrant {
    if (unlockAt[msg.sender] == 0 || block.timestamp < unlockAt[msg.sender] || frozen[msg.sender] != 0) revert ExitLocked();
    uint256 beforeBalance = balance();
    uint256 amount = beforeBalance * shares[msg.sender] / totalShares;
    if (amount == 0) revert InvalidPosition();
    totalShares -= shares[msg.sender];
    delete shares[msg.sender];
    delete unlockAt[msg.sender];
    moveStake(abi.encodeCall(IStakeV2.transferStake,
        (MAPPING.addressMapping(msg.sender), delegate, NETUID, NETUID, amount)));
    if (balance() != beforeBalance - amount) revert InvalidStakeTransfer();
    emit Exited(msg.sender, amount);
  }
}
