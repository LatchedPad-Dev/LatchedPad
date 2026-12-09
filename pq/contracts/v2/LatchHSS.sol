// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {LatchLMS} from "../LatchLMS.sol";

/// @title LatchHSS
/// @notice Hash-based signatures for vault v2, by algorithm id:
///         1 = one LMS_SHA256_M32_H10 / LMOTS_SHA256_N32_W4 tree (LatchLMS, 2508-byte signatures, 1,024 leaves);
///         2 = RFC 8554 HSS with L = 2 of that same tree: u32 Nspk (= 1) | top signature over the child public key |
///             child public key (u32 lmstype | u32 otstype | I | T[1]) | child signature over the message.
///             5076 bytes, 1,048,576 signatures per key.
///         A signature's index is q for alg 1 and q_top * 1024 + q_child for alg 2.
library LatchHSS {
    uint8 internal constant ALG_LMS = 1;
    uint8 internal constant ALG_HSS2 = 2;
    uint256 internal constant HSS2_LEN = 4 + 2508 + 56 + 2508;

    function validAlg(uint8 alg) internal pure returns (bool) {
        return alg == ALG_LMS || alg == ALG_HSS2;
    }

    /// @notice The index a signature claims, after checking its exact length. Reverts on a malformed signature.
    function indexOf(uint8 alg, bytes calldata sig) internal pure returns (uint32) {
        if (alg == ALG_LMS) return LatchLMS.leafOf(sig);
        if (alg != ALG_HSS2 || sig.length != HSS2_LEN) revert LatchLMS.BadSignatureLength();
        uint32 q0 = uint32(bytes4(sig[4:8]));
        uint32 q1 = uint32(bytes4(sig[2568:2572]));
        if (q0 >= LatchLMS.LEAVES || q1 >= LatchLMS.LEAVES) revert LatchLMS.BadSignatureLength();
        return q0 * LatchLMS.LEAVES + q1;
    }

    /// @notice True only for a valid signature on `message` under (alg, I, root). For HSS, `child` is the hash of
    ///         the child public key the top tree signed (zero for alg 1).
    function verify(uint8 alg, bytes16 I, bytes32 root, bytes32 message, bytes calldata sig) internal view returns (bool ok, bytes32 child) {
        if (alg == ALG_LMS) return (LatchLMS.verify(I, root, message, sig), bytes32(0));
        if (alg != ALG_HSS2 || sig.length != HSS2_LEN || uint32(bytes4(sig[0:4])) != 1) return (false, bytes32(0));
        bytes calldata top = sig[4:2512];
        bytes calldata pub = sig[2512:2568];
        if (uint32(bytes4(pub[0:4])) != LatchLMS.LMS_TYPE || uint32(bytes4(pub[4:8])) != LatchLMS.OTS_TYPE) return (false, bytes32(0));
        // the top tree signs the child's 56-byte public key: Q = H(I | u32 q | 0x8181 | C | pub)
        bytes32 Q = sha256(abi.encodePacked(I, bytes4(top[0:4]), uint16(0x8181), bytes32(top[8:40]), pub));
        if (!LatchLMS.verifyDigest(I, root, Q, top)) return (false, bytes32(0));
        if (!LatchLMS.verify(bytes16(pub[8:24]), bytes32(pub[24:56]), message, sig[2568:5076])) return (false, bytes32(0));
        return (true, keccak256(pub));
    }
}

/// @title LatchHSSVerifier
/// @notice LatchHSS.verify as a stateless contract, so vault v2 stays under the code-size limit. The factory deploys
///         it in its constructor; vaults call it with STATICCALL only.
contract LatchHSSVerifier {
    function verify(uint8 alg, bytes16 I, bytes32 root, bytes32 message, bytes calldata sig) external view returns (bool ok, bytes32 child) {
        return LatchHSS.verify(alg, I, root, message, sig);
    }
}
