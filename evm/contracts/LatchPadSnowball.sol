// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LatchTokenSnowball as LatchToken} from "./LatchTokenSnowball.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

interface IWHYPE {
    function deposit() external payable;
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IV3Factory {
    function createPool(address a, address b, uint24 fee) external returns (address);
}

interface IV3Pool {
    function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool);
    function liquidity() external view returns (uint128);
    function initialize(uint160 sqrtPriceX96) external;
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data) external returns (int256, int256);
}

interface IPositionManager {
    struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }
    struct IncreaseLiquidityParams { uint256 tokenId; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }
    struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }
    function mint(MintParams calldata p) external payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    function increaseLiquidity(IncreaseLiquidityParams calldata p) external payable returns (uint128 liquidity, uint256 amount0, uint256 amount1);
    function collect(CollectParams calldata p) external payable returns (uint256 amount0, uint256 amount1);
}

/// @title LatchPadSnowball: Latch with Snowball liquidity
/// @notice Same launch and bonding curve as LatchPad. The difference is where the fees go: instead of
///         buying the coin back and burning it, each coin's fee pot "rolls" into the coin's own Uniswap v3
///         pool (coin/WHYPE, 1% tier). A roll buys the coin off the curve with half of the HYPE, wraps the
///         other half, and adds both as full-range liquidity. The pad holds the position forever: there is
///         no function that removes liquidity, so the pool only ever gets deeper. The trading fees the
///         position earns are collected on each roll and added back in, so the snowball compounds.
///         Anyone can roll, and the caller earns a 0.5% tip of what is rolled.
/// @dev    Rolls are paced like v1 buybacks: never in the same second as a curve trade, at most once per
///         ROLL_INTERVAL, at most ROLL_MAX_BPS of the curve's depth each. The pool is created and priced from
///         the curve on the first roll. If the pool's price has drifted from the curve's, the roll first trades
///         the pool back to the curve price with its spare funds (buying below the curve or selling above it),
///         and adds liquidity only once the two are within PRICE_TOLERANCE (inside it, at the pool's own price);
///         otherwise the funds wait as spares. Whole-lot coins burn at half the cap, v1's pace.
///         There is no owner and nothing can be changed after deploy.
contract LatchPadSnowball is ReentrancyGuard {
    struct Curve {
        address creator;
        uint256 virtualHype;
        uint256 hypeReserve;
        uint256 tokenReserve;
        uint64 created;
        uint64 trades;
        uint256 volume; // HYPE, before fees
        uint16 creatorShareBps;
        uint256 snowballPot; // HYPE waiting to roll into the pool
        uint64 lastTradeTime;
        uint64 lastRollTime;
        uint256 burned; // lot coins only: coins bought back and burned
        uint256 rolledHype; // HYPE put toward the pool so far (both halves, tips excluded; some may still wait as spares)
        uint256 spareTokens; // coins bought for the pool but not yet in it (price ratio leftovers)
        uint256 spareWhype; // WHYPE waiting for the pool, same reason
        uint256 positionId; // the pad's Uniswap position for this coin; 0 until the first roll
    }

    uint256 public constant BPS = 10_000;
    uint256 public constant MIN_SUPPLY = 1e18;
    uint256 public constant MAX_SUPPLY = 1e36;
    /// @notice A roll spends at most this share of the curve's depth; half of it buys, so the price moves like a v1 buyback.
    uint256 public constant ROLL_MAX_BPS = 6;
    uint256 public constant ROLL_INTERVAL = 1 hours;
    uint256 public constant TIP_BPS = 50; // 0.5% of a roll to whoever calls it
    uint256 public constant MIN_ROLL = 1e12;
    /// @notice Liquidity is added only while the pool's sqrt price is within 1% of the curve's (about 2% in price).
    uint256 public constant PRICE_TOLERANCE_BPS = 100;
    uint24 public constant POOL_FEE = 10_000;
    int24 public constant TICK_LOWER = -887_200;
    int24 public constant TICK_UPPER = 887_200;
    uint160 private constant MIN_SQRT = 4_295_128_740;
    uint160 private constant MAX_SQRT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;

    uint16 public immutable feeBps;
    uint16 public immutable maxCreatorShareBps;
    uint256 public immutable minVirtualHype;
    uint256 public immutable maxVirtualHype;
    uint256 public immutable launchFee;
    address public immutable tokenImplementation;
    address public immutable whype;
    IV3Factory public immutable v3Factory;
    IPositionManager public immutable positions;
    bytes32 public immutable poolInitCodeHash;

    mapping(address token => Curve) public curves;
    mapping(address creator => uint256) public creatorFeesOwed;
    address[] public tokens;
    address private _rollingPool; // the one pool allowed to call the swap callback, only during a roll

    event Launched(address indexed token, address indexed creator, string name, string symbol, uint256 supply, uint256 virtualHype, uint16 creatorShareBps);
    event Trade(address indexed token, address indexed trader, bool isBuy, uint256 tokens, uint256 hype, uint256 fee, uint256 priceAfterE18);
    event Rolled(address indexed token, address indexed caller, uint256 hype, uint256 tip, uint256 tokensBought, uint256 tokensAdded, uint256 whypeAdded, uint128 liquidity);
    event BoughtBack(address indexed token, address indexed caller, uint256 hype, uint256 tokensBurned, uint256 priceAfterE18);
    event CreatorPaid(address indexed creator, address to, uint256 amount);

    error UnknownToken();
    error BadAmount();
    error Slippage();
    error PayFailed();
    error Expired();
    error ZeroAddress();
    error TooSoon();
    error NothingToRoll();
        error NotPool();
    error LowGas();

    constructor(
        address impl, uint16 feeBps_, uint16 maxCreatorShareBps_, uint256 minVirtual, uint256 maxVirtual, uint256 launchFee_,
        address whype_, address factory_, address positions_, bytes32 initCodeHash_
    ) {
        require(impl != address(0) && feeBps_ <= 500 && maxCreatorShareBps_ <= BPS && minVirtual > 0 && maxVirtual >= minVirtual, "params");
        require(whype_ != address(0) && factory_ != address(0) && positions_ != address(0) && initCodeHash_ != bytes32(0), "uniswap");
        tokenImplementation = impl;
        feeBps = feeBps_;
        maxCreatorShareBps = maxCreatorShareBps_;
        minVirtualHype = minVirtual;
        maxVirtualHype = maxVirtual;
        launchFee = launchFee_;
        whype = whype_;
        v3Factory = IV3Factory(factory_);
        positions = IPositionManager(positions_);
        poolInitCodeHash = initCodeHash_;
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
        LatchToken(token).initialize(name, symbol, uri, supply, msg.sender, poolFor(token), claims);
        Curve storage c = curves[token];
        c.creator = msg.sender;
        c.virtualHype = virtualHype;
        c.tokenReserve = supply;
        c.created = uint64(block.timestamp);
        c.creatorShareBps = creatorShareBps;
        c.snowballPot = msg.value; // the launch fee seeds the first roll
        tokens.push(token);
        emit Launched(token, msg.sender, name, symbol, supply, virtualHype, creatorShareBps);
    }

    // ── Uniswap helpers ─────────────────────────────────────────────────────
    /// @notice The coin's Uniswap v3 pool (coin/WHYPE, 1%). Fixed from launch; it exists once the first roll creates it.
    function poolFor(address token) public view returns (address) {
        (address t0, address t1) = token < whype ? (token, whype) : (whype, token);
        return address(uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(v3Factory), keccak256(abi.encode(t0, t1, POOL_FEE)), poolInitCodeHash)))));
    }

    /// @notice The curve's current price as a Uniswap sqrtPriceX96 for the coin's pool.
    function curveSqrtPriceX96(address token) public view returns (uint160) {
        Curve storage c = curves[token];
        uint256 depth = c.virtualHype + c.hypeReserve;
        // price = token1 per token0. Coin first: HYPE per coin. WHYPE first: coins per HYPE.
        uint256 ratioX192 = token < whype ? Math.mulDiv(depth, 1 << 192, c.tokenReserve) : Math.mulDiv(c.tokenReserve, 1 << 192, depth);
        uint256 s = Math.sqrt(ratioX192);
        if (s < MIN_SQRT) s = MIN_SQRT;
        if (s > MAX_SQRT) s = MAX_SQRT;
        return uint160(s);
    }

    // ── math ────────────────────────────────────────────────────────────────
    function _ceilDiv(uint256 a, uint256 b) private pure returns (uint256) { return a == 0 ? 0 : (a - 1) / b + 1; }

    function quoteBuy(address token, uint256 tokensOut) public view returns (uint256 cost, uint256 fee) {
        Curve storage c = curves[token];
        if (c.creator == address(0)) revert UnknownToken();
        if (tokensOut == 0 || tokensOut >= c.tokenReserve) revert BadAmount();
        uint256 v = c.virtualHype + c.hypeReserve;
        cost = _ceilDiv(v * c.tokenReserve, c.tokenReserve - tokensOut) - v;
        fee = _ceilDiv(cost * feeBps, BPS);
    }

    function quoteSell(address token, uint256 tokensIn) public view returns (uint256 gross, uint256 fee) {
        Curve storage c = curves[token];
        if (c.creator == address(0)) revert UnknownToken();
        if (tokensIn == 0) revert BadAmount();
        uint256 v = c.virtualHype + c.hypeReserve;
        gross = v - _ceilDiv(v * c.tokenReserve, c.tokenReserve + tokensIn);
        if (gross > c.hypeReserve) gross = c.hypeReserve;
        fee = _ceilDiv(gross * feeBps, BPS);
    }

    function tokensForHype(address token, uint256 hypeIn) external view returns (uint256) {
        Curve storage c = curves[token];
        if (c.creator == address(0)) revert UnknownToken();
        uint256 cost = (hypeIn * BPS) / (BPS + feeBps);
        uint256 v = c.virtualHype + c.hypeReserve;
        return c.tokenReserve - _ceilDiv(v * c.tokenReserve, v + cost);
    }

    function priceE18(address token) public view returns (uint256) {
        Curve storage c = curves[token];
        if (c.tokenReserve == 0) return 0;
        return ((c.virtualHype + c.hypeReserve) * 1e18) / c.tokenReserve;
    }

    /// @notice What the next roll would spend (tip included), and whether it may run now.
    function rollQuote(address token) public view returns (uint256 hype, bool ready) {
        Curve storage c = curves[token];
        if (c.creator == address(0)) revert UnknownToken();
        uint256 cap = ((c.virtualHype + c.hypeReserve) * ROLL_MAX_BPS) / BPS;
        if (_isLots(token)) cap /= 2; // a burn moves the price with all of it, so it keeps v1's 0.03% pace
        hype = c.snowballPot < cap ? c.snowballPot : cap;
        ready = hype >= MIN_ROLL && block.timestamp > c.lastTradeTime && block.timestamp >= c.lastRollTime + ROLL_INTERVAL;
    }

    function _isLots(address token) private view returns (bool) {
        return LatchToken(token).claims().flags & 64 != 0; // LOTS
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
        LatchToken(token).transfer(msg.sender, tokensOut);
        emit Trade(token, msg.sender, true, tokensOut, cost, fee, priceE18(token));
        uint256 refund = msg.value - cost - fee;
        if (refund > 0) _pay(msg.sender, refund);
    }

    function sell(address token, uint256 tokensIn, uint256 minHypeOut, uint256 deadline) external nonReentrant {
        _sell(token, tokensIn, minHypeOut, msg.sender, deadline);
    }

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
        LatchToken(token).padPull(msg.sender, tokensIn);
        emit Trade(token, msg.sender, false, tokensIn, gross, fee, priceE18(token));
        _pay(to, net);
    }

    function _splitFee(Curve storage c, uint256 fee) private {
        uint256 toCreator = (fee * c.creatorShareBps) / BPS;
        creatorFeesOwed[c.creator] += toCreator;
        c.snowballPot += fee - toCreator;
    }

    function _pay(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert PayFailed();
    }

    // ── Snowball ────────────────────────────────────────────────────────────
    /// @notice Anyone can call it once ROLL_INTERVAL has passed: rolls this coin's fee pot into its Uniswap pool
    ///         (or, for whole-lot coins, buys back and burns). Pays the caller a 0.5% tip.
    function roll(address token) external nonReentrant {
        (uint256 hype, bool ready) = rollQuote(token);
        if (hype < MIN_ROLL) revert NothingToRoll();
        if (!ready) revert TooSoon();
        Curve storage c = curves[token];
        c.snowballPot -= hype;
        c.lastRollTime = uint64(block.timestamp);
        uint256 tip = (hype * TIP_BPS) / BPS;
        uint256 rest = hype - tip;

        if (_isLots(token)) {
            uint256 burned = _curveBuy(c, rest);
            c.burned += burned;
            if (burned > 0) LatchToken(token).padBurn(burned);
            emit BoughtBack(token, msg.sender, rest, burned, priceE18(token));
        } else {
            uint256 half = rest / 2;
            uint256 bought = _curveBuy(c, half);
            c.spareTokens += bought;
            IWHYPE(whype).deposit{value: rest - half}();
            c.spareWhype += rest - half;
            c.rolledHype += rest;
            (uint256 addedT, uint256 addedW, uint128 liq) = _addLiquidity(token, c, half);
            emit Rolled(token, msg.sender, hype, tip, bought, addedT, addedW, liq);
        }
        if (tip > 0) _pay(msg.sender, tip);
    }

    /// @dev Buys from the curve with `hype` (no fee: it is the coin's own fee money). The coins stay in the pad.
    function _curveBuy(Curve storage c, uint256 hype) private returns (uint256 out) {
        uint256 v = c.virtualHype + c.hypeReserve;
        out = c.tokenReserve - _ceilDiv(v * c.tokenReserve, v + hype);
        c.hypeReserve += hype;
        c.tokenReserve -= out;
    }

    /// @param budget the most this roll may trade into the pool, in either asset's terms (this roll's half): it bounds
    ///        what a curve price pushed a second earlier could cost, however many spares have built up.
    function _addLiquidity(address token, Curve storage c, uint256 budget) private returns (uint256 addedT, uint256 addedW, uint128 liq) {
        address pool = poolFor(token);
        bool coinFirst = token < whype;
        uint160 target = curveSqrtPriceX96(token);

        // fees the position earned since the last roll go back in
        if (c.positionId != 0) {
            (uint256 a0, uint256 a1) = positions.collect(IPositionManager.CollectParams(c.positionId, address(this), type(uint128).max, type(uint128).max));
            (uint256 ft, uint256 fw) = coinFirst ? (a0, a1) : (a1, a0);
            c.spareTokens += ft;
            c.spareWhype += fw;
        }

        // create and price the pool from the curve; if it has drifted, trade it back to the curve price
        // with the spare funds (always buying below or selling above the curve, so the pad can't be gamed)
        if (pool.code.length == 0) {
            if (v3Factory.createPool(token, whype, POOL_FEE) != pool) revert NotPool();
        }
        (uint160 sp,,,,,,) = IV3Pool(pool).slot0();
        if (sp == 0) {
            IV3Pool(pool).initialize(target);
            sp = target;
        } else if (!_near(sp, target)) {
            // only outside the band: inside it the pad adds at the pool's own price, so deep or concentrated
            // liquidity near the curve price can't make it spend one side down to nothing
            bool zeroForOne = target < sp; // price must fall: pay in token0
            bool payCoin = zeroForOne == coinFirst;
            uint256 input = payCoin ? c.spareTokens : c.spareWhype;
            uint256 cap = payCoin ? _ceilDiv(budget * c.tokenReserve, c.virtualHype + c.hypeReserve) : budget; // coins worth `budget` at the curve price
            if (input > cap) input = cap;
            // each roll moves the price by at most 2x in sqrt terms, so the ticks it can cross (and its gas) stay bounded
            uint160 limit = zeroForOne ? (target > sp / 2 ? target : sp / 2) : (uint256(target) < uint256(sp) * 2 ? target : uint160(uint256(sp) * 2 > MAX_SQRT ? MAX_SQRT : uint256(sp) * 2));
            if (limit <= MIN_SQRT) limit = MIN_SQRT;
            if (input > 0) {
                _rollingPool = pool;
                (int256 a0, int256 a1) = IV3Pool(pool).swap(address(this), zeroForOne, int256(input), limit, abi.encode(token));
                _rollingPool = address(0);
                // what the pool paid out joins the spares (what the pad paid was taken in the callback)
                if (a0 < 0) { if (coinFirst) c.spareTokens += uint256(-a0); else c.spareWhype += uint256(-a0); }
                if (a1 < 0) { if (coinFirst) c.spareWhype += uint256(-a1); else c.spareTokens += uint256(-a1); }
                (sp,,,,,,) = IV3Pool(pool).slot0();
            }
            if (!_near(sp, target)) return (0, 0, 0); // not pulled back yet: spares wait for the next roll
        }

        // add everything waiting, full range, owned by the pad for good
        uint256 st = c.spareTokens;
        uint256 sw = c.spareWhype;
        if (st == 0 || sw == 0) return (0, 0, 0); // one-sided: wait for the next roll's other half
        LatchToken(token).approve(address(positions), st);
        IWHYPE(whype).approve(address(positions), sw);
        (uint256 d0, uint256 d1) = coinFirst ? (st, sw) : (sw, st);
        uint256 u0;
        uint256 u1;
        // a dust-sized add (zero liquidity) reverts inside Uniswap: then nothing is added and the spares wait.
        // Enough gas must be left that the add can't be starved into that catch on purpose.
        if (gasleft() < 1_000_000) revert LowGas();
        if (c.positionId == 0) {
            try positions.mint(IPositionManager.MintParams(
                coinFirst ? token : whype, coinFirst ? whype : token, POOL_FEE, TICK_LOWER, TICK_UPPER, d0, d1, 0, 0, address(this), block.timestamp)) returns (uint256 id, uint128 l, uint256 x0, uint256 x1) {
                (c.positionId, liq, u0, u1) = (id, l, x0, x1);
            } catch {}
        } else {
            try positions.increaseLiquidity(IPositionManager.IncreaseLiquidityParams(c.positionId, d0, d1, 0, 0, block.timestamp)) returns (uint128 l, uint256 x0, uint256 x1) {
                (liq, u0, u1) = (l, x0, x1);
            } catch {}
        }
        (addedT, addedW) = coinFirst ? (u0, u1) : (u1, u0);
        c.spareTokens = st - addedT;
        c.spareWhype = sw - addedW;
        LatchToken(token).approve(address(positions), 0);
        IWHYPE(whype).approve(address(positions), 0);
    }

    function _near(uint160 sp, uint160 target) private pure returns (bool) {
        uint256 gap = sp > target ? sp - target : target - sp;
        return gap * BPS <= uint256(target) * PRICE_TOLERANCE_BPS;
    }

    /// @notice Pays for the roll's own trade that brings the pool back to the curve price. Only the pool being rolled, only during its roll.
    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external {
        if (msg.sender != _rollingPool || _rollingPool == address(0)) revert NotPool();
        address token = abi.decode(data, (address));
        Curve storage c = curves[token];
        bool coinFirst = token < whype;
        if (amount0 > 0) _payPool(c, token, coinFirst, uint256(amount0));
        if (amount1 > 0) _payPool(c, token, !coinFirst, uint256(amount1));
    }

    function _payPool(Curve storage c, address token, bool isCoin, uint256 amt) private {
        if (isCoin) {
            c.spareTokens -= amt;
            LatchToken(token).transfer(msg.sender, amt);
        } else {
            c.spareWhype -= amt;
            IWHYPE(whype).transfer(msg.sender, amt);
        }
    }

    /// @notice Uniswap positions are only ever minted to the pad by the pad itself.
    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        if (msg.sender != address(positions)) revert NotPool();
        return this.onERC721Received.selector;
    }

    // ── creator fees ────────────────────────────────────────────────────────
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
        for (uint256 i; i < n; ++i) out[i] = tokens[len - 1 - start - i];
    }
}
