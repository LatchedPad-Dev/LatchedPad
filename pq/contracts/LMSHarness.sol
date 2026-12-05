// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {LatchLMS} from "./LatchLMS.sol";

/// Test harness only: exposes the library and measures its gas.
contract LMSHarness {
    function verify(bytes16 I, bytes32 root, bytes32 message, bytes calldata sig) external view returns (bool) {
        return LatchLMS.verify(I, root, message, sig);
    }
    /// RFC known-answer path: any-length message, same core as `verify`.
    function verifyBytes(bytes16 I, bytes32 root, bytes calldata message, bytes calldata sig) external view returns (bool) {
        if (sig.length != LatchLMS.SIG_LEN) return false;
        bytes32 Q = sha256(abi.encodePacked(I, bytes4(sig[0:4]), uint16(0x8181), bytes32(sig[8:40]), message));
        return LatchLMS.verifyDigest(I, root, Q, sig);
    }
    function verifyGas(bytes16 I, bytes32 root, bytes32 message, bytes calldata sig) external view returns (bool ok, uint256 used) {
        uint256 g = gasleft();
        ok = LatchLMS.verify(I, root, message, sig);
        used = g - gasleft();
    }
    function leafOf(bytes calldata sig) external pure returns (uint32) {
        return LatchLMS.leafOf(sig);
    }
}
