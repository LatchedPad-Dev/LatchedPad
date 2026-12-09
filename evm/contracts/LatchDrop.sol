// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ICoinD {
    function pad() external view returns (address);
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title LatchDrop: holder drops for v4 Latch coins
/// @notice At launch a coin can set aside up to 10% of its supply for the holders of another token (LATCH by default).
///         The launcher fixes who gets what with a snapshot taken at the launch block (a Merkle root over
///         (wallet, amount) pairs, built from that token's public transfer history, so anyone can recompute it). The
///         coin's pad sends the coins here and opens the drop in the launch itself. Each listed wallet claims its
///         amount once, within 30 days; anyone can claim on a wallet's behalf (the coins only ever go to that wallet).
///         After 30 days anyone can send what's left to the burn address. LatchDrop is exempt in every v4 and v5
///         coin, so claims work under any rule set. In a v4 coin its time rules (opening time, lock-up, hours,
///         weekdays) still apply to the moment of the claim; in a v5 coin claims pass those too.
///         The launcher chooses the root. LatchScan publishes the lists it builds; a root it never published may
///         pay anyone.
///         No owner, no admin, nothing to change.
contract LatchDrop is ReentrancyGuard {
    uint256 public constant CLAIM_WINDOW = 30 days;
    address private constant DEAD = 0x000000000000000000000000000000000000dEaD;

    struct Drop { bytes32 root; uint256 amount; uint256 claimed; uint64 deadline; bool swept; }
    mapping(address token => Drop) public drops;
    mapping(address token => mapping(address wallet => bool)) public claimed;

    event Opened(address indexed token, bytes32 root, uint256 amount, uint64 deadline);
    event Claimed(address indexed token, address indexed wallet, uint256 amount);
    event Swept(address indexed token, uint256 amount);

    error NotPad();
    error AlreadyOpen();
    error NotFunded();
    error Closed();
    error StillOpen();
    error AlreadyClaimed();
    error BadProof();
    error Overdrawn();

    /// @notice Opens `token`'s drop. Only the coin's own pad can, once, after sending the coins here.
    function open(address token, bytes32 root, uint256 amount) public virtual {
        if (ICoinD(token).pad() != msg.sender) revert NotPad();
        Drop storage d = drops[token];
        if (d.root != bytes32(0)) revert AlreadyOpen();
        if (root == bytes32(0) || amount == 0 || ICoinD(token).balanceOf(address(this)) < amount) revert NotFunded();
        d.root = root;
        d.amount = amount;
        d.deadline = uint64(block.timestamp + CLAIM_WINDOW);
        emit Opened(token, root, amount, d.deadline);
    }

    /// @notice Whether `wallet` can claim `amount` of `token` with `proof` right now.
    function canClaim(address token, address wallet, uint256 amount, bytes32[] calldata proof) public view returns (bool) {
        Drop storage d = drops[token];
        return d.root != bytes32(0) && block.timestamp <= d.deadline && !claimed[token][wallet]
            && d.claimed + amount <= d.amount && MerkleProof.verifyCalldata(proof, d.root, _leaf(wallet, amount));
    }

    /// @notice Sends `wallet` its share of `token`'s drop. Anyone can call it for any listed wallet.
    function claim(address token, address wallet, uint256 amount, bytes32[] calldata proof) external nonReentrant {
        Drop storage d = drops[token];
        if (d.root == bytes32(0) || block.timestamp > d.deadline) revert Closed();
        if (claimed[token][wallet]) revert AlreadyClaimed();
        if (!MerkleProof.verifyCalldata(proof, d.root, _leaf(wallet, amount))) revert BadProof();
        if (d.claimed + amount > d.amount) revert Overdrawn();
        claimed[token][wallet] = true;
        d.claimed += amount;
        if (!ICoinD(token).transfer(wallet, amount)) revert NotFunded();
        emit Claimed(token, wallet, amount);
    }

    /// @notice After the 30 days, sends whatever wasn't claimed to the burn address. Anyone can call it.
    function sweep(address token) external nonReentrant {
        Drop storage d = drops[token];
        if (d.root == bytes32(0) || d.swept) revert Closed();
        if (block.timestamp <= d.deadline) revert StillOpen();
        d.swept = true;
        uint256 left = d.amount - d.claimed;
        if (left > 0 && !ICoinD(token).transfer(DEAD, left)) revert NotFunded();
        emit Swept(token, left);
    }

    /// @dev The standard double-hashed leaf (OpenZeppelin's StandardMerkleTree, types [address, uint256]).
    function _leaf(address wallet, uint256 amount) private pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(wallet, amount))));
    }
}
