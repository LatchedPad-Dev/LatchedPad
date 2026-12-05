// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LatchTokenV5 as LatchToken} from "./LatchTokenV5.sol";
import {LatchPadV5Base, IERC20Q, IV3PoolQ, IPoolManagerQ, IPositionManagerQ} from "./LatchPadV5Base.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title LatchPadV5Ext: the Snowball, payouts, burns and listings of the v5 launcher
/// @notice LatchPadV5 runs every function here by delegatecall, on its own storage and balances. Calling this
///         contract directly only ever touches its own empty storage, so it holds nothing and can do nothing.
contract LatchPadV5Ext is LatchPadV5Base {
    constructor(
        address impl, uint256 launchFee_, address whype_, address latch_, address treasury_, address v1Pad_, address snowballPad_,
        address factory_, address positions_, bytes32 initCodeHash_, LatchPool memory latchPool_, address drop_
    ) LatchPadV5Base(impl, launchFee_, whype_, latch_, treasury_, v1Pad_, snowballPad_, factory_, positions_, initCodeHash_, latchPool_, drop_) {}

    // ── launch helpers ──────────────────────────────────────────────────────
    /// @notice The launch's own first roll (no tip) and its first pool swap. Only the pad itself can call it, from
    ///         inside `launch`, which already holds the reentrancy lock.
    function openPool(address token) external {
        if (msg.sender != address(this)) revert NotPool();
        _roll(token, address(0));
        _chartSwap(token);
    }

    /// @dev A tiny first swap in the new pool (the pad trading with itself through it), so charting sites that build
    ///      prices from swaps show the coin from its first block. Skipped quietly if anything is off.
    function _chartSwap(address token) private {
        Curve storage c = _curves[token];
        address pool = poolFor(token, c.quote);
        if (pool.code.length == 0 || IV3PoolQ(pool).liquidity() == 0) return;
        bool coinFirst = token < c.quote;
        bool payQuote = c.spareQuote > 0;
        uint256 amt = payQuote ? c.spareQuote : c.spareTokens;
        if (amt == 0) return;
        if (amt > CHART_SWAP) amt = CHART_SWAP;
        bool zeroForOne = payQuote ? !coinFirst : coinFirst;
        _rollingPool = pool;
        try IV3PoolQ(pool).swap(address(this), zeroForOne, int256(amt), zeroForOne ? MIN_SQRT + 1 : MAX_SQRT - 1, abi.encode(token)) returns (int256 a0, int256 a1) {
            if (a0 < 0) { if (coinFirst) c.spareTokens += uint256(-a0); else c.spareQuote += uint256(-a0); }
            if (a1 < 0) { if (coinFirst) c.spareQuote += uint256(-a1); else c.spareTokens += uint256(-a1); }
            emit ChartSwap(token, pool);
        } catch {}
        _rollingPool = address(0);
    }

    /// @dev The PoolManager calls back here inside the launch's _seedLatch: swap the HYPE for LATCH, pay, take.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(latchManager) || !_seeding) revert NotPool();
        uint256 hype = abi.decode(data, (uint256));
        IPoolManagerQ.PoolKey memory key = IPoolManagerQ.PoolKey(address(0), latch, latchPoolFee, latchPoolSpacing, latchPoolHooks);
        int256 delta = latchManager.swap(key, IPoolManagerQ.SwapParams(true, -int256(hype), MIN_SQRT), "");
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        if (d0 >= 0 || d1 <= 0) revert BadAmount();
        uint256 spent = uint256(uint128(-d0));
        uint256 got = uint256(uint128(d1));
        if (spent > hype) revert BadAmount();
        _egressNative(address(latchManager), spent, abi.encodeWithSelector(IPoolManagerQ.settle.selector), gasleft(), true);
        latchManager.take(latch, address(this), got);
        return abi.encode(spent, got);
    }

    // ── views ───────────────────────────────────────────────────────────────
    function exemptList() external view returns (address[] memory) { return _exempt; }
    function ruleLibraryList() external view returns (address[] memory) { return ruleLibrary; }
    function tokenCount() external view returns (uint256) { return tokens.length; }

    function tokensPage(uint256 start, uint256 n) external view returns (address[] memory out) {
        uint256 len = tokens.length;
        if (start >= len) return out;
        if (n > len - start) n = len - start;
        out = new address[](n);
        for (uint256 i; i < n; ++i) out[i] = tokens[len - 1 - start - i]; // newest first
    }

    function curveSqrtPriceX96(address token) public view returns (uint160) {
        Curve storage c = _curves[token];
        uint256 depth = c.virtualQuote + c.quoteReserve;
        uint256 ratioX192 = token < c.quote ? Math.mulDiv(depth, 1 << 192, c.tokenReserve) : Math.mulDiv(c.tokenReserve, 1 << 192, depth);
        uint256 s = Math.sqrt(ratioX192);
        if (s < MIN_SQRT) s = MIN_SQRT;
        if (s > MAX_SQRT) s = MAX_SQRT;
        return uint160(s);
    }

    function rollQuote(address token) public view returns (uint256 amount, bool ready) {
        Curve storage c = _known(token);
        uint256 cap = ((c.virtualQuote + c.quoteReserve) * ROLL_MAX_BPS) / BPS;
        if (_isLots(token)) cap /= 2;
        amount = c.snowballPot < cap ? c.snowballPot : cap;
        ready = amount > 0 && block.timestamp > c.lastTradeTime && block.timestamp >= c.lastRollTime + ROLL_INTERVAL;
    }

    /// @notice The pot the next payout shares, and whether a payout may run now (once per finished half hour).
    function payoutQuote(address token) external view returns (uint256 pot, bool ready) {
        Curve storage c = _known(token);
        pot = c.rewardPot;
        ready = block.timestamp / LatchToken(token).WINDOW() - 1 > LatchToken(token).settledWindow();
    }

    /// @notice What the next buy-and-burn would spend from the burn pot, and whether it may run now.
    function burnQuote(address token) public view returns (uint256 amount, bool ready) {
        Curve storage c = _known(token);
        uint256 cap = ((c.virtualQuote + c.quoteReserve) * ROLL_MAX_BPS) / BPS;
        amount = c.burnPot < cap ? c.burnPot : cap;
        ready = amount > 0 && block.timestamp > c.lastTradeTime && block.timestamp >= c.lastBurnTime + ROLL_INTERVAL;
    }

    // ── holder rewards ──────────────────────────────────────────────────────
    /// @notice Anyone can call it once per finished half hour (the watcher does): pays the reward pot, in the pair
    ///         token, to everyone who held at least 1% of the circulating supply for that whole half hour, pro
    ///         rata to the least they held. The caller gets 0.5%.
    function payout(address token) external nonReentrant {
        Curve storage c = _known(token);
        (uint64 w, address[] memory holders, uint256[] memory weights, uint256 total) = LatchToken(token).settle();
        uint256 pot = c.rewardPot;
        if (total == 0 || pot == 0) { emit PaidOut(token, msg.sender, w, 0, 0, 0); return; }
        uint256 tip = (pot * TIP_BPS) / BPS;
        uint256 share = pot - tip;
        uint256 paid;
        for (uint256 i; i < holders.length; ++i) {
            uint256 amt = (share * weights[i]) / total;
            if (amt > 0 && _send(c.quote, holders[i], amt, true)) paid += amt;
        }
        c.rewardPot = pot - paid - tip;
        c.rewardsPaid += paid;
        _send(c.quote, msg.sender, tip, false);
        emit PaidOut(token, msg.sender, w, holders.length, paid, tip);
    }

    // ── burns ───────────────────────────────────────────────────────────────
    /// @notice Anyone can call it once an hour (the watcher does): buys the coin from its curve with the burn pot and
    ///         burns what it bought. The caller gets 0.5%.
    function buyBurn(address token) external nonReentrant {
        (uint256 amount, bool ready) = burnQuote(token);
        if (amount == 0) revert NothingToRoll();
        if (!ready) revert TooSoon();
        Curve storage c = _curves[token];
        c.burnPot -= amount;
        c.lastBurnTime = uint64(block.timestamp);
        uint256 tip = (amount * TIP_BPS) / BPS;
        uint256 rest = amount - tip;
        uint256 burned = _curveBuy(c, rest);
        c.burned += burned;
        if (burned > 0) LatchToken(token).padBurn(burned);
        emit BoughtBack(token, msg.sender, rest, burned, priceE18(token));
        _advance(token, c);
        _send(c.quote, msg.sender, tip, false);
    }

    // ── Snowball ────────────────────────────────────────────────────────────
    function roll(address token) external nonReentrant { _roll(token, msg.sender); }

    /// @notice Checks the coin's stage clock without trading: moves it up a stage if its market cap has held the next
    ///         stage's mark for STAGE_HOLD. Anyone can call it.
    function advanceStage(address token) external nonReentrant { _advance(token, _known(token)); }

    /// @dev `tipTo` gets the 0.5% tip; address(0) (the launch's own roll) pays none.
    function _roll(address token, address tipTo) private {
        (uint256 amount, bool ready) = rollQuote(token);
        if (amount == 0) revert NothingToRoll();
        if (!ready) revert TooSoon();
        Curve storage c = _curves[token];
        c.snowballPot -= amount;
        c.lastRollTime = uint64(block.timestamp);
        uint256 tip = tipTo == address(0) ? 0 : (amount * TIP_BPS) / BPS;
        uint256 rest = amount - tip;
        if (_isLots(token)) {
            uint256 burned = _curveBuy(c, rest);
            c.burned += burned;
            if (burned > 0) LatchToken(token).padBurn(burned);
            emit BoughtBack(token, msg.sender, rest, burned, priceE18(token));
        } else {
            uint256 half = rest / 2;
            uint256 bought = _curveBuy(c, half);
            c.spareTokens += bought;
            c.spareQuote += rest - half;
            c.rolled += rest;
            (uint256 addedT, uint256 addedQ, uint128 liq) = _addLiquidity(token, c, half);
            emit Rolled(token, msg.sender, amount, tip, bought, addedT, addedQ, liq);
        }
        _advance(token, c);
        if (tip > 0) _send(c.quote, tipTo, tip, false);
    }

    function _near(uint160 sp, uint160 target) private pure returns (bool) {
        uint256 gap = sp > target ? sp - target : target - sp;
        return gap * BPS <= uint256(target) * PRICE_TOLERANCE_BPS;
    }

    function _addLiquidity(address token, Curve storage c, uint256 budget) private returns (uint256 addedT, uint256 addedQ, uint128 liq) {
        address quote = c.quote;
        address pool = poolFor(token, quote);
        bool coinFirst = token < quote;
        uint160 target = curveSqrtPriceX96(token);
        if (c.positionId != 0) {
            (uint256 a0, uint256 a1) = positions.collect(IPositionManagerQ.CollectParams(c.positionId, address(this), type(uint128).max, type(uint128).max));
            (uint256 ft, uint256 fq) = coinFirst ? (a0, a1) : (a1, a0);
            c.spareTokens += ft;
            c.spareQuote += fq;
        }
        if (pool.code.length == 0) {
            if (v3Factory.createPool(token, quote, POOL_FEE) != pool) revert NotPool();
        }
        (uint160 sp,,,,,,) = IV3PoolQ(pool).slot0();
        if (sp == 0) {
            IV3PoolQ(pool).initialize(target);
            sp = target;
        } else if (!_near(sp, target)) {
            bool zeroForOne = target < sp;
            bool payCoin = zeroForOne == coinFirst;
            uint256 input = payCoin ? c.spareTokens : c.spareQuote;
            uint256 cap = payCoin ? _ceilDiv(budget * c.tokenReserve, c.virtualQuote + c.quoteReserve) : budget;
            if (input > cap) input = cap;
            uint160 limit = zeroForOne ? (target > sp / 2 ? target : sp / 2) : (uint256(target) < uint256(sp) * 2 ? target : uint160(uint256(sp) * 2 > MAX_SQRT ? MAX_SQRT : uint256(sp) * 2));
            if (limit <= MIN_SQRT) limit = MIN_SQRT;
            // an empty pool (e.g. created and priced by someone else before the coin launched) moves straight to the
            // curve price at no cost, so nobody can keep the Snowball out of its pool by re-pricing an empty pool
            if (IV3PoolQ(pool).liquidity() == 0) limit = target;
            if (input > 0) {
                _rollingPool = pool;
                (int256 a0, int256 a1) = IV3PoolQ(pool).swap(address(this), zeroForOne, int256(input), limit, abi.encode(token));
                _rollingPool = address(0);
                if (a0 < 0) { if (coinFirst) c.spareTokens += uint256(-a0); else c.spareQuote += uint256(-a0); }
                if (a1 < 0) { if (coinFirst) c.spareQuote += uint256(-a1); else c.spareTokens += uint256(-a1); }
                (sp,,,,,,) = IV3PoolQ(pool).slot0();
            }
            if (!_near(sp, target)) return (0, 0, 0);
        }
        uint256 st = c.spareTokens;
        uint256 sq = c.spareQuote;
        if (st == 0 || sq == 0) return (0, 0, 0);
        LatchToken(token).approve(address(positions), st);
        IERC20Q(quote).approve(address(positions), sq);
        (uint256 d0, uint256 d1) = coinFirst ? (st, sq) : (sq, st);
        uint256 u0;
        uint256 u1;
        if (gasleft() < 1_000_000) revert LowGas();
        if (c.positionId == 0) {
            try positions.mint(IPositionManagerQ.MintParams(
                coinFirst ? token : quote, coinFirst ? quote : token, POOL_FEE, TICK_LOWER, TICK_UPPER, d0, d1, 0, 0, address(this), block.timestamp)) returns (uint256 id, uint128 l, uint256 x0, uint256 x1) {
                (c.positionId, liq, u0, u1) = (id, l, x0, x1);
            } catch {}
        } else {
            try positions.increaseLiquidity(IPositionManagerQ.IncreaseLiquidityParams(c.positionId, d0, d1, 0, 0, block.timestamp)) returns (uint128 l, uint256 x0, uint256 x1) {
                (liq, u0, u1) = (l, x0, x1);
            } catch {}
        }
        (addedT, addedQ) = coinFirst ? (u0, u1) : (u1, u0);
        c.spareTokens = st - addedT;
        c.spareQuote = sq - addedQ;
        LatchToken(token).approve(address(positions), 0);
        IERC20Q(quote).approve(address(positions), 0);
    }

    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external {
        if (msg.sender != _rollingPool || _rollingPool == address(0)) revert NotPool();
        address token = abi.decode(data, (address));
        Curve storage c = _curves[token];
        bool coinFirst = token < c.quote;
        if (amount0 > 0) _payPool(c, token, coinFirst, uint256(amount0));
        if (amount1 > 0) _payPool(c, token, !coinFirst, uint256(amount1));
    }

    function _payPool(Curve storage c, address token, bool isCoin, uint256 amt) private {
        if (isCoin) c.spareTokens -= amt;
        else c.spareQuote -= amt;
        if (!_egressToken(isCoin ? token : c.quote, msg.sender, amt, true)) revert PayFailed();
    }

    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        if (msg.sender != address(positions)) revert NotPool();
        return this.onERC721Received.selector;
    }

    // ── treasury ────────────────────────────────────────────────────────────
    /// @notice Sends Latch's 0.1% (in `quote`) and any HYPE launch fees to the treasury. Anyone can trigger it.
    function sweepTreasury(address quote) external nonReentrant {
        uint256 amt = treasuryOwed[quote];
        treasuryOwed[quote] = 0;
        uint256 h = treasuryHype;
        treasuryHype = 0;
        if (amt == 0 && h == 0) revert NothingToPay();
        _send(quote, treasury, amt, false);
        if (h > 0 && !_egressNative(treasury, h, "", gasleft(), false)) revert PayFailed();
    }
}
