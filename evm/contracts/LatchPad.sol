// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LatchToken} from "./LatchToken.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

/// @title LatchPad: Latch, transfer-rule tokens on Elysium
/// @notice Launches LatchTokens and trades them on a bonding curve against HYPE.
///         Every coin buys itself back: each trade pays a fee, part to the coin's
///         creator and the rest into that coin's own buyback pool (seeded by the
///         launch fee). Anyone can trigger a buyback, which buys the coin off its
///         own curve and burns it.
/// @dev    Constant-product curve with virtual HYPE reserves:
///           k = (virtualHype + hypeReserve) * tokenReserve
///         Buys name the exact token amount and send at most msg.value (the rest is
///         refunded); every trade carries a deadline.
///         Buybacks are paced by time, so they can't be sandwiched for profit: never in
///         the same second as a trade on that coin (no buy, buyback and sell in one
///         transaction), at most once per BUYBACK_INTERVAL, and each spends at most
///         BUYBACK_MAX_BPS of the curve's depth. A full day of buybacks moves the price
///         by less than the round-trip fee, so buying ahead of them and selling after
///         loses money unless the position is held like any other.
///         Timing uses block.timestamp: on Elysium (Arbitrum Orbit) block.number is the
///         parent chain's block number and stays fixed across many Elysium blocks.
///         There is no owner and nothing can be changed after deploy.
contract LatchPad is ReentrancyGuard {
    struct Curve {
        address creator;
        uint256 virtualHype;
        uint256 hypeReserve;
        uint256 tokenReserve;
        uint64 created;
        uint64 trades;
        uint256 volume; // HYPE, before fees
        uint16 creatorShareBps; // chosen by the creator at launch, up to maxCreatorShareBps
        uint256 buybackPool; // HYPE waiting to buy this coin back
        uint64 lastTradeTime; // timestamp of the last buy or sell
        uint64 lastBuybackTime; // timestamp of the last buyback
        uint256 burned; // coins bought back and burned
    }

    uint256 public constant BPS = 10_000;
    uint256 public constant MIN_SUPPLY = 1e18; // one whole token
    uint256 public constant MAX_SUPPLY = 1e36; // keeps every curve product far from overflow
    /// @notice A single buyback spends at most this share of the curve's depth (virtual + real HYPE).
    uint256 public constant BUYBACK_MAX_BPS = 3; // 0.03%: about 0.06% of price per run, under 1.5% a day
    /// @notice Buybacks on a coin are at least this far apart.
    uint256 public constant BUYBACK_INTERVAL = 1 hours;

    uint16 public immutable feeBps; // e.g. 100 = 1% of each trade
    uint16 public immutable maxCreatorShareBps; // the most of a fee a creator may keep; the rest buys the coin back
    uint256 public immutable minVirtualHype;
    uint256 public immutable maxVirtualHype;
    uint256 public immutable launchFee; // HYPE per launch; seeds the new coin's own buyback pool
    address public immutable tokenImplementation;

    mapping(address token => Curve) public curves;
    mapping(address creator => uint256) public creatorFeesOwed;
    address[] public tokens;

    event Launched(address indexed token, address indexed creator, string name, string symbol, uint256 supply, uint256 virtualHype, uint16 creatorShareBps);
    event Trade(address indexed token, address indexed trader, bool isBuy, uint256 tokens, uint256 hype, uint256 fee, uint256 priceAfterE18);
    event BoughtBack(address indexed token, address indexed caller, uint256 hype, uint256 tokensBurned, uint256 priceAfterE18);
    event CreatorPaid(address indexed creator, address to, uint256 amount);

    error UnknownToken();
    error BadAmount();
    error Slippage();
    error PayFailed();
    error Expired();
    error ZeroAddress();
    error TooSoon();
    error NothingToBuyBack();

    constructor(address impl, uint16 feeBps_, uint16 maxCreatorShareBps_, uint256 minVirtual, uint256 maxVirtual, uint256 launchFee_) {
        require(impl != address(0) && feeBps_ <= 500 && maxCreatorShareBps_ <= BPS && minVirtual > 0 && maxVirtual >= minVirtual, "params");
        tokenImplementation = impl;
        feeBps = feeBps_;
        maxCreatorShareBps = maxCreatorShareBps_;
        minVirtualHype = minVirtual;
        maxVirtualHype = maxVirtual;
        launchFee = launchFee_;
    }

    // ── launch ──────────────────────────────────────────────────────────────
    function launch(
        string calldata name,
        string calldata symbol,
        string calldata uri,
        uint256 supply,
        LatchToken.Claims calldata claims,
        uint256 virtualHype,
        uint16 creatorShareBps
    ) external payable returns (address token) {
        if (supply < MIN_SUPPLY || supply > MAX_SUPPLY || virtualHype < minVirtualHype || virtualHype > maxVirtualHype) revert BadAmount();
        if (creatorShareBps > maxCreatorShareBps) revert BadAmount();
        if (msg.value != launchFee) revert BadAmount();
        token = Clones.clone(tokenImplementation);
        LatchToken(token).initialize(name, symbol, uri, supply, msg.sender, claims);
        Curve storage c = curves[token];
        c.creator = msg.sender;
        c.virtualHype = virtualHype;
        c.tokenReserve = supply;
        c.created = uint64(block.timestamp);
        c.creatorShareBps = creatorShareBps;
        c.buybackPool = msg.value; // the launch fee seeds this coin's first buyback
        tokens.push(token);
        emit Launched(token, msg.sender, name, symbol, supply, virtualHype, creatorShareBps);
    }

    // ── math ────────────────────────────────────────────────────────────────
    function _ceilDiv(uint256 a, uint256 b) private pure returns (uint256) { return a == 0 ? 0 : (a - 1) / b + 1; }

    /// @return cost HYPE into the curve, fee on top of it
    function quoteBuy(address token, uint256 tokensOut) public view returns (uint256 cost, uint256 fee) {
        Curve storage c = curves[token];
        if (c.creator == address(0)) revert UnknownToken();
        if (tokensOut == 0 || tokensOut >= c.tokenReserve) revert BadAmount();
        uint256 v = c.virtualHype + c.hypeReserve;
        cost = _ceilDiv(v * c.tokenReserve, c.tokenReserve - tokensOut) - v;
        fee = _ceilDiv(cost * feeBps, BPS);
    }

    /// @return gross HYPE out of the curve, fee taken from it (seller receives gross - fee)
    function quoteSell(address token, uint256 tokensIn) public view returns (uint256 gross, uint256 fee) {
        Curve storage c = curves[token];
        if (c.creator == address(0)) revert UnknownToken();
        if (tokensIn == 0) revert BadAmount();
        uint256 v = c.virtualHype + c.hypeReserve;
        gross = v - _ceilDiv(v * c.tokenReserve, c.tokenReserve + tokensIn);
        if (gross > c.hypeReserve) gross = c.hypeReserve;
        fee = _ceilDiv(gross * feeBps, BPS);
    }

    /// @notice How many tokens `hypeIn` (fee included) buys right now. The site rounds this down to lots.
    function tokensForHype(address token, uint256 hypeIn) external view returns (uint256) {
        Curve storage c = curves[token];
        if (c.creator == address(0)) revert UnknownToken();
        uint256 cost = (hypeIn * BPS) / (BPS + feeBps);
        uint256 v = c.virtualHype + c.hypeReserve;
        return c.tokenReserve - _ceilDiv(v * c.tokenReserve, v + cost);
    }

    /// @notice Spot price in HYPE per whole token, scaled by 1e18.
    function priceE18(address token) public view returns (uint256) {
        Curve storage c = curves[token];
        if (c.tokenReserve == 0) return 0;
        return ((c.virtualHype + c.hypeReserve) * 1e18) / c.tokenReserve;
    }

    /// @notice What the next buyback would spend, and whether it may run now.
    function buybackQuote(address token) public view returns (uint256 hype, bool ready) {
        Curve storage c = curves[token];
        if (c.creator == address(0)) revert UnknownToken();
        uint256 cap = ((c.virtualHype + c.hypeReserve) * BUYBACK_MAX_BPS) / BPS;
        hype = c.buybackPool < cap ? c.buybackPool : cap;
        ready = hype > 0 && block.timestamp > c.lastTradeTime && block.timestamp >= c.lastBuybackTime + BUYBACK_INTERVAL;
    }

    // ── trading ─────────────────────────────────────────────────────────────
    function buy(address token, uint256 tokensOut, uint256 deadline) external payable nonReentrant {
        if (block.timestamp > deadline) revert Expired();
        (uint256 cost, uint256 fee) = quoteBuy(token, tokensOut);
        if (msg.value < cost + fee) revert Slippage();
        Curve storage c = curves[token];
        c.hypeReserve += cost;
        c.tokenReserve -= tokensOut;
        c.trades += 1;
        c.volume += cost;
        c.lastTradeTime = uint64(block.timestamp);
        _splitFee(c, fee);
        // the token's rules run here: a refused buy reverts and nothing above sticks
        LatchToken(token).transfer(msg.sender, tokensOut);
        emit Trade(token, msg.sender, true, tokensOut, cost, fee, priceE18(token));
        uint256 refund = msg.value - cost - fee;
        if (refund > 0) _pay(msg.sender, refund);
    }

    function sell(address token, uint256 tokensIn, uint256 minHypeOut, uint256 deadline) external nonReentrant {
        _sell(token, tokensIn, minHypeOut, msg.sender, deadline);
    }

    /// @notice Sell and send the HYPE to `to`: for wallets that can't receive HYPE themselves
    ///         (some smart wallets and EIP-7702 delegations reject plain transfers).
    function sellTo(address token, uint256 tokensIn, uint256 minHypeOut, address to, uint256 deadline) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        _sell(token, tokensIn, minHypeOut, to, deadline);
    }

    function _sell(address token, uint256 tokensIn, uint256 minHypeOut, address to, uint256 deadline) private {
        if (block.timestamp > deadline) revert Expired();
        (uint256 gross, uint256 fee) = quoteSell(token, tokensIn);
        uint256 net = gross - fee;
        if (net < minHypeOut) revert Slippage();
        Curve storage c = curves[token];
        c.hypeReserve -= gross;
        c.tokenReserve += tokensIn;
        c.trades += 1;
        c.volume += gross;
        c.lastTradeTime = uint64(block.timestamp);
        _splitFee(c, fee);
        // rules run here too (lock-up, hours, lots, per-transfer limit)
        LatchToken(token).padPull(msg.sender, tokensIn);
        emit Trade(token, msg.sender, false, tokensIn, gross, fee, priceE18(token));
        _pay(to, net);
    }

    function _splitFee(Curve storage c, uint256 fee) private {
        uint256 toCreator = (fee * c.creatorShareBps) / BPS;
        creatorFeesOwed[c.creator] += toCreator;
        c.buybackPool += fee - toCreator;
    }

    function _pay(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert PayFailed();
    }

    // ── buyback ─────────────────────────────────────────────────────────────
    /// @notice Anyone can run it: spends up to BUYBACK_MAX_BPS of the curve's depth from this coin's
    ///         buyback pool to buy the coin off its own curve, and burns what it buys.
    ///         Never in the same second as a trade on this coin, and at most once per BUYBACK_INTERVAL.
    function buyback(address token) external nonReentrant returns (uint256 burned) {
        (uint256 hype, bool ready) = buybackQuote(token);
        if (hype == 0) revert NothingToBuyBack();
        if (!ready) revert TooSoon();
        Curve storage c = curves[token];
        uint256 v = c.virtualHype + c.hypeReserve;
        burned = c.tokenReserve - _ceilDiv(v * c.tokenReserve, v + hype);
        c.buybackPool -= hype;
        c.hypeReserve += hype; // the HYPE stays in the curve, backing the coins that remain
        c.tokenReserve -= burned;
        c.burned += burned;
        c.lastBuybackTime = uint64(block.timestamp);
        if (burned > 0) LatchToken(token).padBurn(burned);
        emit BoughtBack(token, msg.sender, hype, burned, priceE18(token));
    }

    // ── creator fees ────────────────────────────────────────────────────────
    /// @notice Pays the caller's creator fees to `to` (pass your own address, or another if your wallet can't receive HYPE).
    function claimCreatorFees(address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 amt = creatorFeesOwed[msg.sender];
        creatorFeesOwed[msg.sender] = 0;
        if (amt == 0) revert BadAmount();
        _pay(to, amt);
        emit CreatorPaid(msg.sender, to, amt);
    }

    // ── listing ─────────────────────────────────────────────────────────────
    function tokenCount() external view returns (uint256) { return tokens.length; }

    function tokensPage(uint256 start, uint256 n) external view returns (address[] memory out) {
        uint256 len = tokens.length;
        if (start >= len) return out;
        if (n > len - start) n = len - start;
        out = new address[](n);
        for (uint256 i; i < n; ++i) out[i] = tokens[len - 1 - start - i]; // newest first
    }
}
