// SPDX-License-Identifier: MIT
pragma solidity ^0.8;

/// @dev Stand-in for an administered contract (e.g. a Validation Engine) whose admin is the timelock.
contract TestTimelockTarget {
    address public immutable admin;
    bool public paused = true;
    uint256 public value;

    constructor(address admin_) {
        admin = admin_;
    }

    function unpause() external {
        require(msg.sender == admin, "Not admin");
        paused = false;
    }

    function setValue(uint256 newValue) external {
        require(msg.sender == admin, "Not admin");
        value = newValue;
    }
}
