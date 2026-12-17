# Trustline EVM SDK

A Solidity SDK for protecting EVM-compatible smart contracts from unauthorized access and malicious transactions by integrating Trustline's Oracle with multiple on-chain data sources.

## Features

- ✅ **Transaction Validation** - Validate blockchain transactions with customizable policies
- ✅ **Sanctions Checking** - Verify addresses against sanctions lists
- ✅ **Multiple Validation Modes** - Support for Dapp, Uniswap V4, Morpho V2, and ERC-3643 modes
- ✅ **Address Verification** - Check sender and recipient addresses for compliance
- ✅ **Upgradeable Support** - Dedicated base contract for proxy-based deployments (see [Integration constraints](#integration-constraints))
- ✅ **ERC20 & ERC3643 Support** - Secure operations on standard token contracts
- ✅ **Proxy Deployment** - Automatic Validation Engine proxy deployment
- ✅ **Flexible Integration** - Use existing Validation Engine or deploy new instance
- ✅ **Firewall intermediary** - Generic forward proxy to protect existing contracts with configurable access roles
- ✅ **Trustline-protected timelock** - `TrustlinedTimelockController`: admin operations are scheduled with a Trustline proof, with a delay per operation

## Installation

```sh
npm install @trustline.id/evmsdk
```

## Architecture

Validation is performed through a small set of on-chain/off-chain components:

- **Your contract** — Inherits from `Trustlined` and calls `requireTrustline()` before sensitive operations (or `checkTrustlineStatus()` when a non-enforcing query is needed). It holds the address of a **Validation Engine proxy**.
- **Validation Engine proxy** — An ERC1967 proxy that your contract talks to. It delegates all calls to the **Validation Engine logic** contract, so the implementation can be upgraded without changing your contract’s configuration. This proxy is deployed automatically when your contract is deployed or initialized, if you do not provide an existing proxy. **Do not deploy this proxy manually** - manual deployment risks a separate, non-atomic `initialize` step and an uninitialized or misconfigured engine.
- **Validation Engine logic** — The implementation contract that runs Trustline's transaction validation logic. It verifies certificates issued by **Trustline's Oracle backend** (and optionally consults other oracles) to decide whether a transaction and its addresses are authorized. Trustline deploys it on supported blockchains.
- **Trustline's Oracle backend** — Trustline’s off-chain service that issues validation certificates to the on-chain Validation Engine.
- **Other oracles** — The Validation Engine can aggregate data from additional on-chain oracles (e.g. sanctions lists) so validation uses multiple data sources.
- **TrustlineFirewall** — Intermediary that forwards calls to an existing target after validation. Configure the target so privileged actions are allowed only from the firewall address; callers invoke the firewall, which runs `requireTrustline()` then forwards with a regular `call` (the target sees the firewall as `msg.sender`).

In short: your contract → Validation Engine proxy → Validation Engine logic → Trustline Oracle backend + other oracles. You only configure your contract with the logic address or an already-deployed proxy (for advanced use cases) at deploy time; the rest is handled by Trustline’s infrastructure. Alternatively, deploy a **TrustlineFirewall** in front of a contract you do not want to modify directly.

## Quick Start

### Basic Contract Integration (non-upgradeable)

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8;

import {Trustlined} from "@trustline.id/evmsdk/contracts/Trustlined.sol";

contract MyContract is Trustlined {
    constructor(
        address trustlineValidationEngineLogic,
        address trustlineValidationEngineProxy,
        address trustlineValidationEngineOwner
    ) Trustlined(trustlineValidationEngineLogic, trustlineValidationEngineProxy, trustlineValidationEngineOwner) {}

    function transfer(address recipient, uint256 amount) external {
        // Validate sender only
        requireTrustline();
        
        // Your transfer logic here
        // ...
    }

    function transferWithRecipientCheck(address recipient, uint256 amount) external {
        // Validate both sender and recipient
        address[] memory addresses = new address[](1);
        addresses[0] = recipient;
        requireTrustline(addresses);
        
        // Your transfer logic here
        // ...
    }
}
```

> Use `Trustlined` for regular (non-proxy) deployments where constructor initialization is expected.

### Validation Engine owner

The third argument, `trustlineValidationEngineOwner`, is the admin of the Validation Engine deployed with your contract (it also receives the engine's auditor and pauser roles). It is explicit, and cannot be zero: the engine admin is never taken from `msg.sender`. When your contract is deployed through a factory (deterministic CREATE2 deployer, CreateX, Safe singleton factory, or `new MyContract{salt: ...}()` in a Foundry script), `msg.sender` is the factory, which would otherwise become an admin that nobody controls. The owner is part of the init code, so a CREATE2 address commits to it.

Pass your deployer account to keep the usual flow (onboard and configure the engine, then hand its admin over to a timelock), or your multisig directly. The argument is ignored when reusing an existing engine (see below).

### Using Existing Validation Engine Proxy

If you already have a Validation Engine proxy that was **previously deployed atomically** by another `Trustlined` contract (via the auto-deploy path below), you can reuse it:

```solidity
contract MyContract is Trustlined {
    constructor(address existingValidationEngineProxy) 
        Trustlined(address(0), existingValidationEngineProxy, address(0)) {}
    
    // If you pass address(0) for logic, the provided proxy will be used (the owner argument is ignored)
}
```

Only the engine's admin can reuse it: the deployment reverts with `Invalid validation engine admin` unless `msg.sender` of your constructor (or initializer) is the engine's `defaultAdmin()`. Once the engine admin is a `TimelockController`, which cannot deploy contracts, **no new contract can reuse the engine**. Contracts meant to share an engine (for example a vault and its adapters) must therefore be deployed together, from the admin account, before the admin is handed over to the timelock. A contract added later gets its own engine. A contract deployed through a factory cannot reuse an engine either, since the factory is `msg.sender`.

> **Important:** Never deploy a Validation Engine proxy manually (e.g. with a standalone `ERC1967Proxy` deployment followed by a separate `initialize` call). Only use proxies created by `Trustlined` during contract deployment, which deploys the proxy and calls `initialize` in a single atomic step. A manually deployed proxy may be left uninitialized or initialized by the wrong account.

### Deploying New Validation Engine Proxy

To deploy a new Validation Engine proxy, pass the Trustline logic address and `address(0)` for the proxy. Deployment and initialization happen **atomically** during your contract's deployment - do not deploy the proxy yourself:

```solidity
contract MyContract is Trustlined {
    constructor(address validationEngineLogic, address validationEngineOwner) 
        Trustlined(validationEngineLogic, address(0), validationEngineOwner) {}
    
    // A new Validation Engine proxy will be deployed automatically during contract deployment
}
```

### Cross-chain deployment

Validation Engine proxy addresses are **not deterministic across chains**. Track the addresses by reading the deployed proxies from the `ValidationEngineDeployed` event or by calling `validationEngine()` after deployment.

### Integration constraints

#### Required

- **Direct inheritance** into your own contract (or upgradeable implementation). Each base gets its own slots in a single, shared layout — this works with tokens, vaults, and other standards.
- On upgradeable contracts, inherit `TrustlinedUpgradeable` and call **`__Trustlined_init`** from your `initializer` (the `Trustlined` constructor does not run on the proxy).

#### Not supported

- **Diamond (EIP-2535) facets**, **delegatecall routers**, or any module whose code runs against **foreign storage**. There, facet layout slot 0 maps to the host's slot 0 and `validationEngine` can read or write the wrong value — validation may be bypassed or broken.
- **Changing inheritance order** across upgrades (inserting or reordering bases shifts where `validationEngine` lives and corrupts storage).

#### Recommended

- Keep inheritance order **stable** across upgrades.
- When combining with other bases that use unstructured storage (e.g. `ERC20`), list them in a fixed order and treat the full layout as part of your upgrade checklist. Listing `Trustlined` leftmost places `validationEngine` at slot 0; listing it after `ERC20` places it at the next free slot — **both are valid** in direct inheritance.

```solidity
// Supported — standalone dapp
contract MyDapp is Trustlined {
    constructor(address logic, address proxy, address engineOwner) Trustlined(logic, proxy, engineOwner) {}
}

// Supported — token; ERC20 and Trustlined each own distinct slots
contract MyToken is ERC20, Trustlined {
    constructor(address logic, address proxy, address engineOwner)
        ERC20("My Token", "MYT")
        Trustlined(logic, proxy, engineOwner)
    {}

    function transfer(address to, uint256 amount) public override returns (bool) {
        address[] memory addresses = new address[](1);
        addresses[0] = to;
        requireTrustline(addresses);
        return super.transfer(to, amount);
    }
}

// Supported — upgradeable; Initializable uses ERC-7201 namespaced storage in OpenZeppelin v5+
contract MyDapp is Initializable, TrustlinedUpgradeable {
    function initialize(address logic, address proxy, address engineOwner) public initializer {
        __Trustlined_init(logic, proxy, engineOwner);
    }
}

// Not supported — facet code runs in the Diamond's storage, not the facet's layout
contract MyFacet is Trustlined { ... }  // when used as an EIP-2535 delegatecall facet
```

## From zero to a first protected call

`requireTrustline()` reverts until Trustline has published a proof for that exact call. Four steps get
you there:

1. **Deploy your contract** with the Validation Engine logic address of your chain, from the
   [Supported Blockchains](https://dev.trustline.id/implementation-list) page, and `address(0)` as the
   proxy: a new engine is deployed with it (see
   [Deploying New Validation Engine Proxy](#deploying-new-validation-engine-proxy)).
2. **Register it** on the [Onboarding Portal](https://onboarding.trustline.id): its chain, its address
   (with a Trustline Firewall, the firewall's), its Validation Engine (`validationEngine()`), and the
   policies mapped to its protected functions.
3. **Copy the client id** of your Onboarding Portal account: one for the account, whatever the number
   of dApps and contracts it registers.
4. **In your frontend**, call `trustline.validate()` of the [WebSDK](https://github.com/TrustLine-id/websdk)
   with that client id, right before the transaction. When the action is approved, it publishes the
   proof on chain. Then send the transaction with the same sender, contract, value, function and
   arguments.

If the call reverts with `Transaction requires valid oracle approval`, there is no proof for that exact
call:

- the contract is not registered, or the function has no policy;
- `validate()` was not called, or the action was not approved;
- the transaction differs from what was validated: sender, value, function or an argument;
- the proof expired, or an earlier call already used it: each proof covers one call.

`Transaction involves sanctioned addresses` means that the sender, or an address passed to
`requireTrustline`, is sanctioned.

## Trustline-protected timelock

`TrustlinedTimelockController` is OpenZeppelin's `TimelockController` with Trustline on proposals. Give it the admin roles of your protected contracts and of their Validation Engine: their admin functions then need no `requireTrustline()` of their own (a timelock or a multisig could not obtain a proof as `msg.sender`), Trustline checks the **proposer** when an operation is scheduled, and the proof covers the whole `schedule` call (target, calldata, delay). Proposers must therefore be accounts that can authenticate with Trustline (EOAs).

Do not give the timelock a role whose functions call `requireTrustline()` themselves: they would ask for a proof for the timelock, which cannot obtain one, and could no longer be called. This is the case of the owner of a [Trustline Firewall](#trustline-firewall). The timelock does not administer a firewall, it **replaces** it: give it directly the role that the firewall would hold on the target (see [Immediate operations](#immediate-operations) for the operations that must act at once).

The timelock acts only where it was set up to: an operation, identified by its target contract and function selector, can be scheduled only if it is configured, with a delay and a Trustline requirement. Operations on the timelock itself are always possible.

| Operation | Delay | Trustline proof to schedule |
|---|---|---|
| Configured (`setOperationConfig`) | its own delay, at least `getMinDelay()` | as configured |
| Configured with a zero delay, with `getMinDelay()` zero | none: `executeNow` runs it at once (see [Immediate operations](#immediate-operations)) | as configured |
| On the timelock itself (roles, delays, configuration) | at least `getDefaultDelay()`, and at least the current delay of the operation being reconfigured (of the escape delay, for `setEscapeDelay`) | required, not configurable |
| Any of the above, scheduled with at least `getEscapeDelay()` | as above | **not required** (escape hatch, see below) |
| Not configured | **refused** (`TimelockOperationNotConfigured`), even on the escape delay | — |
| `cancel` (proposers, cancellers), `execute` (executors, or anyone if `address(0)` is one) | — | never |

The default delay is at least 1 day (`MIN_DEFAULT_DELAY`), at deployment and afterwards, so that cancellers always have the time to veto a change of the timelock's roles, delays or allowed operations. Otherwise one operation could set it to zero, and the next ones would act at once.

A ready operation must be executed within the grace period, `getGracePeriod()` (recommended: 30 days, at least 7), or it expires: it is then as if it had never been scheduled, and it can be scheduled again with its full delay. A forgotten operation can therefore not be executed months later. The expiration is set when the operation is scheduled (`getExpiration(id)`): changing the grace period (`setGracePeriod`) neither revives an expired operation nor shortens a scheduled one. An operation that waits for another one (`predecessor`) can be executed only if that one was.

A batch takes the longest delay of its calls and needs a proof if any call does, below the escape delay. The allowed operations are passed to the constructor; afterwards they change only through the timelock: allowing one takes the default delay, changing or removing one at least its current delay (`clearOperationConfig` removes it).

Recommended configuration for a Validation Engine whose admin is the timelock (the engine's own `pause()` stays outside the timelock and outside Trustline, held by `PAUSER_ROLE` so that it can act at once). List every function you may need, including the ones meant for repairs: allowing one later through the escape hatch adds the escape delay to the repair.

| Engine operation | Delay | Trustline |
|---|---|---|
| `upgradeToAndCall`, `setValidationConfiguration`, `updateValidationRegistry`, `beginDefaultAdminTransfer`, `changeDefaultAdminDelay` | long (e.g. the default delay) | yes |
| `grantRole`, `rollbackDefaultAdminDelay` | the default delay | yes |
| `revokeRole` | the default delay | **no**: it only takes a role away, and must be possible while the engine is paused (see [Incident response](#incident-response)) |
| `acceptDefaultAdminTransfer` | the default delay | **no**: it only completes a transfer the current admin started |
| `cancelDefaultAdminTransfer` | short, below the engine's admin transfer delay (3 days initially), or it comes too late | **no**: it only drops a pending transfer, and must be possible while the engine is paused, as accepting the transfer is |
| `unpause(uint256)` | short | **no**: while the engine is paused it rejects every proof, so resuming must not need one |

Constructor: `(minDelay, defaultDelay, escapeDelay, gracePeriod, proposers, executors, cancellers, configs, logic, proxy, engineOwner)`, with `minDelay ≤ defaultDelay ≤ escapeDelay` and a default delay of at least 1 day (recommended escape delay: 7 days; grace period: 30 days). Proposers can also cancel; `cancellers` can only cancel, e.g. a multisig that can veto any operation during its delay. To share the engine of the contracts it administers, pass it as `proxy` and deploy the timelock from the engine admin, together with those contracts and before the admin moves to the timelock (see [Using Existing Validation Engine Proxy](#using-existing-validation-engine-proxy)).

The timelock is its own admin, for good. Its settings (`setOperationConfig`, `clearOperationConfig`, `setDefaultDelay`, `setEscapeDelay`, `setGracePeriod`, `updateDelay`) can only be called by the timelock itself, so only a ready operation can change them. `DEFAULT_ADMIN_ROLE` is never granted to another account and the timelock never loses it (`grantRole`, `revokeRole` and `renounceRole` on it revert with `TimelockAdminRoleLocked`), so roles too change only through scheduled operations. Otherwise one operation on the default delay could hand the admin role to an outside account, which could then change roles at once, for example remove every canceller.

### Immediate operations

`executeNow(target, value, data)` runs an operation configured with a zero delay right away, in one transaction, without scheduling it, and returns the call's return data: the same as scheduling it with a zero delay and executing it at once. It needs `getMinDelay()` to be zero and the operation to be configured with a zero delay; the caller must be a proposer, and an executor unless anyone can execute, with a Trustline proof if the operation requires one. Operations on the timelock itself are always scheduled. Cancellers cannot veto an immediate operation: configure a zero delay only for operations that must act at once.

The timelock can then stand in front of every role of a protected contract, as a [Trustline Firewall](#trustline-firewall) does, one timelock per role: on a vault, for example, a real delay for the owner's operations, and zero delays for the allocator's reallocations and the sentinel's emergency operations. Unlike a firewall, which forwards any function of its target, the timelock calls only the functions allowed for the role; and unlike a firewall's operators, the proposers and executors of a role change only through scheduled operations, under the cancellers' veto.

### Escape hatch

The timelock relies on a Validation Engine, often the very one it administers. If that engine cannot validate proofs (it stays paused, its registry no longer trusts the oracle, a proposer can no longer authenticate), operations that need a proof could not be scheduled, including the ones that would repair it. A proposer can therefore schedule any allowed operation, or any operation on the timelock itself (allowing another one, for example), without a proof with a delay of at least `getEscapeDelay()`. Cancellers can veto it like any other operation, and a delay configured above the escape delay still applies. Changing the escape delay (`setEscapeDelay`) needs at least the current escape delay; the default delay cannot exceed it.

### Registering the timelock with Trustline

The timelock is a protected contract like any other: its `schedule`, `scheduleBatch` and `executeNow` ask Trustline for a proof for the proposer. Register it on [onboarding.trustline.id](https://onboarding.trustline.id), which does this for you if you wish: its address on your chain, its Validation Engine, and a policy for `schedule`, `scheduleBatch` and `executeNow`, e.g. "the proposer is a known member of the team". The proof covers the whole call, so the policy sees the targets and their calldata. Until it is registered, Trustline refuses every proof for it: only operations configured without a proof, and the escape hatch, can be scheduled.

### Incident response

- **A pauser keeps the engine paused.** `pause()` is immediate and a compromised pauser can pause again after every `unpause`. While the engine is paused it rejects every proof, which is why `revokeRole` and `unpause` are configured without one: schedule `revokeRole(PAUSER_ROLE, <pauser>)` and `unpause(<pausedAt>)` in one `scheduleBatch` (or `unpause` with the `revokeRole` operation as `predecessor`), so that the engine resumes only once the pauser is gone. `grantRole` waits until the engine runs again.
- **Several operations resume the engine.** `unpause` takes the timestamp of the pause it lifts (the engine's `pausedAt()`), so a second one scheduled during the same incident cannot lift a later pause. Cancel it anyway once the engine runs again, as any operation that is no longer needed.
- **The registry changes.** Every engine of the chain reads `isOracle` from the Trustline registry: a new oracle is public on the registry's timelock for its whole delay (at least 48 hours) before it can publish. Watch the registry's and its timelock's events; if a change is not acceptable, pause your engine (your pausers act at once), then move it to another registry (`updateValidationRegistry`, through the escape hatch if the engine can no longer validate proofs).
- **The engine cannot validate proofs** (lost oracle, proposer locked out): use the escape hatch.

## API Reference

### Contract: `Trustlined`

Base abstract contract that provides transaction validation functionality. Inherit from this contract to add Trustline validation to your smart contracts.

#### Constructor

```solidity
constructor(
    address trustlineValidationEngineLogic,
    address trustlineValidationEngineProxy,
    address trustlineValidationEngineOwner
)
```

**Parameters:**
- `trustlineValidationEngineLogic`: The Validation Engine logic contract address. Used only if `trustlineValidationEngineProxy` is `address(0)`. If both are provided, `trustlineValidationEngineProxy` takes precedence.
- `trustlineValidationEngineProxy`: Optional Validation Engine proxy address. If provided (non-zero), it will be used directly. If `address(0)`, a new proxy will be deployed using the logic contract.
- `trustlineValidationEngineOwner`: Admin of the newly deployed Validation Engine proxy; cannot be zero. Ignored when `trustlineValidationEngineProxy` is non-zero. See [Validation Engine owner](#validation-engine-owner).

**Behavior:**
- If `trustlineValidationEngineProxy` is non-zero: Uses the provided proxy directly (must have been deployed atomically by `Trustlined`, and the caller must be its `defaultAdmin`)
- If `trustlineValidationEngineProxy` is `address(0)`: Deploys a new ERC1967 proxy using `trustlineValidationEngineLogic` and calls `initialize(trustlineValidationEngineOwner)` in the same transaction - **never deploy this proxy manually**. The proxy address is chain-specific and non-deterministic across networks (see [Cross-chain deployment](#cross-chain-deployment)).

#### Functions

`requireTrustline` and `checkTrustlineStatus` serve different roles:

| Function | Role | Enforces compliance? |
|----------|------|----------------------|
| `requireTrustline(...)` | **Enforcing call** — reverts if the transaction is not compliant | Yes |
| `checkTrustlineStatus(...)` | **Query** — returns `true` or `false` without reverting | No |

Use `requireTrustline()` to guard state-changing operations. Use `checkTrustlineStatus()` only when you need the result (e.g. a `view` function, or conditional branching). If you call `checkTrustlineStatus()` before a state-changing operation and want to block non-compliant callers, you **must** wrap it: `require(checkTrustlineStatus(), "...")`. Calling `checkTrustlineStatus()` alone does not prevent execution.

##### `requireTrustline()`

**Enforcing call.** Requires a trusted transaction and a non-sanctioned `msg.sender`. Reverts if the transaction is not compliant.

```solidity
function requireTrustline() internal
```

**Usage:**
```solidity
function transfer(uint256 amount) external {
    requireTrustline(); // Validates msg.sender only
    // Your logic here
}
```

##### `requireTrustline(address[] memory addresses)`

Requires a trusted transaction and non-sanctioned `msg.sender` + addresses. Reverts if the transaction is not compliant.

```solidity
function requireTrustline(address[] memory addresses) internal
```

**Parameters:**
- `addresses`: An array of addresses that will be verified by the policy (e.g., recipients, token addresses)

**Usage:**
```solidity
function payTokens(address recipient, address token, uint256 amount) external {
    address[] memory addresses = new address[](2);
    addresses[0] = recipient;
    addresses[1] = token;
    requireTrustline(addresses); // Validates msg.sender, recipient, and token
    // Your logic here
}
```

##### `checkTrustlineStatus()`

Checks whether a transaction is trusted and verifies `msg.sender` against sanctions lists. Returns `true` if compliant, `false` otherwise.

```solidity
function checkTrustlineStatus() internal view returns (bool)
```

**Usage:**
```solidity
function canTransfer() external view returns (bool) {
    return checkTrustlineStatus();
}
```

##### `checkTrustlineStatus(address[] memory addresses)`

Checks whether a transaction is trusted and verifies `msg.sender` + addresses against sanctions lists. Returns `true` if compliant, `false` otherwise.

```solidity
function checkTrustlineStatus(address[] memory addresses) internal view returns (bool)
```

**Parameters:**
- `addresses`: An array of addresses that will be verified by the policy

**Usage:**
```solidity
function canPay(address recipient) external view returns (bool) {
    address[] memory addresses = new address[](1);
    addresses[0] = recipient;
    return checkTrustlineStatus(addresses);
}
```

#### Public Variables

##### `validationEngine`

The Trustline ValidationEngine contract address. This is set during contract initialization.

```solidity
IValidationEngine public validationEngine;
```

#### Events

##### `ValidationEngineDeployed`

Emitted when a new Validation Engine proxy is deployed for this client contract.

```solidity
event ValidationEngineDeployed(
    address indexed client,
    address indexed engineProxy,
    address indexed logic,
    address initialOwner
);
```

**Parameters:**
- `client`: The address of the integrating contract (i.e., the contract inheriting from Trustlined)
- `engineProxy`: The freshly deployed ERC1967 proxy address for the Validation Engine instance
- `logic`: The Validation Engine implementation (logic) contract the proxy points to at deployment time
- `initialOwner`: The address passed to the engine's `initialize(address)` call (the explicit engine owner passed to `Trustlined` / `__Trustlined_init`)

##### `ValidationEngineAdopted`

Emitted when an existing Validation Engine proxy is adopted by this client contract.

```solidity
event ValidationEngineAdopted(
    address indexed client,
    address indexed engineProxy
);
```

**Parameters:**
- `client`: The address of the integrating contract (i.e., the contract inheriting from Trustlined)
- `engineProxy`: The Validation Engine proxy address being reused

## Validation Modes

The SDK supports different validation modes for various DeFi protocols. These can be used with the advanced `IValidationEngine` interface methods:

- **`Dapp`** (default) - Custom dapp validation mode
- **`UniswapV4`** - Uniswap V4 protocol validation
- **`MorphoV2`** - Morpho V2 protocol validation
- **`ERC3643`** - ERC-3643 token standard validation

## Examples

### Payment Forwarder

A complete example that ensures all payments are compliant. See the [PaymentForwarder.sol](contracts/examples/PaymentForwarder.sol) contract for the full implementation.

### Trustline Firewall

Generic intermediary for protecting an **existing contract** without embedding Trustline in every method. Callers invoke the firewall; it runs `requireTrustline()`, then forwards calldata and value to a fixed **target** with a regular `call`. The target executes in its own context and sees `msg.sender` as the firewall address.

Typical setup: grant each firewall the privileged role it protects on the target (e.g. owner, curator, allocator), then route operations through that firewall instead of calling the target directly. When the protocol has several distinct roles, deploy **one firewall per role**, each with its own operators. To give a role delays, cancellers or an escape hatch as well, give it to a [Trustline-protected timelock](#trustline-protected-timelock) instead of a firewall.

#### Access model

| Role | Scope |
|------|-------|
| **`owner`** | Single admin — `setTarget`, `setOwner`, `setOperator`, `setPublicForward` (all Trustline-protected) |
| **`isOperator`** | Mapping of addresses allowed on the protected forward path (`fallback` / `receive`) |
| **`publicForward`** | When `true`, any address may use the forward path (still Trustline-gated) |

The owner must be an account that can authenticate with Trustline (an EOA), **not a timelock or a multisig contract**: its functions need a proof for the owner itself. Such an owner could not obtain one, and the firewall's settings, its owner included, would be locked. This concerns the firewall's owner only: the admin of its Validation Engine can be a timelock.

The owner is **not** an operator by default. To let the admin forward calls, call `setOperator(owner, true)`. To allow unrestricted callers on protected methods, call `setPublicForward(true)`.

#### Deployment

```solidity
import {TrustlineFirewall} from "@trustline.id/evmsdk/contracts/examples/TrustlineFirewall.sol";

new TrustlineFirewall(
    targetAddress,
    validationEngineLogic,
    validationEngineProxy,  // address(0) to auto-deploy a new proxy
    adminOwner,
    initialOperator,        // address(0) to skip
    initialPublicForward    // false = operators only
);
```

See [TrustlineFirewall.sol](contracts/examples/TrustlineFirewall.sol) for the full implementation.

## Upgradeable Contracts

For proxy-based deployments, use `TrustlinedUpgradeable`. Do not use `Trustlined` directly in an upgradeable implementation.

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {TrustlinedUpgradeable} from "@trustline.id/evmsdk/contracts/TrustlinedUpgradeable.sol";

contract UpgradeableContract is Initializable, TrustlinedUpgradeable {
    function initialize(
        address trustlineValidationEngineLogic,
        address trustlineValidationEngineProxy,
        address trustlineValidationEngineOwner
    ) public initializer {
        __Trustlined_init(trustlineValidationEngineLogic, trustlineValidationEngineProxy, trustlineValidationEngineOwner);
    }

    function transfer(address to, uint256 amount) external {
        address[] memory addresses = new address[](1);
        addresses[0] = to;
        requireTrustline(addresses);
        // Your logic here
    }
}
```

### Which base contract should I use?

- Use `Trustlined` for non-upgradeable contracts deployed directly.
- Use `TrustlinedUpgradeable` for contracts deployed behind a proxy (UUPS/Transparent pattern).
- Always call `__Trustlined_init(...)` from your contract initializer when using `TrustlinedUpgradeable`.

## Build

Build the SDK:

```sh
npm run build
```

This generates:
- `artifacts/` - Compiled contract artifacts
- `dist/bundle.js` - Browser bundle (for JavaScript usage)

Compile contracts only:

```sh
npm run compile
```

## Security Considerations

- Never deploy a Validation Engine proxy manually - always let `Trustlined` deploy and initialize it atomically, or reuse a proxy previously created that way
- Integrate via **direct inheritance** only — not as a Diamond facet or delegatecall module (see [Integration constraints](#integration-constraints))
- Validation Engine proxy addresses are chain-specific; do not assume cross-chain address parity when auto-deploying (see [Cross-chain deployment](#cross-chain-deployment))
- Validation Engine logic and proxy addresses must be genuine contracts — EIP-7702 delegated EOAs (code prefix `0xef0100`) are rejected
- Always validate addresses that receive funds or tokens
- Use `requireTrustline(addresses[])` when checking recipients
- Use `requireTrustline()` for sender-only validation when appropriate
- The Validation Engine must be properly configured and deployed

## License

MIT

## Links

- **Homepage:** https://www.trustline.id
- **Repository:** https://github.com/TrustLine-id/evmsdk
- **Issues:** https://github.com/TrustLine-id/evmsdk/issues

## Support

Not sure how to get started? Contact us at contact@trustline.id
