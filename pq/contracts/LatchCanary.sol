// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title LatchCanary
/// @notice A one-way flag that anyone can raise by signing, with the key of `target`, a digest this contract
///         computes. `target` is the address of a secp256k1 point nobody knows the discrete log of:
///           Q = hash_to_curve("LATCH-CANARY-v1"), RFC 9380 suite secp256k1_XMD:SHA-256_SSWU_RO_,
///           DST "LATCH-CANARY-V01-CS01-with-secp256k1_XMD:SHA-256_SSWU_RO_"  (pq/js/canary-target.mjs).
///         A valid signature therefore shows someone solved a secp256k1 discrete log or found a Keccak preimage.
///         Its only effect is that vaults with `lockOnCanary` move to LOCKED. A quiet attacker never fires it.
contract LatchCanary {
    address public immutable target;
    bool public fired;

    event Fired(address by);

    error AlreadyFired();
    error BadSignature();

    constructor(address target_) {
        target = target_;
    }

    function fire(uint8 v, bytes32 r, bytes32 s) external {
        if (fired) revert AlreadyFired();
        // the digest binds this chain, this contract and the caller, so a seen signature cannot be copied
        bytes32 h = keccak256(abi.encode("LATCH-CANARY-v1", block.chainid, address(this), msg.sender));
        address got = ecrecover(h, v, r, s);
        if (got == address(0) || got != target) revert BadSignature();
        fired = true;
        emit Fired(msg.sender);
    }
}
