# Changelog

All notable changes to `@trustline.id/evmsdk` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `TrustlinedTimelockController.executeNow(target, value, data)`: runs an operation configured with
  a zero delay right away, in one transaction, and returns its return data, when `getMinDelay()` is
  zero. The caller must be a proposer, and an executor unless anyone can execute, with a Trustline
  proof if the operation requires one; operations on the timelock itself are always scheduled.
  Event `CallExecutedNow`, error `TimelockOperationNotImmediate`. The timelock can then stand in
  front of roles that act at once, as a `TrustlineFirewall` does.
- `TrustlinedTimelockController`: a grace period for ready operations, see below. `getGracePeriod()`,
  `setGracePeriod(newPeriod)` (through the timelock only), `getExpiration(id)`, `MIN_GRACE_PERIOD`, event
  `GracePeriodChange`, error `TimelockInvalidGracePeriod`.

### Changed

- **Breaking:** `TrustlinedTimelockController` acts only where it was set up to: an operation (target +
  selector) can be scheduled, or run with `executeNow`, only if it is configured; any other operation
  reverts with `TimelockOperationNotConfigured`, even on the escape delay. Operations on the timelock
  itself are always possible: allowing an operation (`setOperationConfig`) takes the default delay,
  and `clearOperationConfig` removes one. `getDefaultDelay()` is now the delay of operations on the
  timelock itself. Before, any unconfigured operation could be scheduled on the default delay with
  a proof, so the timelock could call any contract. **Migration:** pass every operation the
  timelock must perform in `configs`, including the Validation Engine's admin functions kept for
  repairs, and plain transfers (selector `0x00000000`) if it sends value.
- **Breaking:** in `TrustlinedTimelockController`, a ready operation that is not executed within the
  grace period expires: `getOperationState` returns `Unset`, it can no longer be executed, and it can
  be scheduled again with its full delay. Before, it stayed executable for ever. The expiration is set
  when the operation is scheduled, so a new grace period applies only to the operations scheduled
  afterwards. **Migration:** pass `gracePeriod` after `escapeDelay` in the constructor: at least 7
  days, 30 days recommended.
- **Breaking:** `TrustlinedTimelockController` is its own admin, for good. Its constructor takes
  `cancellers` (accounts that can only cancel, e.g. a multisig) in place of `admin`:
  `(minDelay, defaultDelay, escapeDelay, gracePeriod, proposers, executors, cancellers, configs, logic,
  proxy, engineOwner)`. `DEFAULT_ADMIN_ROLE` can no longer be granted to another account, nor revoked
  from or renounced by the timelock (`TimelockAdminRoleLocked`). Before, one operation on the
  default delay could grant it to an outside account, which could then change roles at once, for
  example remove every canceller. The timelock's settings already needed the timelock
  itself. **Migration:** pass the cancellers instead of `address(0)`; an external admin is no
  longer possible.

- **Breaking:** the default delay of `TrustlinedTimelockController` is at least 1 day
  (`MIN_DEFAULT_DELAY`), at deployment and in `setDefaultDelay` (`TimelockInvalidDefaultDelay`).
  Before, one operation could set it to zero, after which roles, delays and allowed operations
  changed at once, and the cancellers could no longer veto anything. The escape delay, at least the
  default delay, can no longer be zero either, which made every proof optional. **Migration:** pass
  a `defaultDelay` of at least 1 day; operations that must act faster get their own delay in
  `configs`.

### Documentation

- README: from zero to a first protected call. Deploy, register the contract on the Onboarding Portal,
  get the account's client id, call the WebSDK's `validate()` right before the transaction, and what
  the revert means when there is no proof.
- A timelock or a multisig contract must not own a `TrustlineFirewall`, whose settings would be locked:
  the timelock replaces the firewall instead.

## [2.0.0] - 2026-12-15

### Added

- `TrustlinedTimelockController`: OpenZeppelin `TimelockController` whose `schedule` /
  `scheduleBatch` require a Trustline proof for the proposer, with a delay and a Trustline
  requirement per operation (target + selector). Operations on the timelock itself need a proof
  and the default delay; reconfiguring an operation needs its current delay; `cancel` and
  `execute` never need a proof. An escape delay (`escapeDelay`, e.g. 7 days) lets proposers schedule
  any operation without a proof, so that the timelock can still repair the Validation Engine it
  relies on. Meant to hold the admin roles of protected contracts and of their
  Validation Engine, whose admin functions then need no `requireTrustline()` of their own.

### Changed

- **Breaking:** the admin of a newly deployed Validation Engine is now an explicit argument
  instead of `msg.sender`:
  - `Trustlined(logic, proxy)` becomes `Trustlined(logic, proxy, initialOwner)`;
  - `__Trustlined_init(logic, proxy)` becomes `__Trustlined_init(logic, proxy, initialOwner)`
    (same for `__Trustlined_init_unchained`);
  - the examples take it too: `PaymentForwarder(logic, proxy, initialOwner)`, and
    `TrustlineFirewall` uses its `initialOwner` as the engine admin.

  `initialOwner` cannot be zero (`Invalid initial owner`) and is ignored when an existing engine
  is reused. **Migration:** pass the account that was deploying the contract to keep the previous
  behaviour. Reason: deployed through a factory (CREATE2 deployer, CreateX, `new C{salt: ...}()`
  in a Foundry script), the factory was `msg.sender` and became an engine admin nobody controls.

