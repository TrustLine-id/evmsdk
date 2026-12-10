// SPDX-License-Identifier: MIT
pragma solidity ^0.8;

/// @dev Minimal CREATE2 factory, standing for a deterministic deployer (CreateX, Safe singleton factory...).
contract TestCreate2Factory {
    event Deployed(address deployed);

    function deploy(bytes memory initCode, bytes32 salt) external returns (address deployed) {
        assembly {
            deployed := create2(0, add(initCode, 0x20), mload(initCode), salt)
        }
        require(deployed != address(0), "Deploy failed");
        emit Deployed(deployed);
    }
}
