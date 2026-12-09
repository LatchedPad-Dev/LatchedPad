// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A v2 vault's configuration at birth. It is part of the vault's CREATE2 salt, so it can never change.
///         The cold key, the hot key, the live freeze hashes and the bounty escrow change later only through
///         signed actions (VAULT-V2.md).
struct PolicyV2 {
    uint8 alg;               // 1 = LMS H10 (1,024 signatures), 2 = HSS of two H10 levels (about 1M)
    bytes16 lmsI;            // cold key identifier
    bytes32 lmsRoot;         // cold key root (the top tree's root for HSS)
    address owner;           // ECDSA owner; zero if and only if startLocked
    uint32 delay;            // seconds; 48 hours <= delay <= 30 days unless startLocked
    bool startLocked;        // LOCKED from birth: no ECDSA path at all
    bool lockOnCanary;       // GUARDED becomes LOCKED once the canary fires
    bool committed;          // every value-moving action waits 30 days, whatever signs it
    uint128 bounty;          // HYPE paid per confirmed freeze, out of the escrow
    bytes32[] freezeHashes;  // keccak256(abi.encode(secret, payee)), at most 64, each usable once
}

/// @notice The addresses and selectors a v2 vault may call. Fixed in the implementation.
struct DepsV2 {
    address canary;
    address locks;
    address lend;
    address hub;
    address alliances;
    address whype;
    address padV4;
    address padV5;
    address padV6;      // precomputed by the deploy script; may hold no code until v6 is deployed
    bytes4 launchSelV4;
    bytes4 launchSelV5;
    bytes4 launchSelV6;
    address v3Factory;
    bytes32 v3InitHash;
}