### Documentation

- Reusing an existing engine still requires `msg.sender` to be its admin. Once the admin is a
  timelock, which cannot deploy contracts, no new contract can reuse it: contracts sharing an
  engine (e.g. a vault and its adapters) are deployed together, before the admin moves to the
  timelock.

## [1.1.0] - 2026-11-10

### Added

- `TrustlineFirewall` example — generic intermediary that runs `requireTrustline()` then
  forwards any call to a fixed target with a regular `call`, so existing role-based
  contracts can be gated without code changes.
- `TrustlinedBase` — shared Trustline validation / Validation Engine wiring used by both
  the non-upgradeable and upgradeable entry contracts.

### Changed

- Renamed the payment example from `PaymentFirewall` to `PaymentForwarder` to avoid
  confusion with the general-purpose Trustline Firewall.
- Raised OpenZeppelin dependencies to `^5.4.0`.
- Slimmed `Trustlined` and `TrustlinedUpgradeable` to thin wrappers over `TrustlinedBase`.
- Merged the `1.0.7-audited.0` remediations into the mainline release line.

### Security

- Stronger, type-checked ABI encoding for Validation Engine calls (H1).
- EIP-165 checks so configured logic/proxy addresses must implement the Validation Engine
  interface (H2).
- User-provided Validation Engine proxy must be administered by `msg.sender`; documented
  required proxy deployment shape (H4).
- Reject EIP-7702-delegated EOAs as Validation Engine proxy or logic (M13).
- `ValidationEngineAdopted` event when a Validation Engine is bound (I12).
- Documented inheritance / storage-slot constraints (M14), cross-chain address
  non-determinism (L4), and that `checkTrustlineStatus` is query-only (M5).

## [1.0.7-audited.0] - 2026-06-29

### Security

- Audited remediations later folded into `1.1.0` (H1, H2, H4, M5, M13, M14, L4, I12).
  Published as a semver prerelease on the audited line (`> 1.0.6` and `< 1.0.7` range).

## [1.0.7] - 2026-03-31

### Added

- Separate non-upgradeable (`Trustlined`) and upgradeable (`TrustlinedUpgradeable`)
  integration patterns, with tests and mocks.

### Changed

- Stronger, type-checked ABI encoding for Validation Engine interactions.
- Additional checks that configured addresses are actual Validation Engines.

### Fixed

- Hardened the payment example: `SafeERC20`, reentrancy guard, and basic argument checks.

## [1.0.6] - 2026-02-13

### Changed

- Renamed the package to EVM SDK to avoid confusion with the Web SDK.
- Clarified the on-chain validation flow in the documentation.

## [1.0.5] - 2026-02-11

### Documentation

- Expanded the README with clearer integration guidance.

## [1.0.4] - 2026-01-27

### Added

- Automatic Validation Engine proxy deployment when none is supplied.
- Option to pass an existing Validation Engine proxy address at construction.

## [1.0.3] - 2025-08-28

### Added

- Morpho and ERC-3643 validation modes on the Validation Engine interface.

### Fixed

- Address checks in the payment example contract.

### Changed

- Clearer naming for the Validation Engine address surface.

## [1.0.2] - 2025-07-21

### Added

- Advanced Validation Engine interface calls for richer protocol integrations.

### Documentation

- Expanded explanations around Validation Engine usage.

## [1.0.1] - 2025-06-27

### Changed

- Updated OpenZeppelin dependencies.
- Simplified the public Validation Engine interface surface and documented the npm import.

## [1.0.0] - 2025-06-25

### Added

- Initial public release of `@trustline.id/evmsdk`.
- `Trustlined` base for gating contract entrypoints through a Trustline Validation Engine.
- Validation Engine interfaces and the payment example contract.
- Hardhat build, tests, and npm packaging for Solidity consumers.

[Unreleased]: https://github.com/TrustLine-id/evmsdk/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/TrustLine-id/evmsdk/compare/v1.1.0...v2.0.0
[1.1.0]: https://github.com/TrustLine-id/evmsdk/compare/v1.0.7...v1.1.0
[1.0.7-audited.0]: https://github.com/TrustLine-id/evmsdk/releases/tag/v1.0.7-audited.0
[1.0.7]: https://github.com/TrustLine-id/evmsdk/compare/v1.0.6...v1.0.7
[1.0.6]: https://github.com/TrustLine-id/evmsdk/compare/v1.0.5...v1.0.6
[1.0.5]: https://github.com/TrustLine-id/evmsdk/compare/v1.0.4...v1.0.5
[1.0.4]: https://github.com/TrustLine-id/evmsdk/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/TrustLine-id/evmsdk/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/TrustLine-id/evmsdk/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/TrustLine-id/evmsdk/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/TrustLine-id/evmsdk/releases/tag/v1.0.0
