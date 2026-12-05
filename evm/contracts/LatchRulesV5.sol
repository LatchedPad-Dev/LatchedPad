// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LatchRule} from "./LatchRules.sol";

/// @notice Wallets only, v5: only wallets can hold the coin (no code, a delegation designator starting 0xef01, or a
///         Latch vault); it can't be sent to any other contract except its own curve, its pool and Latch's contracts.
///         The same wallet test as LatchTokenV5.
contract RuleWalletsOnlyV5 is LatchRule {
    bytes32 public immutable VAULT_CLONE_CODEHASH;

    constructor(bytes32 vaultCloneCodehash) { VAULT_CLONE_CODEHASH = vaultCloneCodehash; }

    function _configure(address, bytes calldata) internal override {}

    function _ok(address coin, address, address to, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind == DEPOSIT || _venue(coin, to)) return true; // selling to its curve or pool, locking, redeeming
        uint256 size;
        assembly ("memory-safe") { size := extcodesize(to) }
        if (size == 0) return true;
        if (size >= 2) {
            uint256 head;
            assembly ("memory-safe") { let q := mload(0x40) extcodecopy(to, q, 0, 2) head := shr(240, mload(q)) }
            if (head == 0xef01) return true;
        }
        return to.codehash == VAULT_CLONE_CODEHASH;
    }
}
