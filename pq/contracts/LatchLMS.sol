// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title LatchLMS
/// @notice RFC 8554 verification of one parameter set: LMS_SHA256_M32_H10 (typecode 6) with
///         LMOTS_SHA256_N32_W4 (typecode 3), over the SHA-256 precompile at address 0x02.
///         Signature layout (2508 bytes):
///           u32 q | u32 otstype | C[32] | y[67][32] | u32 lmstype | path[10][32]
library LatchLMS {
    uint32 internal constant LMS_TYPE = 6;
    uint32 internal constant OTS_TYPE = 3;
    uint256 internal constant SIG_LEN = 2508;
    uint32 internal constant LEAVES = 1024;

    error BadSignatureLength();

    /// @notice Leaf index q written in the signature. Reverts unless the length is exact.
    function leafOf(bytes calldata sig) internal pure returns (uint32 q) {
        if (sig.length != SIG_LEN) revert BadSignatureLength();
        q = uint32(bytes4(sig[0:4]));
    }

    /// @notice True only for a valid signature on `message` under public key (I, root).
    ///         Checks the exact length, both typecodes and q < 1024 before hashing.
    function verify(bytes16 I, bytes32 root, bytes32 message, bytes calldata sig) internal view returns (bool) {
        if (sig.length != SIG_LEN) return false;
        uint32 q = uint32(bytes4(sig[0:4]));
        // Q = H(I | u32 q | 0x8181 | C | message)
        bytes32 Q = sha256(abi.encodePacked(I, q, uint16(0x8181), bytes32(sig[8:40]), message));
        return verifyDigest(I, root, Q, sig);
    }

    /// @notice The rest of RFC 8554 Algorithm 6a once the message digest Q is known. Exposed so a
    ///         known-answer test can feed the RFC's own (non-32-byte) message through the same code.
    function verifyDigest(bytes16 I, bytes32 root, bytes32 Q, bytes calldata sig) internal view returns (bool ok) {
        if (sig.length != SIG_LEN) return false;
        uint32 q = uint32(bytes4(sig[0:4]));
        if (q >= LEAVES) return false;
        if (uint32(bytes4(sig[4:8])) != OTS_TYPE) return false;
        if (uint32(bytes4(sig[2184:2188])) != LMS_TYPE) return false;

        assembly ("memory-safe") {
            let s := sig.offset
            let k := mload(0x40) // K buffer: I | q | 0x8080 | z[67]       (2166 bytes)
            let c := add(k, 2176) // chain buffer: I | q | i | j | tmp      (55 bytes)
            let n := add(k, 2240) // node buffer: I | r | D | left | right  (86 bytes)
            let good := 1

            mstore(n, I)

            // checksum over the 64 message digits, shifted left by ls = 4
            let sum := 0
            for { let i := 0 } lt(i, 32) { i := add(i, 1) } {
                let b := byte(i, Q)
                sum := add(sum, sub(30, add(shr(4, b), and(b, 15))))
            }
            let cks := and(shl(4, sum), 0xffff)

            // z[i] = chain(y[i]) from digit a_i up to 15
            mstore(c, I)
            mstore(add(c, 16), shl(224, q))
            mstore(k, I)
            mstore(add(k, 16), shl(224, q))
            mstore(add(k, 20), shl(240, 0x8080))
            for { let i := 0 } lt(i, 67) { i := add(i, 1) } {
                let a
                switch lt(i, 64)
                case 1 { a := and(shr(mul(4, sub(1, and(i, 1))), byte(shr(1, i), Q)), 15) }
                default { a := and(shr(sub(12, mul(4, sub(i, 64))), cks), 15) }
                mstore(add(c, 20), shl(240, i))
                calldatacopy(add(c, 23), add(s, add(40, mul(i, 32))), 32)
                for { let j := a } lt(j, 15) { j := add(j, 1) } {
                    mstore8(add(c, 22), j)
                    good := and(good, staticcall(gas(), 2, c, 55, add(c, 23), 32))
                }
                mstore(add(k, add(22, mul(i, 32))), mload(add(c, 23)))
            }
            good := and(good, staticcall(gas(), 2, k, 2166, 0, 32)) // Kc

            // leaf = H(I | u32(1024 + q) | 0x8282 | Kc)
            mstore(add(n, 16), shl(224, add(1024, q)))
            mstore(add(n, 20), shl(240, 0x8282))
            mstore(add(n, 22), mload(0))
            good := and(good, staticcall(gas(), 2, n, 54, 0, 32))

            // climb ten levels: H(I | u32(node/2) | 0x8383 | left | right)
            let node := add(1024, q)
            let p := add(s, 2188)
            for { let lvl := 0 } lt(lvl, 10) { lvl := add(lvl, 1) } {
                let tmp := mload(0)
                mstore(add(n, 16), shl(224, shr(1, node)))
                mstore(add(n, 20), shl(240, 0x8383))
                switch and(node, 1)
                case 1 {
                    calldatacopy(add(n, 22), add(p, mul(lvl, 32)), 32)
                    mstore(add(n, 54), tmp)
                }
                default {
                    mstore(add(n, 22), tmp)
                    calldatacopy(add(n, 54), add(p, mul(lvl, 32)), 32)
                }
                good := and(good, staticcall(gas(), 2, n, 86, 0, 32))
                node := shr(1, node)
            }
            ok := and(good, eq(mload(0), root))
        }
    }
}
