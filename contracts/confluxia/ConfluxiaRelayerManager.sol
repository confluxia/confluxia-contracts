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

/// Manages the shared withdrawal fee and, optionally, operator stake on one subnet chosen at deployment.
/// Shares are claims on that subnet's alpha, so the netuid cannot change while the contract is in use.
contract ConfluxiaRelayerManager is AccessControlEnumerable, ReentrancyGuard {
  uint16 public constant MAX_WITHDRAWAL_FEE_BPS = 10;
  uint64 public constant WITHDRAWAL_FEE_DELAY = 1 days;
  uint256 private constant BASIS_POINTS = 10_000;
  /// @notice A scheduled change that is not applied within this window must be rescheduled.
  uint64 public constant EXECUTION_WINDOW = 7 days;
  /// @notice Notice period for delegate changes and exit delay increases.
  uint64 public constant ADMIN_NOTICE = 1 days;
  /// @notice Anyone can lift a freeze that the admins have not resolved within this period.
  uint64 public constant MAX_FREEZE = 30 days;
  /// @notice Allowed difference, in alpha rao, between requested and settled stake movements.
  uint256 public constant STAKE_TOLERANCE = 2;
  /// @dev Permanent shares that nobody owns, backed by one virtual alpha rao. They keep the share price and
  /// its rounding fair when few shares exist, and alpha sent here without a deposit goes mostly to them then.
  uint256 private constant VIRTUAL_SHARES = 1e9;
  uint256 private constant TAO_PRECISION = 1e36;
  /// @notice Bittensor settles native transfers in whole rao even when msg.value includes fractional rao.
  uint256 public immutable settlementUnit;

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
  error StakingDisabled();
  error InvalidTreasury();
  error FeeAboveMaximum(uint16 feeBps);
  error FeeUnchanged();
  error FeeUpdateAlreadyScheduled();
  error NoScheduledFeeUpdate();
  error FeeUpdateNotReady(uint64 executeAfter);
  error FeeUpdateExpired(uint64 expiredAt);
  error UpdateAlreadyScheduled();
  error NoScheduledUpdate();
  error UpdateNotReady(uint64 executeAfter);
  error UpdateExpired(uint64 expiredAt);
  error CustodyLost();
  error CustodyIntact();
  error BelowMinimum(uint256 amount);
  error FreezeNotExpired(uint256 expiresAt);
  error FreezeBlocked(uint256 until);
  error SharesOutstanding();
  error NativeTransferFailed();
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
  /// @notice Subnet whose alpha is staked here. Zero means that this manager only handles fees.
  uint16 public immutable NETUID;
  bytes32 public delegate;
  uint256 public totalShares;
  /// @notice Alpha expected under the current delegate. Emissions can only raise the real balance above it.
  uint256 public recordedCustody;

  struct DelegateUpdate {
    bytes32 delegate;
    uint64 executeAfter;
  }
  struct ExitDelayIncrease {
    uint64 delay;
    uint64 effectiveAt;
  }

  /// @notice Set once the subnet is gone. Staking stays closed and positions can be redeemed for TAO.
  bool public windingDown;

  DelegateUpdate public pendingDelegateUpdate;
  ExitDelayIncrease public pendingExitDelay;
  uint64 private baseExitDelay = 7 days;
  mapping(address => uint256) public shares;
  mapping(address => uint256) public unlockAt;
  mapping(address => bytes32) public frozen;
  mapping(address => uint256) public frozenAt;
  mapping(address => uint256) public freezeBlockedUntil;
  /// @dev Exit delay in force when the position was frozen.
  mapping(address => uint64) private frozenExitDelay;
  /// @dev Surplus TAO is credited to the shares that exist when it arrives, so that later deposits cannot claim it.
  uint256 private taoPerShare;
  uint256 private allocatedTao;
  mapping(address => uint256) private taoPerSharePaid;
  mapping(address => uint256) private settledTao;
  mapping(bytes32 => bool) public usedEvidence;
  event Staked(address indexed operator, uint256 alpha, uint256 units);
  event ExitRequested(address indexed operator, uint256 when);
  event Exited(address indexed operator, uint256 alpha);
  event FreezeChanged(address indexed operator, bytes32 indexed evidence, bool active);

  bytes32 public constant FREEZER_ROLE = keccak256("FREEZER_ROLE");
  event ExitDelayUpdated(uint64 previousDelay, uint64 newDelay);
  event ExitDelayIncreaseScheduled(uint64 newDelay, uint64 effectiveAt);
  event DelegateUpdateScheduled(bytes32 indexed delegate, uint64 executeAfter);
  event DelegateUpdateCancelled(bytes32 indexed delegate);
  event DelegateUpdated(bytes32 indexed previousDelegate, bytes32 indexed newDelegate);
  event TaoRedeemed(address indexed operator, uint256 amount);
  event WindDownStarted();
  event SurplusSwept(address indexed treasury, uint256 amount);
  event CustodySynced(uint256 amount);

  constructor(address admin, address payable treasury, uint16 netuid, bytes32 target, address freezer) {
    // Every Bittensor network settles in whole rao, whatever its chain ID. Only the local simulator uses wei.
    settlementUnit = block.chainid == 31337 ? 1 : 1e9;
    // Staking needs both a subnet and a hotkey. Leave both zero for a fee-only manager.
    if ((netuid == 0) != (target == 0)) revert InvalidDelegate();
    NETUID = netuid;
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

  /// @notice Delay applied to new exit requests.
  function exitDelay() public view returns (uint64) {
    ExitDelayIncrease memory pending = pendingExitDelay;
    return pending.effectiveAt != 0 && block.timestamp >= pending.effectiveAt ? pending.delay : baseExitDelay;
  }

  /// @notice Increases apply after ADMIN_NOTICE so that operators can request an exit first.
  /// Decreases apply immediately. Any call replaces a pending increase.
  /// Existing exit requests retain their original unlock timestamp.
  function setExitDelay(uint64 newDelay) external onlyRole(DEFAULT_ADMIN_ROLE) {
    if (newDelay < 1 hours || newDelay > 365 days) revert InvalidTimelock();
    uint64 previous = exitDelay();
    if (newDelay > previous) {
      uint64 effectiveAt = uint64(block.timestamp) + ADMIN_NOTICE;
      baseExitDelay = previous;
      pendingExitDelay = ExitDelayIncrease(newDelay, effectiveAt);
      emit ExitDelayIncreaseScheduled(newDelay, effectiveAt);
    } else {
      baseExitDelay = newDelay;
      delete pendingExitDelay;
      emit ExitDelayUpdated(previous, newDelay);
    }
  }

  /// @notice Anyone can follow a hotkey swap at once, so that operators can exit before the owner can swap again.
  /// Requires that the expected alpha has left the current delegate and is already held under the new hotkey.
  /// Bittensor allows one swap per day, so a notice period here would let the owner lock exits indefinitely.
  function followDelegateSwap(bytes32 newDelegate) external nonReentrant {
    // Also rejects a manager without shares, where no alpha can prove the swap.
    if (!_custodyLost(balance())) revert CustodyIntact();
    if (_custodyLost(_stakeUnder(newDelegate))) revert CustodyLost();
    emit DelegateUpdated(delegate, newDelegate);
    delegate = newDelegate;
  }

  /// @notice Change the delegation target with notice. Needed after a swap only while no shares exist.
  /// Otherwise use followDelegateSwap.
  function scheduleDelegateUpdate(bytes32 newDelegate) external onlyRole(DEFAULT_ADMIN_ROLE) {
    if (NETUID == 0) revert StakingDisabled();
    if (newDelegate == 0 || newDelegate == delegate) revert InvalidDelegate();
    if (pendingDelegateUpdate.executeAfter != 0) revert UpdateAlreadyScheduled();
    uint64 executeAfter = uint64(block.timestamp) + ADMIN_NOTICE;
    pendingDelegateUpdate = DelegateUpdate(newDelegate, executeAfter);
    emit DelegateUpdateScheduled(newDelegate, executeAfter);
  }

  function cancelDelegateUpdate() external onlyRole(DEFAULT_ADMIN_ROLE) {
    DelegateUpdate memory update = pendingDelegateUpdate;
    if (update.executeAfter == 0) revert NoScheduledUpdate();
    delete pendingDelegateUpdate;
    emit DelegateUpdateCancelled(update.delegate);
  }

  /// @notice Anyone can apply the change once the operators' stake is already held under the new hotkey.
  /// The new hotkey must also hold as much as the current one, so that unrecorded emissions are not left behind.
  function executeDelegateUpdate() external nonReentrant {
    DelegateUpdate memory update = pendingDelegateUpdate;
    if (update.executeAfter == 0) revert NoScheduledUpdate();
    if (block.timestamp < update.executeAfter) revert UpdateNotReady(update.executeAfter);
    uint64 expiry = update.executeAfter + EXECUTION_WINDOW;
    if (block.timestamp >= expiry) revert UpdateExpired(expiry);
    uint256 held = _stakeUnder(update.delegate);
    if (_custodyLost(held) || (totalShares != 0 && held + STAKE_TOLERANCE < balance())) revert CustodyLost();
    emit DelegateUpdated(delegate, update.delegate);
    delegate = update.delegate;
    delete pendingDelegateUpdate;
  }

  /// @notice Anyone can record emissions received since the last deposit or exit. Call this regularly: after a swap,
  /// followDelegateSwap only requires the recorded amount under the new hotkey.
  function syncCustody() external nonReentrant {
    uint256 held = balance();
    if (_custodyLost(held)) revert CustodyLost();
    if (totalShares == 0 || held <= recordedCustody) return;
    recordedCustody = held;
    emit CustodySynced(held);
  }

  /// @notice Permanently close staking after the subnet was dissolved and its alpha became TAO here.
  /// Bittensor reuses netuids. Without this, alpha of a new subnet sent to this contract would look like
  /// recovered custody, which blocks redeemTao.
  function startWindDown() external onlyRole(DEFAULT_ADMIN_ROLE) {
    if (NETUID == 0 || windingDown) revert StakingDisabled();
    windingDown = true;
    emit WindDownStarted();
  }

  function freeze(address operator, bytes32 evidence) external onlyRole(FREEZER_ROLE) {
    if (shares[operator] == 0 || frozen[operator] != 0) revert InvalidPosition();
    if (evidence == 0 || usedEvidence[evidence]) revert InvalidEvidence();
    if (block.timestamp < freezeBlockedUntil[operator]) revert FreezeBlocked(freezeBlockedUntil[operator]);
    usedEvidence[evidence] = true;
    frozen[operator] = evidence;
    frozenAt[operator] = block.timestamp;
    frozenExitDelay[operator] = exitDelay();
    emit FreezeChanged(operator, evidence, true);
  }

  function resolve(address operator, bytes32 evidence) external onlyRole(DEFAULT_ADMIN_ROLE) {
    if (evidence == 0 || frozen[operator] != evidence) revert InvalidEvidence();
    _unfreeze(operator, evidence);
  }

  /// @notice Anyone can lift an unresolved freeze after MAX_FREEZE. The position then exits: its exit delay
  /// starts if it was not running, so it has no capacity while new freezes are blocked. Only an admin can
  /// return a frozen position to service, with resolve. A frozen operator cannot request an exit, so a delay
  /// increase that took effect during the freeze does not apply.
  function releaseExpiredFreeze(address operator) external {
    bytes32 evidence = frozen[operator];
    if (evidence == 0) revert InvalidPosition();
    uint256 expiresAt = frozenAt[operator] + MAX_FREEZE;
    if (block.timestamp < expiresAt) revert FreezeNotExpired(expiresAt);
    uint64 delay = exitDelay();
    if (frozenExitDelay[operator] < delay) delay = frozenExitDelay[operator];
    _unfreeze(operator, evidence);
    if (unlockAt[operator] == 0) _startExit(operator, delay);
    // A running exit can end later than the current delay, because it keeps the delay of its request.
    uint256 exitBy = block.timestamp + delay;
    if (unlockAt[operator] > exitBy) exitBy = unlockAt[operator];
    freezeBlockedUntil[operator] = exitBy + ADMIN_NOTICE;
  }

  function _unfreeze(address operator, bytes32 evidence) private {
    delete frozen[operator];
    delete frozenAt[operator];
    delete frozenExitDelay[operator];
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

  /// @notice Anyone can apply the scheduled rate within EXECUTION_WINDOW after the notice period.
  /// An expired change must be cancelled before another can be scheduled.
  function executeWithdrawalFeeUpdate() external {
    FeeUpdate memory update = pendingWithdrawalFeeUpdate;
    if (update.executeAfter == 0) revert NoScheduledFeeUpdate();
    if (block.timestamp < update.executeAfter) revert FeeUpdateNotReady(update.executeAfter);
    uint64 expiry = update.executeAfter + EXECUTION_WINDOW;
    if (block.timestamp >= expiry) revert FeeUpdateExpired(expiry);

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
    return _stakeUnder(delegate);
  }

  function _stakeUnder(bytes32 hotkey) private view returns (uint256) {
    return STAKE.getStake(hotkey, MAPPING.addressMapping(address(this)), NETUID);
  }

  /// @dev True if the alpha backing the shares has moved to another hotkey or been converted to TAO.
  function _custodyLost(uint256 held) private view returns (bool) {
    return totalShares != 0 && (held == 0 || held + STAKE_TOLERANCE < recordedCustody);
  }

  // 0x805 is a native precompile with no bytecode. Solidity checks EXTCODESIZE
  // on high-level calls without return values. Verify actual custody deltas below.
  function moveStake(bytes memory data) private {
    (bool success,) = address(STAKE).call(data);
    if (!success) revert InvalidStakeTransfer();
  }

  function stake(uint64 amount, uint256 minShares) external nonReentrant {
    if (NETUID == 0 || windingDown) revert StakingDisabled();
    if (amount == 0 || unlockAt[msg.sender] != 0 || frozen[msg.sender] != 0) revert InvalidPosition();
    uint256 beforeBalance = balance();
    // Shares priced against missing custody would dilute everyone once the custody is found again.
    if (_custodyLost(beforeBalance)) revert CustodyLost();
    moveStake(abi.encodeCall(IStakeV2.transferStakeFrom,
        (msg.sender, address(this), delegate, NETUID, NETUID, amount)));
    uint256 afterBalance = balance();
    if (afterBalance <= beforeBalance) revert InvalidStakeTransfer();
    uint256 received = afterBalance - beforeBalance;
    if (received > uint256(amount) + STAKE_TOLERANCE) revert InvalidStakeTransfer();
    // Rounding in the depositor's favor stays with the pool.
    if (received > amount) received = amount;
    uint256 units = received * (totalShares + VIRTUAL_SHARES) / (beforeBalance + 1);
    if (units == 0 || units < minShares) revert InsufficientShares();
    _settleTao(msg.sender);
    shares[msg.sender] += units;
    totalShares += units;
    recordedCustody = afterBalance;
    emit Staked(msg.sender, received, units);
  }

  function alpha(address operator) public view returns (uint256) {
    return _toAlpha(shares[operator], balance());
  }

  function _toAlpha(uint256 units, uint256 held) private view returns (uint256) {
    return units * (held + 1) / (totalShares + VIRTUAL_SHARES);
  }

  function capacity(address operator) external view returns (uint256) {
    if (windingDown || unlockAt[operator] != 0 || frozen[operator] != 0) return 0;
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
    _startExit(msg.sender, exitDelay());
  }

  function _startExit(address operator, uint64 delay) private {
    unlockAt[operator] = block.timestamp + delay;
    emit ExitRequested(operator, unlockAt[operator]);
  }

  /// @notice Withdraw the whole position. Reverts if alpha is missing, so that shares are not burned for dust.
  function exit() external nonReentrant {
    if (_custodyLost(balance())) revert CustodyLost();
    _exit(0);
  }

  /// @notice Exit even if alpha is missing, accepting any payout of at least minAlpha.
  function exitWithMinimum(uint256 minAlpha) external nonReentrant {
    _exit(minAlpha);
  }

  function _exit(uint256 minAlpha) private {
    _requireUnlocked();
    uint256 beforeBalance = balance();
    bool lost = _custodyLost(beforeBalance);
    uint256 amount = _toAlpha(shares[msg.sender], beforeBalance);
    if (amount == 0) revert InvalidPosition();
    _burnPosition();
    moveStake(abi.encodeCall(IStakeV2.transferStake,
        (MAPPING.addressMapping(msg.sender), delegate, NETUID, NETUID, amount)));
    uint256 afterBalance = balance();
    if (afterBalance >= beforeBalance) revert InvalidStakeTransfer();
    uint256 moved = beforeBalance - afterBalance;
    if (moved + STAKE_TOLERANCE < amount || moved > amount + STAKE_TOLERANCE) revert InvalidStakeTransfer();
    if (moved < minAlpha) revert BelowMinimum(moved);
    // After a loss, keep the remaining holders' expected custody so that staking stays closed.
    if (!lost) recordedCustody = totalShares == 0 ? 0 : afterBalance;
    emit Exited(msg.sender, moved);
  }

  /// @notice If the subnet's alpha was converted to TAO and credited here, burn an unlocked position
  /// for its share of that TAO. Compare minAmount with claimableTao before calling.
  function redeemTao(uint256 minAmount) external nonReentrant {
    _requireUnlocked();
    if (!windingDown && !_custodyLost(balance())) revert CustodyIntact();
    uint256 amount = claimableTao(msg.sender);
    amount -= amount % settlementUnit;
    if (amount == 0 || amount < minAmount) revert BelowMinimum(amount);
    _burnPosition();
    emit TaoRedeemed(msg.sender, amount);
    (bool success, ) = msg.sender.call{ value: amount }("");
    if (!success) revert NativeTransferFailed();
  }

  /// @notice TAO that the position can redeem, before rounding down to the settlement unit. It only includes TAO
  /// that arrived while the position's shares existed. Leaving with exit gives it up to the remaining operators.
  function claimableTao(address operator) public view returns (uint256) {
    uint256 perShare = taoPerShare;
    uint256 surplus = surplusTao();
    if (totalShares != 0 && surplus > allocatedTao) {
      perShare += (surplus - allocatedTao) * TAO_PRECISION / totalShares;
    }
    return settledTao[operator] + shares[operator] * (perShare - taoPerSharePaid[operator]) / TAO_PRECISION;
  }

  /// @dev Credit new surplus to the existing shares. Call before any change of shares.
  function _settleTao(address operator) private {
    settledTao[operator] = claimableTao(operator);
    uint256 surplus = surplusTao();
    if (totalShares == 0) {
      // Left for sweepSurplus. Later positions have no claim on it.
      allocatedTao = surplus;
    } else if (surplus > allocatedTao) {
      taoPerShare += (surplus - allocatedTao) * TAO_PRECISION / totalShares;
      allocatedTao = surplus;
    }
    taoPerSharePaid[operator] = taoPerShare;
  }

  /// @notice Native currency held beyond the accrued protocol fees.
  /// Bittensor hides its existential deposit (500 rao) from the balance but still lets a contract spend it,
  /// so the visible balance can be lower than the fees, which remain fully claimable.
  function surplusTao() public view returns (uint256) {
    uint256 held = address(this).balance;
    return held > accruedProtocolFees ? held - accruedProtocolFees : 0;
  }

  /// @notice Send surplus TAO to the treasury. Operators have first claim while any shares exist.
  function sweepSurplus() external nonReentrant onlyRole(DEFAULT_ADMIN_ROLE) {
    if (totalShares != 0) revert SharesOutstanding();
    uint256 amount = surplusTao();
    amount -= amount % settlementUnit;
    if (amount == 0) revert NoFeesToClaim();
    address payable treasury = feeTreasury;
    emit SurplusSwept(treasury, amount);
    (bool success, ) = treasury.call{ value: amount }("");
    if (!success) revert TreasuryTransferFailed();
  }

  function _requireUnlocked() private view {
    if (unlockAt[msg.sender] == 0 || block.timestamp < unlockAt[msg.sender] || frozen[msg.sender] != 0) revert ExitLocked();
  }

  /// @dev Reduces expected custody by the position's claim on it, leaving the part that belongs to the virtual
  /// shares. A normal exit then replaces it with the real balance.
  function _burnPosition() private {
    uint256 units = shares[msg.sender];
    _settleTao(msg.sender);
    allocatedTao -= settledTao[msg.sender];
    delete settledTao[msg.sender];
    delete taoPerSharePaid[msg.sender];
    recordedCustody = totalShares == units ? 0 : recordedCustody - _toAlpha(units, recordedCustody);
    totalShares -= units;
    delete shares[msg.sender];
    delete unlockAt[msg.sender];
    // The protection was for this exit, not for a later position.
    delete freezeBlockedUntil[msg.sender];
  }
}
