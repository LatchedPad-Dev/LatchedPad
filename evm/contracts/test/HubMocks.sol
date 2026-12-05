// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// Test-only: a token that records its creator, like Latch and Montra coins do.
contract MockCreatorCoin is ERC20 {
    address public immutable creator;
    constructor(address creator_) ERC20("Creator Coin", "CC") { creator = creator_; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
}

interface IV3PoolM {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data) external returns (int256, int256);
}

/// Test-only: trades a Uniswap v3 pool directly, paying from the caller's approved balance.
contract MockV3Trader {
    function trade(address pool, bool zeroForOne, int256 amount) external {
        uint160 limit = zeroForOne ? 4_295_128_740 : 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;
        IV3PoolM(pool).swap(msg.sender, zeroForOne, amount, limit, abi.encode(msg.sender));
    }

    function uniswapV3SwapCallback(int256 a0, int256 a1, bytes calldata d) external {
        address payer = abi.decode(d, (address));
        if (a0 > 0) ERC20(IV3PoolM(msg.sender).token0()).transferFrom(payer, msg.sender, uint256(a0));
        if (a1 > 0) ERC20(IV3PoolM(msg.sender).token1()).transferFrom(payer, msg.sender, uint256(a1));
    }
}
