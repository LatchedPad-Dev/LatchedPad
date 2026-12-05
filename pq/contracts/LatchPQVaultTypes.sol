// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A vault's whole configuration. It is part of the vault's CREATE2 salt, so it can never change.
struct Policy {
    bytes16 lmsI;         // RFC 8554 key identifier, derived per vault and per chain
    bytes32 lmsRoot;      // LMS public key root T[1]
    address owner;        // ECDSA owner; zero if and only if startLocked
    uint32 delay;         // seconds; 48 hours <= delay <= 30 days unless startLocked
    bytes32 freezeHead;   // head of a Keccak hash chain; zero = no freeze
    bool startLocked;     // LOCKED from birth: no ECDSA path at all
    bool lockOnCanary;    // GUARDED becomes LOCKED once the canary fires
}

/// @notice One exit. `payload` is abi.encode of the kind's typed arguments (see LatchPQVault).
struct Action {
    uint8 kind;
    bytes payload;
}
