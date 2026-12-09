// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {PolicyV2, DepsV2} from "./LatchPQVaultV2Types.sol";
import {LatchPQVaultV2} from "./LatchPQVaultV2.sol";
import {LatchHSS, LatchHSSVerifier} from "./LatchHSS.sol";

/// @title LatchPQVaultFactoryV2
/// @notice Deploys LatchPQVaultV2 clones (EIP-1167) by CREATE2 with the whole policy in the salt, and holds each
///         key's signature counter. No owner. The implementation is created by this constructor.
contract LatchPQVaultFactoryV2 {
    uint32 public constant MIN_DELAY = 48 hours;
    uint32 public constant MAX_DELAY = 30 days;
    uint256 public constant MAX_FREEZE = 64;

    address public immutable implementation;
    address public immutable canary;

    mapping(address => bool) public isVault;
    mapping(address => bytes32) public keyOf;                     // the vault's cold key id; follows ROTATE
    mapping(bytes32 => uint32) public nextLeaf;                    // lowest index a signature of this key may still use
    mapping(bytes32 => mapping(uint32 => bytes32)) public childOf; // HSS: the child key first used under a top leaf

    event Deployed(address indexed vault, bytes32 indexed key, address indexed owner, PolicyV2 p);
    event LeafUsed(bytes32 indexed key, address indexed vault, uint32 index);
    event KeyRotated(address indexed vault, bytes32 indexed key);

    error BadPolicy();
    error NotVault();
    error LeafSpent();
    error ChildMismatch();

    constructor(DepsV2 memory d) {
        canary = d.canary;
        implementation = address(new LatchPQVaultV2(address(this), new LatchHSSVerifier(), d));
    }

    /// @notice Key id: keccak256(alg | I | root).
    function keyId(uint8 alg, bytes16 I, bytes32 root) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(alg, I, root));
    }

    function salt(PolicyV2 calldata P) public view returns (bytes32) {
        return keccak256(abi.encode("LATCH-PQVAULT-v2", block.chainid, P));
    }

    function vaultAddress(PolicyV2 calldata P) external view returns (address) {
        return Clones.predictDeterministicAddress(implementation, salt(P), address(this));
    }

    function valid(PolicyV2 calldata P) public pure returns (bool) {
        if (!LatchHSS.validAlg(P.alg) || P.freezeHashes.length > MAX_FREEZE || P.delay > MAX_DELAY) return false;
        if (P.startLocked) return P.owner == address(0);
        return P.owner != address(0) && P.delay >= MIN_DELAY && P.delay <= MAX_DELAY;
    }

    /// @notice Anyone may deploy any valid policy's vault. Reverts if that vault already exists.
    function deploy(PolicyV2 calldata P) external returns (address vault) {
        if (!valid(P)) revert BadPolicy();
        vault = Clones.cloneDeterministic(implementation, salt(P));
        bytes32 key = keyId(P.alg, P.lmsI, P.lmsRoot);
        isVault[vault] = true;
        keyOf[vault] = key;
        LatchPQVaultV2(payable(vault)).init(P);
        emit Deployed(vault, key, P.owner, P);
    }

    /// @notice Called by a vault after a valid signature with index `index` under key `key` (its cold or hot key).
    ///         Indexes only move forward per key, across every vault that uses it. For HSS, every signature under
    ///         one top leaf must carry the same child key.
    function consumeLeaf(bytes32 key, uint32 index, bytes32 child) external {
        if (!isVault[msg.sender]) revert NotVault();
        if (index < nextLeaf[key]) revert LeafSpent();
        if (child != bytes32(0)) {
            uint32 top = index >> 10;
            bytes32 c = childOf[key][top];
            if (c == bytes32(0)) childOf[key][top] = child;
            else if (c != child) revert ChildMismatch();
        }
        nextLeaf[key] = index + 1;
        emit LeafUsed(key, msg.sender, index);
    }

    /// @notice Called by a vault when a ROTATE takes effect.
    function rotated(bytes32 key) external {
        if (!isVault[msg.sender]) revert NotVault();
        keyOf[msg.sender] = key;
        emit KeyRotated(msg.sender, key);
    }
}
