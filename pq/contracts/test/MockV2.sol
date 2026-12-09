// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// A coin the mock pad can pull from any holder (as Latch coins let their pad do with padPull).
contract MockCoin is ERC20 {
    constructor() ERC20("Coin", "COIN") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function padPull(address from, address to, uint256 amt) external { _transfer(from, to, amt); }
}

contract MockWHYPE is ERC20 {
    constructor() ERC20("Wrapped HYPE", "WHYPE") {}
    function deposit() external payable { _mint(msg.sender, msg.value); }
    function withdraw(uint256 amt) external {
        _burn(msg.sender, amt);
        (bool ok,) = msg.sender.call{value: amt}("");
        require(ok, "send");
    }
}

/// A Latch curve stand-in with v5's buy and sell signatures: 1,000 coins per HYPE (or per quote token).
contract MockPadV5 {
    mapping(address => address) public quoteOf; // coin => quote token; zero = HYPE
    bytes32 public lastLaunch;
    uint256 public lastValue;
    address public lastSender;

    function setQuote(address coin, address quote) external { quoteOf[coin] = quote; }

    function buy(address token, uint256 tokensOut, uint256 maxIn, uint256 deadline) external payable {
        require(block.timestamp <= deadline, "expired");
        uint256 cost = tokensOut / 1000;
        require(cost <= maxIn, "slippage");
        address q = quoteOf[token];
        if (q == address(0)) {
            require(msg.value >= cost, "value");
            if (msg.value > cost) { (bool ok,) = msg.sender.call{value: msg.value - cost}(""); require(ok, "refund"); }
        } else {
            require(msg.value == 0, "value");
            require(IERC20(q).transferFrom(msg.sender, address(this), cost), "pull");
        }
        MockCoin(token).mint(msg.sender, tokensOut);
    }

    function sell(address token, uint256 tokensIn, uint256 minOut, address to, uint256 deadline) external {
        require(block.timestamp <= deadline, "expired");
        uint256 out = tokensIn / 1000;
        require(out >= minOut, "slippage");
        MockCoin(token).padPull(msg.sender, address(this), tokensIn);
        address q = quoteOf[token];
        if (q == address(0)) { (bool ok,) = to.call{value: out}(""); require(ok, "send"); }
        else require(IERC20(q).transfer(to, out), "send");
    }

    function launchMock(bytes32 x) external payable { lastLaunch = x; lastValue = msg.value; lastSender = msg.sender; }
    receive() external payable {}
}

interface IV3Callback { function uniswapV3SwapCallback(int256 d0, int256 d1, bytes calldata data) external; }

/// Uniswap v3's deployment pattern (CREATE2 with the pair and fee as salt, parameters read back from the factory).
contract MockV3Factory {
    struct Params { address token0; address token1; uint24 fee; }
    Params public parameters;
    function createPool(address a, address b, uint24 fee) external returns (address pool) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        parameters = Params(t0, t1, fee);
        pool = address(new MockV3Pool{salt: keccak256(abi.encode(t0, t1, fee))}());
        delete parameters;
    }
}

/// Swaps at a fixed price: one token0 for two token1. Pays out first, then calls back for the input.
contract MockV3Pool {
    address public immutable token0;
    address public immutable token1;
    constructor() { (token0, token1,) = MockV3Factory(msg.sender).parameters(); }
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata data) external returns (int256 a0, int256 a1) {
        require(amountSpecified > 0, "exact in only");
        uint256 inAmt = uint256(amountSpecified);
        (address tin, address tout, uint256 out) = zeroForOne ? (token0, token1, inAmt * 2) : (token1, token0, inAmt / 2);
        IERC20(tout).transfer(recipient, out);
        (a0, a1) = zeroForOne ? (int256(inAmt), -int256(out)) : (-int256(out), int256(inAmt));
        uint256 b = IERC20(tin).balanceOf(address(this));
        IV3Callback(msg.sender).uniswapV3SwapCallback(a0, a1, data);
        require(IERC20(tin).balanceOf(address(this)) >= b + inAmt, "not paid");
    }
}

/// Calls a vault's swap callback without being its pool.
contract RoguePool {
    function poke(address vault, address) external { IV3Callback(vault).uniswapV3SwapCallback(1, 0, ""); }
}
