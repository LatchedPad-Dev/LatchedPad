// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Policy} from "./LatchPQVaultTypes.sol";
import {LatchPQVault} from "./LatchPQVault.sol";

/// @title LatchPQVaultFactory
/// @notice Deploys LatchPQVault clones (EIP-1167) by CREATE2 with the whole policy in the salt, and holds each LMS
///         key's leaf counter. No owner. The implementation is created by this constructor, so its address and code
///         follow from this contract's own init code and depend on no key.
contract LatchPQVaultFactory {
    uint32 public constant MIN_DELAY = 48 hours;
    uint32 public constant MAX_DELAY = 30 days;

    address public immutable implementation;
    address public immutable canary;

    mapping(address => bool) public isVault;
    mapping(address => bytes32) public keyOf;    // keccak256(lmsI, lmsRoot), set at deploy
    mapping(bytes32 => uint32) public nextLeaf;  // lowest leaf a vault of this key may still use

    event Deployed(address indexed vault, bytes32 indexed key, address indexed owner, Policy p);
    event LeafUsed(bytes32 indexed key, address indexed vault, uint32 q);

    error BadPolicy();
    error NotVault();
    error LeafSpent();

    constructor(address canary_, address padV4, address locks, address lend, address hub, address alliances, address whype) {
        canary = canary_;
        implementation = address(new LatchPQVault(address(this), canary_, padV4, locks, lend, hub, alliances, whype));
    }

    function salt(Policy calldata P) public view returns (bytes32) {
        return keccak256(abi.encode("LATCH-PQVAULT-v1", block.chainid, P));
    }

    function vaultAddress(Policy calldata P) external view returns (address) {
        return Clones.predictDeterministicAddress(implementation, salt(P), address(this));
    }

    function valid(Policy calldata P) public pure returns (bool) {
        if (P.startLocked) return P.owner == address(0);
        return P.owner != address(0) && P.delay >= MIN_DELAY && P.delay <= MAX_DELAY;
    }

    /// @notice Anyone may deploy any valid policy's vault. Reverts if that vault already exists.
    function deploy(Policy calldata P) external returns (address vault) {
        if (!valid(P)) revert BadPolicy();
        vault = Clones.cloneDeterministic(implementation, salt(P));
        bytes32 key = keccak256(abi.encodePacked(P.lmsI, P.lmsRoot));
        isVault[vault] = true;
        keyOf[vault] = key;
        LatchPQVault(payable(vault)).init(P);
        emit Deployed(vault, key, P.owner, P);
    }

    /// @notice Called by a vault after a valid LMS signature on leaf q. Leaves only move forward, per key, so no two
    ///         accepted signatures under one key share a leaf, even across two vaults with the same key.
    function consumeLeaf(uint32 q) external {
        if (!isVault[msg.sender]) revert NotVault();
        bytes32 key = keyOf[msg.sender];
        if (q < nextLeaf[key]) revert LeafSpent();
        nextLeaf[key] = q + 1;
        emit LeafUsed(key, msg.sender, q);
    }
}
