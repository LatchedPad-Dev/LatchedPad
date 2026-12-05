// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LatchTokenV3 as LatchToken} from "./LatchTokenV3.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

interface IERC20P {
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IWHYPEP is IERC20P {
    function deposit() external payable;
    function withdraw(uint256) external;
}

interface IV3FactoryP { function createPool(address a, address b, uint24 fee) external returns (address); }

interface IV3PoolP {
    function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool);
    function initialize(uint160 sqrtPriceX96) external;
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data) external returns (int256, int256);
    function liquidity() external view returns (uint128);
}

/// @dev LATCH's own Uniswap v4 pool (Montra, native HYPE / LATCH): a LATCH-paired launch swaps its HYPE launch fee
///      for LATCH here to fill the coin's Snowball.
interface IPoolManagerP {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface IPositionManagerP {
    struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }
    struct IncreaseLiquidityParams { uint256 tokenId; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }
    struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }
    function mint(MintParams calldata p) external payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    function increaseLiquidity(IncreaseLiquidityParams calldata p) external payable returns (uint128 liquidity, uint256 amount0, uint256 amount1);
    function collect(CollectParams calldata p) external payable returns (uint256 amount0, uint256 amount1);
}

/// @title LatchPadV3: the v3 launcher
/// @notice Everything LatchPadPair does, plus: each coin picks up to six rule modules from Latch's fixed library
///         (FOMO-only buys, sell cooldown, daily sell cap, anti-bundle, holder-gated, blocklist, allowlist, wallets
///         only, venue lock, no dust, red light / green light), and an optional sniper fee that starts higher and
///         falls to the coin's fee over its first minutes. Latch's Hub contracts are exempt in every coin, so v3 coins
///         can be connected, locked, redeemed and allied from day one.
/// @dev    Below: the LatchPadPair notes, which all still hold.
/// @title LatchPadPair: Latch coins paired with HYPE, LATCH or another Latch coin
/// @notice Each coin trades on its own bonding curve against its pair token, chosen at launch: HYPE, the LATCH
///         coin, or a coin launched on Latch. The creator also picks the fee (0.1% to 3%) and how it splits.
///         Latch keeps 0.1% of volume for the payout watcher and running costs. The rest of the fee splits into:
///         - the creator's share, claimable any time;
///         - holder rewards, paid every 30 minutes in the pair token to everyone who held at least 1% of the
///           circulating supply for the whole half hour, pro rata (the token keeps that list);
///         - burns: each hour the burn pot buys the coin back from its curve and burns it;
///         - the Snowball, rolled hourly into the coin's own Uniswap v3 pool (coin/pair token, 1%) as liquidity
///           the pad holds forever, exactly as on LatchPadSnowball.
///         HYPE pairs are held as WHYPE inside the pad; people pay and get paid in plain HYPE.
/// @dev    Same curve, pacing and Snowball protections as LatchPadSnowball. Pair tokens must move exactly the
///         amount asked (no transfer tax). A Latch coin can be a pair only if none of its rules could trap the
///         pad's funds: no max per transfer, no wallet cap, no lock-up, no whole lots. Its time rules (opening time,
///         hours, days) do carry over: while the pair coin is closed, this coin's trades, rolls and payouts wait.
///         No owner; nothing can change after deploy.
contract LatchPadV3 is ReentrancyGuard {
    struct Curve {
        address creator;
        address quote; // the pair token (WHYPE for HYPE)
        uint256 virtualQuote;
        uint256 quoteReserve;
        uint256 tokenReserve;
        uint64 created;
        uint64 trades;
        uint64 lastTradeTime;
        uint64 lastRollTime;
        uint16 feeBps; // whole fee, 10..300
        uint16 creatorBps; // shares of the fee after Latch's cut; snowball gets the rest
        uint16 rewardsBps;
        uint256 volume;
        uint256 snowballPot;
        uint256 rewardPot;
        uint256 rewardsPaid;
        uint256 burned;
        uint256 rolled;
        uint256 spareTokens;
        uint256 spareQuote;
        uint256 positionId;
        uint16 burnBps; // share of the fee (after Latch's cut) that buys the coin back and burns it
        uint64 lastBurnTime;
        uint256 burnPot; // pair token waiting to buy back and burn
        uint16 sniperBps; // the fee at launch, falling to feeBps over sniperSecs (0 = no sniper fee)
        uint32 sniperSecs;
    }

    struct LatchPool { address manager; uint24 fee; int24 tickSpacing; address hooks; }
    struct Rule { uint8 id; bytes params; }
    struct Launch {
        string name; string symbol; string uri; uint256 supply; LatchToken.Claims claims; address quote; uint256 virtualQuote;
        uint16 feeBps; uint16 creatorBps; uint16 rewardsBps; uint16 burnBps; uint16 sniperBps; uint32 sniperSecs; Rule[] rules;
    }

    uint256 public constant BPS = 10_000;
    uint256 public constant MIN_SUPPLY = 1e18;
    uint256 public constant MAX_SUPPLY = 1e36;
    uint256 public constant MIN_FEE_BPS = 10; // 0.1%
    uint256 public constant MAX_FEE_BPS = 300; // 3%
    uint256 public constant LATCH_BPS = 10; // 0.1% of volume to the Latch treasury
    uint256 public constant MIN_VIRTUAL = 1e15;
    uint256 public constant MAX_VIRTUAL = 1e33;
    uint256 public constant ROLL_MAX_BPS = 6;
    uint256 public constant ROLL_INTERVAL = 1 hours;
    uint256 public constant TIP_BPS = 50; // 0.5% to whoever rolls or pays out
    uint256 public constant PRICE_TOLERANCE_BPS = 100;
    uint24 public constant POOL_FEE = 10_000;
    int24 public constant TICK_LOWER = -887_200;
    int24 public constant TICK_UPPER = 887_200;
    uint160 private constant MIN_SQRT = 4_295_128_740;
    uint160 private constant MAX_SQRT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;
    uint32 private constant UNSAFE_PAIR_RULES = 1 | 2 | 32 | 64; // max per transfer, wallet cap, lock-up, whole lots
    uint256 public constant MAX_SNIPER_BPS = 2_500; // a sniper fee can start at most at 25%
    uint256 public constant MAX_SNIPER_SECS = 1 hours;
    uint256 public constant OPEN_POOL_GAS = 7_000_000; // a launch that fills its Snowball must leave this for opening the pool
    uint256 public constant SEED_GAS = 1_000_000; // the most the launch-fee swap on LATCH's pool (and its hook) may use

    // HYPE; fills the Snowball of HYPE pairs (as WHYPE) and LATCH pairs (swapped for LATCH on Montra), and the
    // launch then opens the coin's Uniswap pool with it. Other pairs' launch fees go to the treasury.
    uint256 public immutable launchFee;
    address public immutable tokenImplementation;
    address public immutable whype;
    address public immutable latch; // the LATCH coin
    address public immutable treasury;
    address public immutable v1Pad;
    address public immutable snowballPad;
    IV3FactoryP public immutable v3Factory;
    IPositionManagerP public immutable positions;
    bytes32 public immutable poolInitCodeHash;
    IPoolManagerP public immutable latchManager; // LATCH's v4 pool: its PoolManager, fee, spacing, hook
    uint24 public immutable latchPoolFee;
    int24 public immutable latchPoolSpacing;
    address public immutable latchPoolHooks;

    mapping(address token => Curve) public curves;
    mapping(address creator => mapping(address quote => uint256)) public creatorOwed;
    mapping(address quote => uint256) public treasuryOwed;
    uint256 public treasuryHype; // launch fees of non-HYPE pairs
    address[] public tokens;
    address private _rollingPool;
    bool private _seeding; // true only while a launch swaps its fee for LATCH
    address[] public ruleLibrary; // fixed at deploy: rule id i = ruleLibrary[i]
    address[] private _exempt; // Latch's Hub contracts, exempt in every coin

    event Launched(address indexed token, address indexed creator, address indexed quote, string name, string symbol, uint256 supply, uint256 virtualQuote, uint16 feeBps, uint16 creatorBps, uint16 rewardsBps, uint16 burnBps);
    event RulesSet(address indexed token, uint8[] ids, uint16 sniperBps, uint32 sniperSecs);
    event Trade(address indexed token, address indexed trader, bool isBuy, uint256 tokens, uint256 quote, uint256 fee, uint256 priceAfterE18);
    event Rolled(address indexed token, address indexed caller, uint256 amount, uint256 tip, uint256 tokensBought, uint256 tokensAdded, uint256 quoteAdded, uint128 liquidity);
    event BoughtBack(address indexed token, address indexed caller, uint256 amount, uint256 tokensBurned, uint256 priceAfterE18);
    event PaidOut(address indexed token, address indexed caller, uint64 window, uint256 holders, uint256 paid, uint256 tip);
    event CreatorPaid(address indexed creator, address indexed quote, address to, uint256 amount);

    error UnknownToken();
    error BadAmount();
    error BadPair();
    error BadSplit();
    error Slippage();
    error PayFailed();
    error Expired();
    error ZeroAddress();
    error TooSoon();
    error NothingToRoll();
    error NotPool();
    error LowGas();
    error NothingToPay();

    constructor(
        address impl, uint256 launchFee_, address whype_, address latch_, address treasury_, address v1Pad_, address snowballPad_,
        address factory_, address positions_, bytes32 initCodeHash_, address[] memory ruleLibrary_, address[] memory exempt_,
        LatchPool memory latchPool_
    ) {
        require(latchPool_.manager.code.length > 0, "latch pool");
        latchManager = IPoolManagerP(latchPool_.manager);
        latchPoolFee = latchPool_.fee;
        latchPoolSpacing = latchPool_.tickSpacing;
        latchPoolHooks = latchPool_.hooks;
        for (uint256 i; i < ruleLibrary_.length; ++i) require(ruleLibrary_[i].code.length > 0, "rule");
        ruleLibrary = ruleLibrary_;
        _exempt = exempt_;
        require(impl != address(0) && whype_ != address(0) && latch_ != address(0) && treasury_ != address(0), "params");
        require(factory_ != address(0) && positions_ != address(0) && initCodeHash_ != bytes32(0), "uniswap");
        tokenImplementation = impl;
        launchFee = launchFee_;
        whype = whype_;
        latch = latch_;
        treasury = treasury_;
        v1Pad = v1Pad_;
        snowballPad = snowballPad_;
        v3Factory = IV3FactoryP(factory_);
        positions = IPositionManagerP(positions_);
        poolInitCodeHash = initCodeHash_;
    }

    receive() external payable { if (msg.sender != whype) revert PayFailed(); }

    // ── pairs ───────────────────────────────────────────────────────────────
    function _launchedOn(address pad, address t) private view returns (bool) {
        if (pad == address(0) || pad.code.length == 0) return false;
        (bool ok, bytes memory r) = pad.staticcall(abi.encodeWithSignature("curves(address)", t));
        return ok && r.length >= 32 && abi.decode(r, (address)) != address(0);
    }

    /// @notice Whether `quote` can be a pair: WHYPE (HYPE), LATCH, or a Latch coin whose rules can't trap funds.
    function pairable(address quote) public view returns (bool) {
        if (quote == whype || quote == latch) return true;
        if (!(_launchedOn(v1Pad, quote) || _launchedOn(snowballPad, quote) || curves[quote].creator != address(0))) return false;
        if (curves[quote].creator != address(0) && LatchToken(quote).ruleCount() != 0) return false; // modules could trap the pad
        return LatchToken(quote).claims().flags & UNSAFE_PAIR_RULES == 0;
    }

    // ── launch ──────────────────────────────────────────────────────────────
    /// @notice Launches a coin: name, symbol, link, supply and the seven built-in rules (claims); its pair (WHYPE for
    ///         HYPE, LATCH, or a Latch coin with no modules) and curve depth; its fee (0.1% to 3%) and split after
    ///         Latch's 0.1% (creator, holder rewards, burns; the Snowball gets the rest); an optional sniper fee that
    ///         falls to the fee over its first minutes; and up to six rule modules from the library, each with its settings.
    /// @dev nonReentrant: nothing the launch-fee swap calls (LATCH's pool hook) can trade the new coin mid-launch.
    function launch(Launch calldata L) external payable nonReentrant returns (address token) {
        if (L.supply < MIN_SUPPLY || L.supply > MAX_SUPPLY || L.virtualQuote < MIN_VIRTUAL || L.virtualQuote > MAX_VIRTUAL) revert BadAmount();
        if (msg.value != launchFee) revert BadAmount();
        if (L.feeBps < MIN_FEE_BPS || L.feeBps > MAX_FEE_BPS || uint256(L.creatorBps) + L.rewardsBps + L.burnBps > BPS) revert BadSplit();
        if (L.sniperBps != 0 && (L.sniperBps <= L.feeBps || L.sniperBps > MAX_SNIPER_BPS || L.sniperSecs == 0 || L.sniperSecs > MAX_SNIPER_SECS)) revert BadSplit();
        if (!pairable(L.quote)) revert BadPair();
        token = Clones.clone(tokenImplementation);
        {
            uint256 n = L.rules.length;
            address[] memory mods = new address[](n);
            bytes[] memory params = new bytes[](n);
            uint8[] memory ids = new uint8[](n);
            for (uint256 i; i < n; ++i) {
                if (L.rules[i].id >= ruleLibrary.length) revert BadSplit();
                mods[i] = ruleLibrary[L.rules[i].id];
                params[i] = L.rules[i].params;
                ids[i] = L.rules[i].id;
            }
            LatchToken(token).initialize(L.name, L.symbol, L.uri, L.supply, msg.sender, poolFor(token, L.quote), treasury, L.claims, mods, params, _exempt);
            emit RulesSet(token, ids, L.sniperBps, L.sniperSecs);
        }
        _startCurve(token, L);
        // Open the coin's Uniswap pool right away with the Snowball the launch fee filled, so the coin has a DEX pool
        // from its first block. If opening fails for any reason the launch still stands and the pot waits for the
        // next roll. The gas floor stops a wallet's gas estimate from silently skipping it.
        if (curves[token].snowballPot > 0 && !_isLots(token)) {
            if (gasleft() < OPEN_POOL_GAS) revert LowGas();
            try this.openPool(token) {} catch {}
        }
    }

    /// @notice The launch's own first roll (no tip). Only the pad itself can call it, from inside `launch`, which
    ///         already holds the reentrancy lock.
    function openPool(address token) external {
        if (msg.sender != address(this)) revert NotPool();
        _roll(token, address(0));
    }

    function _startCurve(address token, Launch calldata L) private {
        (address quote, uint256 virtualQuote, uint256 supply) = (L.quote, L.virtualQuote, L.supply);
        (uint16 feeBps, uint16 creatorBps, uint16 rewardsBps, uint16 burnBps) = (L.feeBps, L.creatorBps, L.rewardsBps, L.burnBps);
        Curve storage c = curves[token];
        c.sniperBps = L.sniperBps;
        c.sniperSecs = L.sniperSecs;
        c.creator = msg.sender;
        c.quote = quote;
        c.virtualQuote = virtualQuote;
        c.tokenReserve = supply;
        c.created = uint64(block.timestamp);
        c.feeBps = feeBps;
        c.creatorBps = creatorBps;
        c.rewardsBps = rewardsBps;
        c.burnBps = burnBps;
        if (msg.value > 0) {
            if (quote == whype) { IWHYPEP(whype).deposit{value: msg.value}(); c.snowballPot = msg.value; }
            else if (quote != latch || !_seedLatch(c)) treasuryHype += msg.value;
        }
        tokens.push(token);
        emit Launched(token, msg.sender, quote, L.name, L.symbol, supply, virtualQuote, feeBps, creatorBps, rewardsBps, burnBps);
    }

    /// @dev Swaps the launch fee for LATCH on LATCH's Montra pool into the coin's Snowball. Returns false (nothing
    ///      spent) if the swap fails, and the fee then goes to the treasury as before.
    function _seedLatch(Curve storage c) private returns (bool) {
        _seeding = true;
        try latchManager.unlock{gas: SEED_GAS}(abi.encode(msg.value)) returns (bytes memory r) {
            _seeding = false;
            (uint256 spent, uint256 got) = abi.decode(r, (uint256, uint256));
            c.snowballPot += got;
            if (msg.value > spent) treasuryHype += msg.value - spent;
            return true;
        } catch {
            _seeding = false;
            return false;
        }
    }

    /// @dev The PoolManager calls back here inside `_seedLatch`: swap the HYPE for LATCH, pay, take.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(latchManager) || !_seeding) revert NotPool();
        uint256 hype = abi.decode(data, (uint256));
        IPoolManagerP.PoolKey memory key = IPoolManagerP.PoolKey(address(0), latch, latchPoolFee, latchPoolSpacing, latchPoolHooks);
        int256 delta = latchManager.swap(key, IPoolManagerP.SwapParams(true, -int256(hype), MIN_SQRT), "");
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        if (d0 >= 0 || d1 <= 0) revert BadAmount();
        uint256 spent = uint256(uint128(-d0));
        uint256 got = uint256(uint128(d1));
        if (spent > hype) revert BadAmount();
        latchManager.settle{value: spent}();
        latchManager.take(latch, address(this), got);
        return abi.encode(spent, got);
    }

    /// @notice The fee right now: the sniper fee falling in a straight line to the coin's fee, then the coin's fee.
    function feeNow(address token) public view returns (uint256) {
        Curve storage c = curves[token];
        if (c.sniperBps == 0) return c.feeBps;
        uint256 el = block.timestamp - c.created;
        if (el >= c.sniperSecs) return c.feeBps;
        return c.sniperBps - ((uint256(c.sniperBps) - c.feeBps) * el) / c.sniperSecs;
    }

    function exemptList() external view returns (address[] memory) { return _exempt; }
    function ruleLibraryList() external view returns (address[] memory) { return ruleLibrary; }

    // ── Uniswap helpers ─────────────────────────────────────────────────────
    function poolFor(address token, address quote) public view returns (address) {
        (address t0, address t1) = token < quote ? (token, quote) : (quote, token);
        return address(uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(v3Factory), keccak256(abi.encode(t0, t1, POOL_FEE)), poolInitCodeHash)))));
    }

    function curveSqrtPriceX96(address token) public view returns (uint160) {
        Curve storage c = curves[token];
        uint256 depth = c.virtualQuote + c.quoteReserve;
        uint256 ratioX192 = token < c.quote ? Math.mulDiv(depth, 1 << 192, c.tokenReserve) : Math.mulDiv(c.tokenReserve, 1 << 192, depth);
        uint256 s = Math.sqrt(ratioX192);
        if (s < MIN_SQRT) s = MIN_SQRT;
        if (s > MAX_SQRT) s = MAX_SQRT;
        return uint160(s);
    }

    // ── math ────────────────────────────────────────────────────────────────
    function _ceilDiv(uint256 a, uint256 b) private pure returns (uint256) { return a == 0 ? 0 : (a - 1) / b + 1; }

    function _known(address token) private view returns (Curve storage c) {
        c = curves[token];
        if (c.creator == address(0)) revert UnknownToken();
    }

    /// @return cost pair tokens into the curve, fee on top of it
    function quoteBuy(address token, uint256 tokensOut) public view returns (uint256 cost, uint256 fee) {
        Curve storage c = _known(token);
        if (tokensOut == 0 || tokensOut >= c.tokenReserve) revert BadAmount();
        uint256 v = c.virtualQuote + c.quoteReserve;
        cost = _ceilDiv(v * c.tokenReserve, c.tokenReserve - tokensOut) - v;
        fee = _ceilDiv(cost * feeNow(token), BPS);
    }

    /// @return gross pair tokens out of the curve, fee taken from it
    function quoteSell(address token, uint256 tokensIn) public view returns (uint256 gross, uint256 fee) {
        Curve storage c = _known(token);
        if (tokensIn == 0) revert BadAmount();
        uint256 v = c.virtualQuote + c.quoteReserve;
        gross = v - _ceilDiv(v * c.tokenReserve, c.tokenReserve + tokensIn);
        if (gross > c.quoteReserve) gross = c.quoteReserve;
        fee = _ceilDiv(gross * feeNow(token), BPS);
    }

    function tokensForQuote(address token, uint256 quoteIn) external view returns (uint256) {
        Curve storage c = _known(token);
        uint256 cost = (quoteIn * BPS) / (BPS + feeNow(token));
        uint256 v = c.virtualQuote + c.quoteReserve;
        return c.tokenReserve - _ceilDiv(v * c.tokenReserve, v + cost);
    }

    /// @notice Spot price in pair tokens per whole coin, scaled by 1e18.
    function priceE18(address token) public view returns (uint256) {
        Curve storage c = curves[token];
        if (c.tokenReserve == 0) return 0;
        return ((c.virtualQuote + c.quoteReserve) * 1e18) / c.tokenReserve;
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

    function _isLots(address token) private view returns (bool) { return LatchToken(token).claims().flags & 64 != 0; }

    // ── moving pair tokens ──────────────────────────────────────────────────
    function _pull(address quote, address from, uint256 amount) private {
        uint256 b = IERC20P(quote).balanceOf(address(this));
        if (!IERC20P(quote).transferFrom(from, address(this), amount)) revert PayFailed();
        if (IERC20P(quote).balanceOf(address(this)) != b + amount) revert BadPair(); // taxed tokens can't be pairs
    }

    /// @dev Pays out a pair token; HYPE pairs arrive as plain HYPE (or WHYPE if the receiver refuses HYPE).
    ///      Returns false instead of reverting when `soft` and the payment is refused.
    function _send(address quote, address to, uint256 amount, bool soft) private returns (bool) {
        if (amount == 0) return true;
        if (quote == whype) {
            IWHYPEP(whype).withdraw(amount);
            // no return data is copied, so a receiver can't make the payout loop pay for a huge reply
            uint256 g = soft ? 50_000 : gasleft();
            bool ok;
            assembly ("memory-safe") { ok := call(g, to, amount, 0, 0, 0, 0) }
            if (ok) return true;
            IWHYPEP(whype).deposit{value: amount}();
        }
        (bool ok2, bytes memory r) = quote.call(abi.encodeWithSelector(IERC20P.transfer.selector, to, amount));
        ok2 = ok2 && (r.length == 0 || abi.decode(r, (bool)));
        if (!ok2 && !soft) revert PayFailed();
        return ok2;
    }

    // ── trading ─────────────────────────────────────────────────────────────
    /// @notice Buy `tokensOut` coins. HYPE pairs: send HYPE (the rest is refunded). Other pairs: approve the pad
    ///         for at least maxIn of the pair token first.
    function buy(address token, uint256 tokensOut, uint256 maxIn, uint256 deadline) external payable nonReentrant {
        _buy(token, tokensOut, maxIn, deadline, msg.sender);
    }

    /// @notice Buy for the wallet that signed the transaction, paid by the caller (a router such as LatchZap, which
    ///         turns HYPE into the pair token first). The coins go straight from the curve to that wallet, so every
    ///         rule and the wallet cap judge the real buyer. Only the signer can receive: nobody can push coins into
    ///         someone else's wallet to restart a cooldown or fill their cap.
    function buyFor(address token, uint256 tokensOut, uint256 maxIn, address to, uint256 deadline) external payable nonReentrant {
        if (to != tx.origin) revert BadAmount();
        _buy(token, tokensOut, maxIn, deadline, to);
    }

    function _buy(address token, uint256 tokensOut, uint256 maxIn, uint256 deadline, address to) private {
        if (block.timestamp > deadline) revert Expired();
        (uint256 cost, uint256 fee) = quoteBuy(token, tokensOut);
        uint256 total = cost + fee;
        if (total > maxIn) revert Slippage();
        Curve storage c = curves[token];
        if (c.quote == whype && msg.value > 0) {
            if (msg.value < total) revert Slippage();
            IWHYPEP(whype).deposit{value: total}();
        } else {
            if (msg.value > 0) revert BadAmount();
            _pull(c.quote, msg.sender, total);
        }
        c.quoteReserve += cost;
        c.tokenReserve -= tokensOut;
        c.trades += 1;
        c.volume += cost;
        c.lastTradeTime = uint64(block.timestamp);
        _splitFee(c, cost, fee);
        LatchToken(token).transfer(to, tokensOut);
        emit Trade(token, to, true, tokensOut, cost, fee, priceE18(token));
        if (msg.value > total) { (bool ok,) = msg.sender.call{value: msg.value - total}(""); if (!ok) revert PayFailed(); }
    }

    /// @notice Sell coins; the pair token goes to `to` (HYPE pairs pay plain HYPE, or WHYPE if `to` can't take HYPE).
    function sell(address token, uint256 tokensIn, uint256 minOut, address to, uint256 deadline) external nonReentrant {
        if (block.timestamp > deadline) revert Expired();
        if (to == address(0)) revert ZeroAddress();
        (uint256 gross, uint256 fee) = quoteSell(token, tokensIn);
        uint256 net = gross - fee;
        if (net < minOut) revert Slippage();
        Curve storage c = curves[token];
        c.quoteReserve -= gross;
        c.tokenReserve += tokensIn;
        c.trades += 1;
        c.volume += gross;
        c.lastTradeTime = uint64(block.timestamp);
        _splitFee(c, gross, fee);
        LatchToken(token).padPull(msg.sender, tokensIn);
        emit Trade(token, msg.sender, false, tokensIn, gross, fee, priceE18(token));
        _send(c.quote, to, net, false);
    }

    function _splitFee(Curve storage c, uint256 volume, uint256 fee) private {
        // a sniper fee's premium over the coin's own fee buys the coin back and burns it (the creator doesn't get it)
        uint256 base = _ceilDiv(volume * c.feeBps, BPS);
        if (fee > base) { c.burnPot += fee - base; fee = base; }
        uint256 cut = (volume * LATCH_BPS) / BPS;
        if (cut > fee) cut = fee;
        treasuryOwed[c.quote] += cut;
        uint256 rest = fee - cut;
        uint256 toCreator = (rest * c.creatorBps) / BPS;
        uint256 toRewards = (rest * c.rewardsBps) / BPS;
        uint256 toBurn = (rest * c.burnBps) / BPS;
        creatorOwed[c.creator][c.quote] += toCreator;
        c.rewardPot += toRewards;
        c.burnPot += toBurn;
        c.snowballPot += rest - toCreator - toRewards - toBurn;
    }

    // ── holder rewards ──────────────────────────────────────────────────────
    /// @notice Anyone can call it once per finished half hour (the watcher does): pays the reward pot, in the pair
    ///         token, to everyone who held at least 1% of the circulating supply for that whole half hour, pro
    ///         rata to the least they held. The caller gets 0.5%. If nobody qualified, the pot rolls forward;
    ///         a payment a holder's wallet refuses stays in the pot.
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
    /// @notice What the next buy-and-burn would spend from the burn pot, and whether it may run now (hourly, never in
    ///         a trade's second, at the same gentle pace as a Snowball roll).
    function burnQuote(address token) public view returns (uint256 amount, bool ready) {
        Curve storage c = _known(token);
        uint256 cap = ((c.virtualQuote + c.quoteReserve) * ROLL_MAX_BPS) / BPS;
        amount = c.burnPot < cap ? c.burnPot : cap;
        ready = amount > 0 && block.timestamp > c.lastTradeTime && block.timestamp >= c.lastBurnTime + ROLL_INTERVAL;
    }

    /// @notice Anyone can call it once an hour (the watcher does): buys the coin from its curve with the burn pot and
    ///         burns what it bought. The caller gets 0.5%.
    function buyBurn(address token) external nonReentrant {
        (uint256 amount, bool ready) = burnQuote(token);
        if (amount == 0) revert NothingToRoll();
        if (!ready) revert TooSoon();
        Curve storage c = curves[token];
        c.burnPot -= amount;
        c.lastBurnTime = uint64(block.timestamp);
        uint256 tip = (amount * TIP_BPS) / BPS;
        uint256 rest = amount - tip;
        uint256 burned = _curveBuy(c, rest);
        c.burned += burned;
        if (burned > 0) LatchToken(token).padBurn(burned);
        emit BoughtBack(token, msg.sender, rest, burned, priceE18(token));
        _send(c.quote, msg.sender, tip, false);
    }

    // ── Snowball ────────────────────────────────────────────────────────────
    function roll(address token) external nonReentrant { _roll(token, msg.sender); }

    /// @dev `tipTo` gets the 0.5% tip; address(0) (the launch's own roll) pays none.
    function _roll(address token, address tipTo) private {
        (uint256 amount, bool ready) = rollQuote(token);
        if (amount == 0) revert NothingToRoll();
        if (!ready) revert TooSoon();
        Curve storage c = curves[token];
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
        if (tip > 0) _send(c.quote, tipTo, tip, false);
    }

    function _curveBuy(Curve storage c, uint256 amount) private returns (uint256 out) {
        uint256 v = c.virtualQuote + c.quoteReserve;
        out = c.tokenReserve - _ceilDiv(v * c.tokenReserve, v + amount);
        c.quoteReserve += amount;
        c.tokenReserve -= out;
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
            (uint256 a0, uint256 a1) = positions.collect(IPositionManagerP.CollectParams(c.positionId, address(this), type(uint128).max, type(uint128).max));
            (uint256 ft, uint256 fq) = coinFirst ? (a0, a1) : (a1, a0);
            c.spareTokens += ft;
            c.spareQuote += fq;
        }
        if (pool.code.length == 0) {
            if (v3Factory.createPool(token, quote, POOL_FEE) != pool) revert NotPool();
        }
        (uint160 sp,,,,,,) = IV3PoolP(pool).slot0();
        if (sp == 0) {
            IV3PoolP(pool).initialize(target);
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
            if (IV3PoolP(pool).liquidity() == 0) limit = target;
            if (input > 0) {
                _rollingPool = pool;
                (int256 a0, int256 a1) = IV3PoolP(pool).swap(address(this), zeroForOne, int256(input), limit, abi.encode(token));
                _rollingPool = address(0);
                if (a0 < 0) { if (coinFirst) c.spareTokens += uint256(-a0); else c.spareQuote += uint256(-a0); }
                if (a1 < 0) { if (coinFirst) c.spareQuote += uint256(-a1); else c.spareTokens += uint256(-a1); }
                (sp,,,,,,) = IV3PoolP(pool).slot0();
            }
            if (!_near(sp, target)) return (0, 0, 0);
        }
        uint256 st = c.spareTokens;
        uint256 sq = c.spareQuote;
        if (st == 0 || sq == 0) return (0, 0, 0);
        LatchToken(token).approve(address(positions), st);
        IERC20P(quote).approve(address(positions), sq);
        (uint256 d0, uint256 d1) = coinFirst ? (st, sq) : (sq, st);
        uint256 u0;
        uint256 u1;
        if (gasleft() < 1_000_000) revert LowGas();
        if (c.positionId == 0) {
            try positions.mint(IPositionManagerP.MintParams(
                coinFirst ? token : quote, coinFirst ? quote : token, POOL_FEE, TICK_LOWER, TICK_UPPER, d0, d1, 0, 0, address(this), block.timestamp)) returns (uint256 id, uint128 l, uint256 x0, uint256 x1) {
                (c.positionId, liq, u0, u1) = (id, l, x0, x1);
            } catch {}
        } else {
            try positions.increaseLiquidity(IPositionManagerP.IncreaseLiquidityParams(c.positionId, d0, d1, 0, 0, block.timestamp)) returns (uint128 l, uint256 x0, uint256 x1) {
                (liq, u0, u1) = (l, x0, x1);
            } catch {}
        }
        (addedT, addedQ) = coinFirst ? (u0, u1) : (u1, u0);
        c.spareTokens = st - addedT;
        c.spareQuote = sq - addedQ;
        LatchToken(token).approve(address(positions), 0);
        IERC20P(quote).approve(address(positions), 0);
    }

    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external {
        if (msg.sender != _rollingPool || _rollingPool == address(0)) revert NotPool();
        address token = abi.decode(data, (address));
        Curve storage c = curves[token];
        bool coinFirst = token < c.quote;
        if (amount0 > 0) _payPool(c, token, coinFirst, uint256(amount0));
        if (amount1 > 0) _payPool(c, token, !coinFirst, uint256(amount1));
    }

    function _payPool(Curve storage c, address token, bool isCoin, uint256 amt) private {
        if (isCoin) { c.spareTokens -= amt; LatchToken(token).transfer(msg.sender, amt); }
        else { c.spareQuote -= amt; if (!IERC20P(c.quote).transfer(msg.sender, amt)) revert PayFailed(); }
    }

    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        if (msg.sender != address(positions)) revert NotPool();
        return this.onERC721Received.selector;
    }

    // ── fees ────────────────────────────────────────────────────────────────
    /// @notice Pays the caller's creator fees in `quote` to `to`.
    function claimCreatorFees(address quote, address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 amt = creatorOwed[msg.sender][quote];
        if (amt == 0) revert NothingToPay();
        creatorOwed[msg.sender][quote] = 0;
        _send(quote, to, amt, false);
        emit CreatorPaid(msg.sender, quote, to, amt);
    }

    /// @notice Sends Latch's 0.1% (in `quote`) and any HYPE launch fees to the treasury. Anyone can trigger it.
    function sweepTreasury(address quote) external nonReentrant {
        uint256 amt = treasuryOwed[quote];
        treasuryOwed[quote] = 0;
        uint256 h = treasuryHype;
        treasuryHype = 0;
        if (amt == 0 && h == 0) revert NothingToPay();
        _send(quote, treasury, amt, false);
        if (h > 0) { (bool ok,) = treasury.call{value: h}(""); if (!ok) revert PayFailed(); }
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
