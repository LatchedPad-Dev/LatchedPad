// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// Test-only stand-in for the platform coin.
contract MockCoin is ERC20 {
    constructor() ERC20("Mock Coin", "COIN") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
}

/// Test-only swapper: "buys" the coin at a fixed 1000:1 and mints it to the dead address.
contract MockSwapper {
    MockCoin public immutable coin;
    constructor(MockCoin c) { coin = c; }
    function buyAndBurn(uint256 minOut) external payable returns (uint256 out) {
        out = msg.value * 1000;
        require(out >= minOut, "min");
        coin.mint(0x000000000000000000000000000000000000dEaD, out);
    }
}
