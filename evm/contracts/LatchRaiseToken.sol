// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title LatchRaiseToken: the token a Latch Raise creates when it closes
/// @notice A plain ERC-20 with a fixed supply, minted once to the raise contract when the raise closes. It has no
///         owner, no admin, no transfer fee and no way to mint more. Anyone can burn their own tokens; the raise's
///         floor burns every token it redeems, so the supply only ever goes down.
contract LatchRaiseToken is ERC20 {
    /// @notice The LatchRaise contract that created this token, and the raise's id there.
    address public immutable raise;
    uint256 public immutable raiseId;

    constructor(string memory name_, string memory symbol_, uint256 supply, uint256 id) ERC20(name_, symbol_) {
        raise = msg.sender;
        raiseId = id;
        _mint(msg.sender, supply);
    }

    /// @notice Burns `amount` of the caller's tokens.
    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}
