// SPDX-License-Identifier: MIT
pragma solidity ^0.8;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Trustlined} from "../Trustlined.sol";

/// @title Trustline-protected timelock
/// @author Trustline
/// @notice OpenZeppelin `TimelockController` whose proposals need a Trustline proof, with a delay and a Trustline
///         requirement configured per operation (target contract + function selector). Only configured operations,
///         and operations on the timelock itself, can be scheduled.
/// @dev Meant to hold the admin roles of Trustline-protected contracts (and of their Validation Engine), so that
///      their admin functions no longer call `requireTrustline()` themselves: Trustline checks the proposer when an
///      operation is scheduled, and the proof covers the whole `schedule` calldata (target, value, data, delay...).
///      Proposers are therefore accounts that can authenticate with Trustline (EOAs), not multisig contracts.
/// @dev Not meant to own a contract whose admin functions still call `requireTrustline()`, such as a
///      `TrustlineFirewall`: they would need a proof for the timelock itself, which cannot obtain one. The timelock
///      replaces the firewall, with the role it holds on the target.
/// @dev Delays:
///      - `getMinDelay()` (OpenZeppelin) is the floor: no operation can be scheduled with a shorter delay.
///      - `getDefaultDelay()` (at least 1 day) applies to every operation on the timelock itself, including adding an
///        operation. It can never be shorter, so that cancellers always have the time to veto a change of roles or
///        delays: otherwise one operation could set it to zero, and the next ones would act at once.
///      - `setOperationConfig` allows one function of one target, with a delay (at least the floor) and whether a
///        Trustline proof is required, e.g. a short delay and no proof for `unpause` on a Validation Engine. Any
///        other operation is refused, even on the escape delay: the timelock acts only where it was set up to.
///      - `getEscapeDelay()` (at least the default delay, e.g. 7 days): an operation scheduled with at least this
///        delay needs no Trustline proof. The timelock relies on a Validation Engine it may administer itself: if
///        that engine stays paused or cannot validate proofs, proposers can still repair it, or change anything
///        else the timelock allows (including what it allows), on this longer delay, which cancellers can veto as
///        usual.
///      - `executeNow` runs an operation configured with a zero delay right away, without scheduling it (when
///        `getMinDelay()` is zero too), so that the timelock can also stand in front of roles that act at once, as a
///        Trustline firewall does.
///      - `getGracePeriod()` (at least 7 days, e.g. 30 days): a ready operation that is not executed within this time
///        expires, so that a forgotten one cannot be executed much later. It is then as if it had never been
///        scheduled. The expiration is set when the operation is scheduled: changing the grace period neither revives
///        an expired operation nor shortens a scheduled one.
/// @dev Safety rules:
///      - Operations on the timelock itself (roles, delays, configuration) need a Trustline proof (below the escape
///        delay) and at least the default delay; they cannot be configured.
///      - Changing the configuration of an operation needs at least its current delay, so a delay can never be
///        shortened faster than it runs; changing the escape delay needs at least the escape delay.
///      - A delay chosen for an operation always applies, even above the escape delay.
///      - `cancel` and `execute` never need a Trustline proof: cancelling only reduces risk, and the proof was
///        checked at scheduling time.
///      - The timelock is its own admin, for good. Its settings (`setOperationConfig`, `clearOperationConfig`,
///        `setDefaultDelay`, `setEscapeDelay`, `setGracePeriod`, `updateDelay`) can only be called by the timelock
///        itself, so only a ready operation can change them. `DEFAULT_ADMIN_ROLE` is never granted to another account and the
///        timelock never loses it, so roles too change only through scheduled operations; the cancellers are
///        therefore set in the constructor.
contract TrustlinedTimelockController is TimelockController, Trustlined {
    /// @notice Delay and Trustline requirement of one operation (target + selector).
    struct OperationConfig {
        address target;
        bytes4 selector;
        uint256 delay;
        bool trustlineRequired;
    }

    struct StoredConfig {
        bool configured;
        bool trustlineRequired;
        uint256 delay;
    }

    /// @notice Shortest default delay, at deployment and afterwards: the time cancellers always have to veto an operation
    ///         on the timelock itself.
    uint256 public constant MIN_DEFAULT_DELAY = 1 days;

    /// @notice Shortest grace period: below, operations could expire before anyone executes them, including the one
    ///         that would lengthen it.
    uint256 public constant MIN_GRACE_PERIOD = 7 days;

    uint256 private _defaultDelay;
    uint256 private _escapeDelay;
    uint256 private _gracePeriod;
    mapping(bytes32 id => uint256) private _expirations;
    mapping(address target => mapping(bytes4 selector => StoredConfig)) private _configs;

    event DefaultDelayChange(uint256 oldDuration, uint256 newDuration);
    event EscapeDelayChange(uint256 oldDuration, uint256 newDuration);
    event GracePeriodChange(uint256 oldDuration, uint256 newDuration);
    event OperationConfigChange(address indexed target, bytes4 indexed selector, uint256 delay, bool trustlineRequired);
    event OperationConfigCleared(address indexed target, bytes4 indexed selector);
    event CallExecutedNow(address indexed target, uint256 value, bytes data);

    error TimelockUnauthorizedSelfCall(address caller);
    error TimelockInvalidDefaultDelay(uint256 defaultDelay, uint256 minDelay);
    error TimelockSelfOperationNotConfigurable();
    error TimelockDelayTooShort(uint256 delay, uint256 requiredDelay);
    error TimelockInvalidEscapeDelay(uint256 escapeDelay, uint256 defaultDelay);
    error TimelockInvalidGracePeriod(uint256 gracePeriod, uint256 minGracePeriod);
    error TimelockAdminRoleLocked();
    error TimelockOperationNotImmediate(address target, bytes4 selector);
    error TimelockOperationNotConfigured(address target, bytes4 selector);

    /// @param minDelay Floor for every operation (OpenZeppelin `minDelay`).
    /// @param defaultDelay Delay of operations on the timelock itself; at least `MIN_DEFAULT_DELAY` and `minDelay` (e.g. 2 days).
    /// @param escapeDelay From this delay on, scheduling needs no Trustline proof; at least `defaultDelay` (e.g. 7 days).
    /// @param gracePeriod Time a ready operation can still be executed before it expires; at least `MIN_GRACE_PERIOD`
    ///        (e.g. 30 days).
    /// @param proposers Accounts allowed to schedule (and cancel) operations; they must be able to authenticate with Trustline.
    /// @param executors Accounts allowed to execute ready operations (`address(0)` lets anyone execute).
    /// @param cancellers Accounts allowed to cancel only, besides the proposers: e.g. a multisig that can veto any
    ///        operation during its delay.
    /// @param configs The operations the timelock allows at first, each with its delay and Trustline requirement (e.g.
    ///        the admin functions of a Validation Engine, `unpause` among them).
    /// @param trustlineValidationEngineLogic See `Trustlined`.
    /// @param trustlineValidationEngineProxy See `Trustlined`. To share the protected contracts' engine, pass it here
    ///        and deploy the timelock from the engine admin, before the admin moves to this timelock.
    /// @param trustlineValidationEngineOwner See `Trustlined`.
    constructor(
        uint256 minDelay,
        uint256 defaultDelay,
        uint256 escapeDelay,
        uint256 gracePeriod,
        address[] memory proposers,
        address[] memory executors,
        address[] memory cancellers,
        OperationConfig[] memory configs,
        address trustlineValidationEngineLogic,
        address trustlineValidationEngineProxy,
        address trustlineValidationEngineOwner
    )
        TimelockController(minDelay, proposers, executors, address(0))
        Trustlined(trustlineValidationEngineLogic, trustlineValidationEngineProxy, trustlineValidationEngineOwner)
    {
        for (uint256 i = 0; i < cancellers.length; ++i) {
            _grantRole(CANCELLER_ROLE, cancellers[i]);
        }
        _setDefaultDelay(defaultDelay);
        if (escapeDelay < defaultDelay) revert TimelockInvalidEscapeDelay(escapeDelay, defaultDelay);
        _escapeDelay = escapeDelay;
        emit EscapeDelayChange(0, escapeDelay);
        _setGracePeriod(gracePeriod);
        for (uint256 i = 0; i < configs.length; ++i) {
            _setOperationConfig(configs[i].target, configs[i].selector, configs[i].delay, configs[i].trustlineRequired);
        }
    }

    // ---------- Views ----------

    /// @notice Delay of operations on the timelock itself.
    function getDefaultDelay() public view returns (uint256) {
        return _defaultDelay;
    }

    /// @notice Delay from which an operation can be scheduled without a Trustline proof.
    function getEscapeDelay() public view returns (uint256) {
        return _escapeDelay;
    }

    /// @notice Time a ready operation can still be executed before it expires, for the operations scheduled from now
    ///         on (see `getExpiration` for one already scheduled).
    function getGracePeriod() public view returns (uint256) {
        return _gracePeriod;
    }

    /// @notice Last timestamp at which a scheduled operation can be executed; 0 if it is not pending.
    function getExpiration(bytes32 id) public view returns (uint256) {
        return isOperationPending(id) ? _expirations[id] : 0;
    }

    /// @inheritdoc TimelockController
    /// @dev An expired operation is `Unset`: it can no longer be executed, and the same operation can be scheduled
    ///      again, with its full delay. `getTimestamp` still returns the time at which it was ready.
    function getOperationState(bytes32 id) public view virtual override returns (OperationState) {
        OperationState state = super.getOperationState(id);
        if (state == OperationState.Ready && block.timestamp > _expirations[id]) {
            return OperationState.Unset;
        }
        return state;
    }

    /// @notice Configuration of `selector` on `target`; `configured` is false when the operation is not allowed.
    function getOperationConfig(address target, bytes4 selector)
        public
        view
        returns (bool configured, uint256 delay, bool trustlineRequired)
    {
        StoredConfig memory config = _configs[target][selector];
        return (config.configured, config.delay, config.trustlineRequired);
    }

    /// @notice Minimum delay and Trustline requirement to schedule a call of `data` on `target`, below the escape
    ///         delay. With at least `max(delay, getEscapeDelay())`, no Trustline proof is needed.
    /// @dev Reverts with `TimelockOperationNotConfigured` if the operation is neither configured nor on the timelock
    ///      itself.
    function getOperationRequirements(address target, bytes calldata data)
        public
        view
        returns (uint256 delay, bool trustlineRequired)
    {
        bytes4 selector = _selector(data);
        if (target == address(this)) {
            delay = _defaultDelay;
            // Changing the escape delay needs at least the escape delay
            if (selector == this.setEscapeDelay.selector && _escapeDelay > delay) delay = _escapeDelay;
            // Reconfiguring an operation needs at least its current delay
            if (selector == this.setOperationConfig.selector || selector == this.clearOperationConfig.selector) {
                (address configTarget, bytes4 configSelector) = abi.decode(data[4:], (address, bytes4));
                uint256 current = _delayOf(configTarget, configSelector);
                if (current > delay) delay = current;
            }
            return (_atLeastMinDelay(delay), true);
        }
        StoredConfig memory config = _configs[target][selector];
        if (!config.configured) revert TimelockOperationNotConfigured(target, selector);
        return (_atLeastMinDelay(config.delay), config.trustlineRequired);
    }

    // ---------- Scheduling ----------

    /// @inheritdoc TimelockController
    /// @dev Also requires `delay` to cover the operation's delay, and a Trustline proof for the proposer unless the
    ///      operation is configured without one or `delay` reaches the escape delay.
    function schedule(
        address target,
        uint256 value,
        bytes calldata data,
        bytes32 predecessor,
        bytes32 salt,
        uint256 delay
    ) public virtual override {
        (uint256 requiredDelay, bool trustlineRequired) = getOperationRequirements(target, data);
        if (delay < requiredDelay) revert TimelockDelayTooShort(delay, requiredDelay);
        if (trustlineRequired && delay < _escapeDelay) requireTrustline();
        super.schedule(target, value, data, predecessor, salt, delay);
        _setExpiration(hashOperation(target, value, data, predecessor, salt));
    }

    /// @inheritdoc TimelockController
    /// @dev The batch takes the longest delay of its calls, and needs a Trustline proof if any call does, below the
    ///      escape delay.
    function scheduleBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt,
        uint256 delay
    ) public virtual override {
        uint256 requiredDelay;
        bool trustlineRequired;
        for (uint256 i = 0; i < targets.length && i < payloads.length; ++i) {
            (uint256 callDelay, bool callTrustline) = getOperationRequirements(targets[i], payloads[i]);
            if (callDelay > requiredDelay) requiredDelay = callDelay;
            trustlineRequired = trustlineRequired || callTrustline;
        }
        if (delay < requiredDelay) revert TimelockDelayTooShort(delay, requiredDelay);
        if (trustlineRequired && delay < _escapeDelay) requireTrustline();
        super.scheduleBatch(targets, values, payloads, predecessor, salt, delay);
        _setExpiration(hashOperationBatch(targets, values, payloads, predecessor, salt));
    }

    // ---------- Immediate execution ----------

    /// @notice Runs a call of `data` on `target` right away, without scheduling it, if the operation is configured
    ///         with a zero delay and `getMinDelay()` is zero: the same as scheduling it with a zero delay and
    ///         executing it at once, in one transaction. Returns the call's return data.
    /// @dev The caller must be a proposer, and an executor unless anyone can execute. It needs a Trustline proof if
    ///      the operation requires one, as for scheduling it. Operations on the timelock itself must always be
    ///      scheduled: their delay is never zero (`MIN_DEFAULT_DELAY`).
    function executeNow(address target, uint256 value, bytes calldata data)
        public
        payable
        virtual
        onlyRole(PROPOSER_ROLE)
        onlyRoleOrOpenRole(EXECUTOR_ROLE)
        returns (bytes memory)
    {
        bytes4 selector = _selector(data);
        (uint256 requiredDelay, bool trustlineRequired) = getOperationRequirements(target, data);
        if (requiredDelay != 0) revert TimelockOperationNotImmediate(target, selector);
        if (trustlineRequired) requireTrustline();
        (bool success, bytes memory result) = target.call{value: value}(data);
        Address.verifyCallResult(success, result);
        emit CallExecutedNow(target, value, data);
        return result;
    }

    // ---------- Self-administration (through the timelock only) ----------

    /// @notice Allows `selector` on `target`, or changes its delay and Trustline requirement.
    /// @dev Only through the timelock. Operations on the timelock itself cannot be configured.
    function setOperationConfig(address target, bytes4 selector, uint256 delay, bool trustlineRequired) external {
        _onlySelf();
        _setOperationConfig(target, selector, delay, trustlineRequired);
    }

    /// @notice Takes `selector` on `target` off the allowed operations: it can no longer be scheduled.
    /// @dev Only through the timelock.
    function clearOperationConfig(address target, bytes4 selector) external {
        _onlySelf();
        delete _configs[target][selector];
        emit OperationConfigCleared(target, selector);
    }

    /// @notice Sets the delay of operations on the timelock itself.
    /// @dev Only through the timelock; at least `MIN_DEFAULT_DELAY` and `getMinDelay()`, at most `getEscapeDelay()`.
    function setDefaultDelay(uint256 newDelay) external {
        _onlySelf();
        if (newDelay > _escapeDelay) revert TimelockInvalidEscapeDelay(_escapeDelay, newDelay);
        _setDefaultDelay(newDelay);
    }

    /// @notice Sets the delay from which scheduling needs no Trustline proof.
    /// @dev Only through the timelock, with at least the current escape delay; at least `getDefaultDelay()`.
    function setEscapeDelay(uint256 newDelay) external {
        _onlySelf();
        if (newDelay < _defaultDelay) revert TimelockInvalidEscapeDelay(newDelay, _defaultDelay);
        emit EscapeDelayChange(_escapeDelay, newDelay);
        _escapeDelay = newDelay;
    }

    /// @notice Sets the grace period of the operations scheduled from now on.
    /// @dev Only through the timelock; at least `MIN_GRACE_PERIOD`.
    function setGracePeriod(uint256 newPeriod) external {
        _onlySelf();
        _setGracePeriod(newPeriod);
    }

    // ---------- Admin role (the timelock only, for good) ----------

    /// @dev Roles change through scheduled operations (`grantRole`, `revokeRole` called by the timelock). The admin
    ///      role itself stays with the timelock alone: otherwise one operation on the default delay would hand roles
    ///      to an account that then acts without any delay.
    function _grantRole(bytes32 role, address account) internal virtual override returns (bool) {
        if (role == DEFAULT_ADMIN_ROLE && account != address(this)) revert TimelockAdminRoleLocked();
        return super._grantRole(role, account);
    }

    /// @dev The timelock never loses the admin role (it would freeze its roles).
    function _revokeRole(bytes32 role, address account) internal virtual override returns (bool) {
        if (role == DEFAULT_ADMIN_ROLE) revert TimelockAdminRoleLocked();
        return super._revokeRole(role, account);
    }

    // ---------- Internals ----------

    function _setOperationConfig(address target, bytes4 selector, uint256 delay, bool trustlineRequired) private {
        if (target == address(this)) revert TimelockSelfOperationNotConfigurable();
        _configs[target][selector] = StoredConfig({configured: true, trustlineRequired: trustlineRequired, delay: delay});
        emit OperationConfigChange(target, selector, delay, trustlineRequired);
    }

    function _setDefaultDelay(uint256 newDelay) private {
        uint256 shortest = _atLeastMinDelay(MIN_DEFAULT_DELAY);
        if (newDelay < shortest) revert TimelockInvalidDefaultDelay(newDelay, shortest);
        emit DefaultDelayChange(_defaultDelay, newDelay);
        _defaultDelay = newDelay;
    }

    function _setGracePeriod(uint256 newPeriod) private {
        if (newPeriod < MIN_GRACE_PERIOD) revert TimelockInvalidGracePeriod(newPeriod, MIN_GRACE_PERIOD);
        emit GracePeriodChange(_gracePeriod, newPeriod);
        _gracePeriod = newPeriod;
    }

    /// @dev Saturates, so that a huge grace period means no expiration instead of blocking every operation.
    function _setExpiration(bytes32 id) private {
        uint256 ready = getTimestamp(id);
        uint256 gracePeriod = _gracePeriod;
        _expirations[id] = gracePeriod > type(uint256).max - ready ? type(uint256).max : ready + gracePeriod;
    }

    /// @dev Current delay of an operation; the default delay for one not allowed yet, so that adding it is an
    ///      operation on the timelock like any other.
    function _delayOf(address target, bytes4 selector) private view returns (uint256) {
        StoredConfig memory config = _configs[target][selector];
        return config.configured ? config.delay : _defaultDelay;
    }

    /// @dev `getMinDelay()` (which `updateDelay` may raise) is the floor of every delay; OpenZeppelin also enforces it
    ///      when scheduling.
    function _atLeastMinDelay(uint256 delay) private view returns (uint256) {
        uint256 floor = getMinDelay();
        return delay < floor ? floor : delay;
    }

    function _onlySelf() private view {
        if (msg.sender != address(this)) revert TimelockUnauthorizedSelfCall(msg.sender);
    }

    /// @dev Calls with less than 4 bytes of data (plain transfers, fallback) are keyed by selector 0.
    function _selector(bytes calldata data) private pure returns (bytes4) {
        return data.length < 4 ? bytes4(0) : bytes4(data[:4]);
    }
}
