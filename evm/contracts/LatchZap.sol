// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IPoolManagerZ {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface IERC20Z {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

interface IPadZ {
    function curves(address token) external view returns (
        address creator, address quote, uint256 virtualQuote, uint256 quoteReserve, uint256 tokenReserve
    );
    function tokensForQuote(address token, uint256 quoteIn) external view returns (uint256);
    function quoteBuy(address token, uint256 tokensOut) external view returns (uint256 cost, uint256 fee);
    function buyFor(address token, uint256 tokensOut, uint256 maxIn, address to, uint256 deadline) external payable;
}

/// @title LatchZap: buy a LATCH-paired Latch coin with plain HYPE, in one transaction
/// @notice Swaps the HYPE for LATCH on LATCH's own Uniswap v4 pool (the Montra pool, native HYPE / LATCH), then buys
///         the coin on its Latch curve for the caller with the pad's buyFor. The coins go straight from the curve to
///         the caller (the signer when a wallet calls; a contract that calls receives them itself), so every rule of the coin (FOMO window, wallet cap, Latch-only, venue lock) applies exactly as
///         for a direct LATCH buy. Any LATCH left over from rounding, or because a set amount was asked for, goes back
///         to the caller. The zap keeps nothing and has no owner.
contract LatchZap {
    uint160 private constant MIN_SQRT = 4295128739;

    IPoolManagerZ public immutable manager;
    address public immutable latch;
    uint24 public immutable fee;
    int24 public immutable tickSpacing;
    address public immutable hooks;
    IPadZ public immutable pad;

    uint256 private _lock = 1;

    event Zapped(address indexed buyer, address indexed coin, uint256 hypeIn, uint256 latchBought, uint256 coinsOut, uint256 latchBack);

    error BadCoin();
    error BadSwap();
    error Slippage();
    error Expired();
    error Locked();
    error PayFailed();

    constructor(address manager_, address latch_, uint24 fee_, int24 tickSpacing_, address hooks_, address pad_) {
        require(manager_ != address(0) && latch_ != address(0) && pad_ != address(0), "params");
        manager = IPoolManagerZ(manager_);
        latch = latch_;
        fee = fee_;
        tickSpacing = tickSpacing_;
        hooks = hooks_;
        pad = IPadZ(pad_);
    }

    receive() external payable { if (msg.sender != address(manager)) revert PayFailed(); }

    /// @notice Buy `coin` with the HYPE sent.
    /// @param tokensOut exact coins wanted (leftover LATCH comes back), or 0 to spend all of it
    /// @param minTokens fewest coins accepted; the whole transaction reverts below this
    function buy(address coin, uint256 tokensOut, uint256 minTokens, uint256 deadline) external payable returns (uint256 out) {
        if (_lock != 1) revert Locked();
        _lock = 2;
        if (block.timestamp > deadline) revert Expired();
        if (msg.value == 0) revert BadSwap();
        (, address quote,,,) = pad.curves(coin);
        if (quote != latch) revert BadCoin();

        // 1. HYPE → LATCH on the Montra pool (all of it; the coin amount below is the slippage check)
        (uint256 spent, uint256 got) = abi.decode(manager.unlock(abi.encode(msg.value)), (uint256, uint256));
        if (got == 0) revert BadSwap();

        // 2. LATCH → coin on the Latch curve, delivered to the caller
        out = tokensOut;
        if (out == 0) {
            out = pad.tokensForQuote(coin, got);
            (uint256 c, uint256 f) = pad.quoteBuy(coin, out);
            if (c + f > got) out -= 1 + out / 1e12; // rounding: step down a hair
        }
        if (out < minTokens || out == 0) revert Slippage();
        IERC20Z(latch).approve(address(pad), got);
        pad.buyFor(coin, out, got, msg.sender, deadline);
        IERC20Z(latch).approve(address(pad), 0);

        // 3. refunds
        uint256 back = IERC20Z(latch).balanceOf(address(this));
        if (back > 0 && !IERC20Z(latch).transfer(msg.sender, back)) revert PayFailed();
        if (msg.value > spent) { (bool ok,) = msg.sender.call{value: msg.value - spent}(""); if (!ok) revert PayFailed(); }
        emit Zapped(msg.sender, coin, spent, got, out, back);
        _lock = 1;
    }

    /// @dev The PoolManager calls back here inside `unlock`: swap HYPE for LATCH, pay, take.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || _lock != 2) revert BadSwap();
        uint256 hype = abi.decode(data, (uint256));
        IPoolManagerZ.PoolKey memory key = IPoolManagerZ.PoolKey(address(0), latch, fee, tickSpacing, hooks);
        int256 delta = manager.swap(key, IPoolManagerZ.SwapParams(true, -int256(hype), MIN_SQRT + 1), "");
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        if (d0 > 0 || d1 < 0) revert BadSwap();
        uint256 spent = uint256(uint128(-d0));
        uint256 got = uint256(uint128(d1));
        if (spent > hype) revert BadSwap();
        if (spent > 0) manager.settle{value: spent}();
        if (got > 0) manager.take(latch, address(this), got);
        return abi.encode(spent, got);
    }
}
