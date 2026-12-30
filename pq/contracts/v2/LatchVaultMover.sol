// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PolicyV2} from "./LatchPQVaultV2Types.sol";

interface IVaultFactoryV2 {
    function vaultAddress(PolicyV2 calldata P) external view returns (address);
    function deploy(PolicyV2 calldata P) external returns (address);
    function isVault(address vault) external view returns (bool);
}

/// @title LatchVaultMover
/// @notice Moves an ordinary wallet into a Latch vault v2 in one transaction (PLAN-WALLET.md, phase 4): makes the
///         vault if it doesn't exist yet, then sends it the HYPE sent with the call and the listed tokens, which the
///         caller has approved to this contract beforehand.
/// @dev    No owner, no admin, no state, no fees. It never holds anything between calls: HYPE arrives with the call and
///         leaves in it; tokens go straight from the caller to the vault. Tokens only ever move out of msg.sender,
///         never out of an address passed in, so an approval to this contract can be used by its giver alone. The
///         vault is the factory's address for the policy, so the funds can only reach a v2 vault the factory made
///         (or makes here); which vault is the caller's choice, and the wallet shows it before anything is signed.
contract LatchVaultMover {
    using SafeERC20 for IERC20;

    IVaultFactoryV2 public immutable factory;

    event MovedIn(address indexed from, address indexed vault, bool made, uint256 hype, address[] tokens, uint256[] amounts);

    error LengthMismatch();
    error NotVault();
    error HypeRefused();
    error NoHypeHere();

    constructor(IVaultFactoryV2 f) {
        factory = f;
    }

    /// @param P       the vault's policy; its address is the factory's CREATE2 address for P
    /// @param tokens  tokens to move from msg.sender, each approved to this contract for at least its amount
    /// @param amounts how much of each, in the token's smallest unit (what arrives can be less for a token with a fee)
    /// @return vault  the vault the funds went to
    function moveIn(PolicyV2 calldata P, address[] calldata tokens, uint256[] calldata amounts) external payable returns (address vault) {
        if (tokens.length != amounts.length) revert LengthMismatch();
        vault = factory.vaultAddress(P);
        bool made;
        if (vault.code.length == 0) {
            // reverts on an invalid policy; returns the same CREATE2 address
            factory.deploy(P);
            made = true;
        }
        if (!factory.isVault(vault)) revert NotVault();
        for (uint256 i; i < tokens.length; ++i) {
            IERC20(tokens[i]).safeTransferFrom(msg.sender, vault, amounts[i]);
        }
        if (msg.value != 0) {
            (bool ok, ) = vault.call{value: msg.value}("");
            if (!ok) revert HypeRefused();
        }
        emit MovedIn(msg.sender, vault, made, msg.value, tokens, amounts);
    }

    /// @dev HYPE only arrives with moveIn.
    receive() external payable {
        revert NoHypeHere();
    }
}
