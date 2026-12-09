// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Z6 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
}

interface IPadZ6 {
    function latchV6() external view returns (address);
    function curves(address token) external view returns (address creator, address quote);
    function quoteBuy(address token, uint256 tokensOut) external view returns (uint256 cost, uint256 fee);
    function buyFor(address token, uint256 tokensOut, uint256 maxIn, address to, uint256 deadline) external payable;
    function buyForRef(address token, uint256 tokensOut, uint256 maxIn, address to, uint256 deadline, address ref) external payable;
    function sell(address token, uint256 tokensIn, uint256 minOut, address to, uint256 deadline) external;
    function sellFor(address token, address seller, uint256 tokensIn, uint256 minOut, address to, uint256 deadline, address ref) external;
    function tokensForQuote(address token, uint256 quoteIn) external view returns (uint256);
    function roll(address token) external;
    function buyBurn(address token) external;
    function payout(address token) external;
}

/// @title LatchZapV6: trade coins paired with the new LATCH using plain HYPE
/// @notice The new LATCH is vaults-only, so a wallet can't hold it. This zap lets a wallet trade a LATCH-paired coin on
///         its Latch curve anyway, in one transaction:
///         - buy: the HYPE sent buys exactly the LATCH the coin's price needs on LATCH's own curve, then that LATCH buys
///           the coin for the caller (the pad's buyFor). Unused HYPE comes back.
///         - sell: the pad sells the caller's coins as the caller's own sale (sellFor: their loyalty fee, their coins,
///           no approval needed), pays the LATCH to the zap, and the zap sells it on LATCH's curve for HYPE to the caller.
///         - burnLatch: the HYPE sent buys the new LATCH on its curve and sends it to the burn address. Latch's buyback
///           HYPE comes here once LATCH has moved (decision G-2; new LATCH can't be locked, so there are no lockers).
///         - keep: runs a LATCH-paired coin's roll, buy-and-burn or holder payout and sells the LATCH tip for HYPE to the
///           caller, so keepers with plain wallets can run them.
///         LATCH only passes through: the zap holds none between transactions (anything sent to it stays put and is
///         never spent). Coins go straight from the curve to the caller, so every rule of the coin applies as for a
///         direct buy. No owner, nothing to set.
contract LatchZapV6 {
    IPadZ6 public immutable pad;
    address private constant DEAD = 0x000000000000000000000000000000000000dEaD;

    uint256 private _lock = 1;

    event ZapBuy(address indexed buyer, address indexed coin, uint256 hypeIn, uint256 latchUsed, uint256 coinsOut);
    event ZapSell(address indexed seller, address indexed coin, uint256 coinsIn, uint256 latchGot);
    event LatchBurned(address indexed payer, uint256 hypeIn, uint256 latchBurned);
    event ZapKeep(address indexed keeper, address indexed coin, uint8 job, uint256 latchTip);

    error BadCoin();
    error Slippage();
    error Locked();
    error PayFailed();

    constructor(address pad_) {
        require(pad_ != address(0), "pad");
        pad = IPadZ6(pad_);
    }

    receive() external payable { if (msg.sender != address(pad)) revert PayFailed(); }

    modifier locked() {
        if (_lock != 1) revert Locked();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// @dev The new LATCH, and a check that `coin` is paired with it.
    function _latchFor(address coin) private view returns (address latch) {
        latch = pad.latchV6();
        (, address quote) = pad.curves(coin);
        if (latch == address(0) || quote != latch) revert BadCoin();
    }

    function _latchBal(address latch) private view returns (uint256) { return IERC20Z6(latch).balanceOf(address(this)); }

    /// @notice Buy exactly `tokensOut` of `coin` with the HYPE sent (the most it may cost); the rest comes back.
    function buy(address coin, uint256 tokensOut, uint256 deadline, address ref) external payable locked {
        address latch = _latchFor(coin);
        (uint256 cost, uint256 fee) = pad.quoteBuy(coin, tokensOut);
        uint256 need = cost + fee;
        uint256 b0 = _latchBal(latch);
        pad.buyFor{value: msg.value}(latch, need, msg.value, address(this), deadline); // unused HYPE comes back here
        IERC20Z6(latch).approve(address(pad), need);
        pad.buyForRef(coin, tokensOut, need, msg.sender, deadline, ref);
        if (_latchBal(latch) != b0) revert PayFailed(); // every bit of LATCH bought went into the coin
        uint256 back = address(this).balance;
        if (back > 0) {
            (bool ok,) = msg.sender.call{value: back}("");
            if (!ok) revert PayFailed();
        }
        emit ZapBuy(msg.sender, coin, msg.value > back ? msg.value - back : 0, need, tokensOut);
    }

    /// @notice Sell `tokensIn` of the caller's `coin` for at least `minHype` HYPE, paid to the caller.
    function sell(address coin, uint256 tokensIn, uint256 minHype, uint256 deadline, address ref) external locked {
        address latch = _latchFor(coin);
        uint256 b0 = _latchBal(latch);
        pad.sellFor(coin, msg.sender, tokensIn, 0, address(this), deadline, ref);
        uint256 got = _latchBal(latch) - b0;
        pad.sell(latch, got, minHype, msg.sender, deadline);
        emit ZapSell(msg.sender, coin, tokensIn, got);
    }

    /// @notice Buys the new LATCH with all the HYPE sent and sends it to the burn address. Reverts below `minLatch`, so a
    ///         buy pushed up the curve just before this one makes it fail instead of overpaying.
    function burnLatch(uint256 minLatch, uint256 deadline) external payable locked {
        address latch = pad.latchV6();
        if (latch == address(0) || msg.value == 0) revert BadCoin();
        uint256 held = address(this).balance - msg.value; // HYPE forced in earlier stays put (review 24a N-7)
        uint256 out = pad.tokensForQuote(latch, msg.value);
        if (out == 0 || out < minLatch) revert Slippage();
        uint256 b0 = _latchBal(latch);
        pad.buyFor{value: msg.value}(latch, out, msg.value, address(this), deadline);
        if (_latchBal(latch) - b0 != out || !IERC20Z6(latch).transfer(DEAD, out)) revert PayFailed();
        uint256 back = address(this).balance - held; // only what this burn didn't spend: rounding left by tokensForQuote
        if (back > 0) {
            (bool ok,) = msg.sender.call{value: back}("");
            if (!ok) revert PayFailed();
        }
        emit LatchBurned(msg.sender, msg.value - back, out);
    }

    /// @notice Runs a LATCH-paired coin's roll (job 0), buy-and-burn (1) or holder payout (2) and pays the LATCH tip to
    ///         the caller as HYPE.
    function keep(address coin, uint8 job) external locked {
        address latch = _latchFor(coin);
        uint256 b0 = _latchBal(latch);
        if (job == 0) pad.roll(coin);
        else if (job == 1) pad.buyBurn(coin);
        else if (job == 2) pad.payout(coin);
        else revert BadCoin();
        uint256 tip = _latchBal(latch) - b0;
        if (tip > 0) pad.sell(latch, tip, 0, msg.sender, block.timestamp);
        emit ZapKeep(msg.sender, coin, job, tip);
    }
}
