// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IWHYPEH {
    function deposit() external payable;
    function withdraw(uint256) external;
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

interface IV3FactoryH { function getPool(address a, address b, uint24 fee) external view returns (address); }

interface IV3PoolH {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function liquidity() external view returns (uint128);
    function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data) external returns (int256, int256);
}

interface IPoolManagerH {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32);
}

interface ILocksH { function notifyReward(address token) external payable; function totalWeight(address token) external view returns (uint256); }
interface IAlliancesH { function activeOf(address token) external view returns (uint256); function fund(address token) external payable; }

/// @title LatchHub: connects live tokens on Elysium to Latch's post-launch features
/// @notice Coins from any Latch pad (rules, Snowball, pairing), LATCH itself, and tokens launched anywhere else are
///         connected here once, with their HYPE pool: Uniswap v3 token/WHYPE (checked against the factory), or a
///         Uniswap v4 native/token pool with no hook or Montra's hook. Anyone can connect any token, wherever it
///         launched. Its recorded creator (creator() or owner()), if any, is its steward: it signs alliances and can
///         move the token to a deeper pool. Every connected token has:
///         - a vault that takes HYPE deposits (creator fees, anyone's) and splits each between holder rewards for
///           locked positions (LatchLocks), buybacks, its Rising Floor and its alliance;
///         - buybacks from its own pool, hourly, burned. A buy only happens while the pool trades within 3% of its
///           recent hourly prices, moves the price at most about 1%, and must return what that price promises;
///         - a Rising Floor: anyone can redeem the token for floor ÷ supply in HYPE; redeemed tokens are burned, so the
///           floor per token only rises (redeeming stops if the token's supply ever grows past what it was);
///         - hourly price snapshots, each within 10% of the last, so loans and liquidations use prices no single
///           transaction can set or drag.
///         No owner, no admin, nothing can change after deploy.
contract LatchHub {
    using SafeERC20 for IERC20;

    struct Coin {
        uint8 kind; // 0 = not connected, 1 = Uniswap v3 token/WHYPE, 2 = Uniswap v4 native/token
        address pool; // v3 pool; for v4 the PoolManager
        uint24 fee; // v4 key
        int24 tickSpacing;
        address hooks;
        address steward; // the token's recorded creator (or owner); signs alliance agreements
        uint64 imported;
        uint64 lastBuy;
        uint64 lastSnap;
        uint8 snaps; // snapshots taken, capped at SNAPS
        uint8 snapIdx;
        uint64 lastMove; // when the pool was last moved
        uint256 supplyCap; // total supply at connection; the floor closes if it ever grows past this
        uint256 buybackPot; // HYPE waiting to buy back and burn
        uint256 floor; // HYPE in the floor treasury, ready to redeem
        uint256 floorLent; // HYPE the floor has lent against locked positions (still part of the floor)
        uint256 deposited;
        uint256 boughtHype;
        uint256 boughtTokens;
        uint256 burned; // tokens sent to the burn address by buybacks and redemptions
        uint256 held; // bought tokens that couldn't be burned (the token refused the transfer) and stay here
        uint256[6] prices; // hourly snapshots: HYPE wei per token base unit, scaled by 1e18
        uint256[6] depths; // the pool's HYPE depth at each snapshot
    }

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant BPS = 10_000;
    uint256 public constant SNAPS = 6;
    uint256 public constant SNAP_INTERVAL = 1 hours;
    uint256 public constant MAX_SNAP_MOVE_BPS = 1_000; // a snapshot is at most 10% above or below the one before
    uint256 public constant MOVE_COOLDOWN = 7 days;
    uint256 public constant MOVE_BAND_BPS = 500; // a new pool must trade within 5% of the recent median
    uint256 public constant BUY_INTERVAL = 1 hours;
    uint256 public constant BUY_BPS = 2_500; // each buyback spends up to 25% of the pot...
    uint256 public constant MIN_BUY = 0.001 ether; // ...but at least this much (or all of a smaller pot)
    uint256 public constant MAX_SQRT_MOVE_BPS = 50; // one buy moves the price at most about 1%
    uint256 public constant BAND_BPS = 300; // buys only while the price is within 3% of the recent median (one buy moves it ≤ ~1%,
    // so pumping a pool into the band costs more in fees than the band can return)
    uint256 public constant MIN_OUT_BPS = 9_000; // and must return at least 90% of what that price promises (after pool fees)
    uint256 public constant TIP_BPS = 50; // 0.5% of what was spent, to whoever triggers a buyback
    uint256 public constant FLOOR_LEND_BPS = 5_000; // the floor lends out at most half of itself
    uint24 private constant DYNAMIC_FEE = 0x800000;
    uint160 private constant MIN_SQRT = 4_295_128_740;
    uint160 private constant MAX_SQRT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;
    bytes32 private constant POOLS_SLOT = bytes32(uint256(6)); // v4 PoolManager's pools mapping

    address public immutable whype;
    IV3FactoryH public immutable v3Factory;
    IPoolManagerH public immutable manager;
    address public immutable trustedHook; // Montra's v4 hook; any other hook is refused
    address public immutable locks;
    address public immutable alliances;

    mapping(address token => Coin) private _coins;
    address[] public tokens;
    address private _swapPool; // v3 pool allowed to call back during a swap
    uint256 private _lock = 1;

    event Imported(address indexed token, address indexed by, uint8 kind, address pool, address steward);
    event StewardChanged(address indexed token, address indexed from, address indexed to);
    event Deposited(address indexed token, address indexed from, uint256 amount, uint256 toRewards, uint256 toBuyback, uint256 toFloor, uint256 toAlliance);
    event BoughtBack(address indexed token, address indexed caller, uint256 hypeSpent, uint256 tokensBought, uint256 tokensBurned, uint256 tip);
    event Redeemed(address indexed token, address indexed who, uint256 tokens, uint256 hype);
    event Snapshot(address indexed token, uint256 priceE18);
    event FloorFunded(address indexed token, address indexed from, uint256 amount);
    event FloorLent(address indexed token, address indexed to, uint256 amount);
    event FloorRepaid(address indexed token, uint256 principal, uint256 extra);
    event FloorSettled(address indexed token, uint256 principal, uint256 tokensBurned);

    error Locked();
    error NotImported();
    error AlreadyImported();
    error BadPool();
    error BadSplit();
    error BadAmount();
    error TooSoon();
    error NothingToDo();
    error NotAllowed();
    error PayFailed();
    error Slippage();
    error SupplyGrew();

    modifier nonReentrant() { if (_lock != 1) revert Locked(); _lock = 2; _; _lock = 1; }
    /// @dev Prices other contracts rely on can't be read mid-call (a token's transfer hook could see half-done state).
    modifier settled() { if (_lock != 1) revert Locked(); _; }

    /// @param locks_ and alliances_ are the addresses LatchLocks and LatchAlliances will be deployed at (the deploy
    ///        script computes them from the deployer's nonce and checks them afterwards).
    constructor(address whype_, address v3Factory_, address manager_, address trustedHook_, address locks_, address alliances_) {
        require(whype_ != address(0) && v3Factory_ != address(0) && manager_ != address(0) && locks_ != address(0) && alliances_ != address(0), "params");
        whype = whype_;
        v3Factory = IV3FactoryH(v3Factory_);
        manager = IPoolManagerH(manager_);
        trustedHook = trustedHook_;
        locks = locks_;
        alliances = alliances_;
    }

    receive() external payable {
        if (msg.sender != whype && msg.sender != address(manager)) revert PayFailed();
    }

    // ── connecting ──────────────────────────────────────────────────────────
    /// @notice Connects `token`, wherever it launched, with its Uniswap v3 pool against WHYPE (any fee tier, as listed
    ///         by the factory). Anyone can connect any token, once.
    function importV3(address token, address pool) external nonReentrant {
        Coin storage c = _start(token);
        _setV3(token, c, pool);
        _finish(token, c);
    }

    /// @notice Connects `token` with its Uniswap v4 pool against native HYPE (currency0 = HYPE, currency1 = token):
    ///         a pool with no hook and a fixed fee, or a pool on Montra's hook. Anyone can connect any token, once.
    function importV4(address token, uint24 fee, int24 tickSpacing, address hooks) external nonReentrant {
        Coin storage c = _start(token);
        _setV4(token, c, fee, tickSpacing, hooks);
        _finish(token, c);
    }

    /// @notice The steward moves a token to a deeper HYPE pool (Uniswap v3). The new pool must have more HYPE in its
    ///         active liquidity than the current one and trade within 5% of the recent median price, at most once a
    ///         week; the price history carries on, so nothing jumps. A token without a steward keeps its pool.
    function movePoolV3(address token, address pool) external nonReentrant {
        Coin storage c = _movable(token);
        _setV3(token, c, pool);
        _afterMove(token, c);
    }

    /// @notice Moves a token to a deeper HYPE pool (Uniswap v4: no hook, or Montra's hook), under the same rules.
    function movePoolV4(address token, uint24 fee, int24 tickSpacing, address hooks) external nonReentrant {
        Coin storage c = _movable(token);
        _setV4(token, c, fee, tickSpacing, hooks);
        _afterMove(token, c);
    }

    function _setV3(address token, Coin storage c, address pool) private {
        if (token == address(0) || token == whype || pool.code.length == 0) revert BadPool();
        (address t0, address t1) = token < whype ? (token, whype) : (whype, token);
        if (IV3PoolH(pool).token0() != t0 || IV3PoolH(pool).token1() != t1 || v3Factory.getPool(t0, t1, IV3PoolH(pool).fee()) != pool) revert BadPool();
        c.kind = 1;
        c.pool = pool;
        (c.fee, c.tickSpacing, c.hooks) = (0, 0, address(0));
    }

    function _setV4(address token, Coin storage c, uint24 fee, int24 tickSpacing, address hooks) private {
        if (token == address(0) || token.code.length == 0) revert BadPool();
        if (hooks == address(0) ? fee & DYNAMIC_FEE != 0 : (hooks != trustedHook || trustedHook == address(0))) revert BadPool();
        c.kind = 2;
        c.pool = address(manager);
        (c.fee, c.tickSpacing, c.hooks) = (fee, tickSpacing, hooks);
    }

    uint256 private _depthBefore;

    function _movable(address token) private returns (Coin storage c) {
        c = _known(token);
        if (c.steward == address(0) || msg.sender != c.steward) revert NotAllowed();
        if (block.timestamp < c.lastMove + MOVE_COOLDOWN || block.timestamp < c.imported + MOVE_COOLDOWN) revert TooSoon();
        _depthBefore = _depth(token, c);
    }

    function _afterMove(address token, Coin storage c) private {
        uint256 ref = _median(c);
        uint256 p = _spot(token, c);
        if (p == 0 || ref == 0) revert BadPool();
        uint256 gap = p > ref ? p - ref : ref - p;
        if (gap * BPS > ref * MOVE_BAND_BPS) revert BadPool(); // too far from the recent price
        if (_depth(token, c) <= _depthBefore) revert BadPool(); // not deeper
        c.lastMove = uint64(block.timestamp);
        emit Imported(token, msg.sender, c.kind, c.pool, c.steward);
    }

    function _start(address token) private returns (Coin storage c) {
        c = _coins[token];
        if (c.kind != 0) revert AlreadyImported();
        c.steward = _recordedCreator(token);
    }

    function _finish(address token, Coin storage c) private {
        if (_sqrtPrice(token, c) == 0) revert BadPool();
        c.supplyCap = IERC20(token).totalSupply();
        c.imported = uint64(block.timestamp);
        tokens.push(token);
        _snap(token, c);
        emit Imported(token, msg.sender, c.kind, c.pool, c.steward);
    }

    /// @dev Latch coins (and Montra's) record their creator; other tokens may have an owner. Otherwise nobody.
    function _recordedCreator(address token) private view returns (address) {
        for (uint256 i; i < 2; ++i) {
            (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSignature(i == 0 ? "creator()" : "owner()"));
            if (ok && r.length >= 32) {
                address a = abi.decode(r, (address));
                if (a != address(0)) return a;
            }
        }
        return address(0);
    }

    /// @notice The steward can hand stewardship to another address (a multisig, a new wallet).
    function setSteward(address token, address to) external {
        Coin storage c = _known(token);
        if (msg.sender != c.steward || to == address(0)) revert NotAllowed();
        emit StewardChanged(token, c.steward, to);
        c.steward = to;
    }

    // ── deposits ────────────────────────────────────────────────────────────
    /// @notice Sends HYPE to `token`'s vault, split as the caller says (in basis points, adding up to 10,000):
    ///         holder rewards for locked positions (to the floor while nothing is locked), buybacks, the floor, and the
    ///         token's alliance (to buybacks while it isn't in one).
    function deposit(address token, uint16 rewardsBps, uint16 buybackBps, uint16 floorBps, uint16 allianceBps) external payable nonReentrant {
        Coin storage c = _known(token);
        if (msg.value == 0) revert BadAmount();
        if (uint256(rewardsBps) + buybackBps + floorBps + allianceBps != BPS) revert BadSplit();
        uint256 v = msg.value;
        uint256 toRewards = (v * rewardsBps) / BPS;
        uint256 toFloor = (v * floorBps) / BPS;
        uint256 toAlliance = (v * allianceBps) / BPS;
        uint256 toBuyback = v - toRewards - toFloor - toAlliance;
        if (toRewards > 0 && ILocksH(locks).totalWeight(token) == 0) { toFloor += toRewards; toRewards = 0; }
        if (toAlliance > 0 && IAlliancesH(alliances).activeOf(token) == 0) { toBuyback += toAlliance; toAlliance = 0; }
        if (toFloor > 0 && !_supplyOk(token, c)) { toBuyback += toFloor; toFloor = 0; } // the floor is closed
        c.deposited += v;
        c.floor += toFloor;
        c.buybackPot += toBuyback;
        if (toRewards > 0) ILocksH(locks).notifyReward{value: toRewards}(token);
        if (toAlliance > 0) IAlliancesH(alliances).fund{value: toAlliance}(token);
        emit Deposited(token, msg.sender, v, toRewards, toBuyback, toFloor, toAlliance);
    }

    /// @notice Adds HYPE straight to `token`'s floor (LatchLocks sends rewards here while nothing is locked; anyone can).
    function fundFloor(address token) external payable nonReentrant {
        Coin storage c = _known(token);
        if (_supplyOk(token, c)) c.floor += msg.value;
        else c.buybackPot += msg.value; // the floor is closed: buybacks instead
        emit FloorFunded(token, msg.sender, msg.value);
    }

    // ── buybacks ────────────────────────────────────────────────────────────
    /// @notice What the next buyback could spend from the pot and whether it may run now (hourly, with at least three
    ///         hourly prices recorded, while the pool trades within 3% of their median).
    function buyQuote(address token) public view returns (uint256 amount, bool ready) {
        Coin storage c = _known(token);
        uint256 pot = c.buybackPot;
        amount = (pot * BUY_BPS) / BPS;
        if (amount < MIN_BUY) amount = pot < MIN_BUY ? pot : MIN_BUY;
        ready = amount > 0 && block.timestamp >= c.lastBuy + BUY_INTERVAL && _inBand(token, c);
    }

    function _inBand(address token, Coin storage c) private view returns (bool) {
        uint256 ref = _median(c);
        return ref > 0 && _spot(token, c) * BPS <= ref * (BPS + BAND_BPS);
    }

    /// @notice Anyone can call it once an hour (Latch's runner does): buys the token from its pool with up to a quarter
    ///         of the buyback pot and burns it. What the price limits leave unspent stays in the pot. The caller gets
    ///         0.5% of what was spent.
    function buyback(address token) external nonReentrant {
        (uint256 amount, bool ready) = buyQuote(token);
        if (amount == 0) revert NothingToDo();
        if (!ready) revert TooSoon();
        Coin storage c = _coins[token];
        c.lastBuy = uint64(block.timestamp);
        c.buybackPot -= amount;
        uint256 budget = (amount * BPS) / (BPS + TIP_BPS);
        (uint256 spent, uint256 got) = _buy(token, c, budget, address(this));
        uint256 tip = (spent * TIP_BPS) / BPS;
        c.buybackPot += amount - spent - tip;
        uint256 burned = _burnOrHold(token, c, got);
        _snap(token, c);
        emit BoughtBack(token, msg.sender, spent, got, burned, tip);
        _pay(msg.sender, tip);
    }

    /// @notice A guarded buy anyone can use (LatchAlliances does): spends up to msg.value of HYPE on `token` from its
    ///         pool, under the same price rules as buybacks, sends what it bought to `to` and refunds the rest. Spends
    ///         nothing (and refunds everything) while the pool trades outside its band.
    function buyFor(address token, address to) external payable nonReentrant returns (uint256 got) {
        Coin storage c = _known(token);
        if (msg.value == 0 || to == address(0)) revert BadAmount();
        uint256 spent;
        if (_inBand(token, c)) (spent, got) = _buy(token, c, msg.value, to);
        _pay(msg.sender, msg.value - spent);
    }

    function _burnOrHold(address token, Coin storage c, uint256 got) private returns (uint256 burned) {
        if (got == 0) return 0;
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(IERC20.transfer.selector, DEAD, got));
        if (ok && (r.length == 0 || abi.decode(r, (bool)))) { c.burned += got; return got; }
        c.held += got;
    }

    function _buy(address token, Coin storage c, uint256 hype, address to) private returns (uint256 spent, uint256 got) {
        if (hype == 0) return (0, 0);
        uint256 ref = _median(c);
        uint256 before = IERC20(token).balanceOf(to);
        if (c.kind == 1) {
            address pool = c.pool;
            bool zeroForOne = whype < token; // paying WHYPE
            (uint160 sp,,,,,,) = IV3PoolH(pool).slot0();
            uint160 limit = zeroForOne
                ? uint160((uint256(sp) * (BPS - MAX_SQRT_MOVE_BPS)) / BPS)
                : uint160(Math.min((uint256(sp) * (BPS + MAX_SQRT_MOVE_BPS)) / BPS, MAX_SQRT - 1));
            if (limit <= MIN_SQRT) limit = MIN_SQRT + 1;
            IWHYPEH(whype).deposit{value: hype}();
            _swapPool = pool;
            (int256 a0, int256 a1) = IV3PoolH(pool).swap(to, zeroForOne, int256(hype), limit, "");
            _swapPool = address(0);
            int256 paid = zeroForOne ? a0 : a1;
            spent = paid > 0 ? uint256(paid) : 0;
            if (spent > hype) revert Slippage();
            if (hype > spent) IWHYPEH(whype).withdraw(hype - spent);
        } else {
            uint160 limit = uint160((uint256(_sqrtPrice(token, c)) * (BPS - MAX_SQRT_MOVE_BPS)) / BPS); // HYPE in: price falls
            if (limit <= MIN_SQRT) limit = MIN_SQRT + 1;
            spent = abi.decode(manager.unlock(abi.encode(token, hype, limit, to)), (uint256));
        }
        got = IERC20(token).balanceOf(to) - before;
        // what came back must be worth at least 90% of what was paid at the recent median price (a pool or hook that
        // keeps the HYPE fails this)
        if (Math.mulDiv(got, ref, 1e18) * BPS < spent * MIN_OUT_BPS) revert Slippage();
        if (got > 0) { c.boughtHype += spent; c.boughtTokens += got; }
    }

    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata) external {
        if (msg.sender != _swapPool || _swapPool == address(0)) revert BadPool();
        uint256 owe = amount0 > 0 ? uint256(amount0) : uint256(amount1);
        if (!IWHYPEH(whype).transfer(msg.sender, owe)) revert PayFailed();
    }

    /// @dev The v4 PoolManager calls back here inside `unlock`: swap HYPE for the token, pay, take.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || _lock != 2) revert BadPool();
        (address token, uint256 hype, uint160 limit, address to) = abi.decode(data, (address, uint256, uint160, address));
        Coin storage c = _coins[token];
        IPoolManagerH.PoolKey memory key = IPoolManagerH.PoolKey(address(0), token, c.fee, c.tickSpacing, c.hooks);
        int256 delta = manager.swap(key, IPoolManagerH.SwapParams(true, -int256(hype), limit), "");
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        if (d0 > 0 || d1 < 0) revert Slippage();
        uint256 spent = uint256(uint128(-d0));
        uint256 got = uint256(uint128(d1));
        if (spent > hype) revert Slippage();
        if (spent > 0) manager.settle{value: spent}();
        if (got > 0) manager.take(token, to, got);
        return abi.encode(spent);
    }

    // ── prices ──────────────────────────────────────────────────────────────
    function _sqrtPrice(address token, Coin storage c) private view returns (uint160 sp) {
        if (c.kind == 1) (sp,,,,,,) = IV3PoolH(c.pool).slot0();
        else sp = uint160(uint256(manager.extsload(_v4Slot(token, c))));
    }

    function _v4Slot(address token, Coin storage c) private view returns (bytes32) {
        bytes32 id = keccak256(abi.encode(address(0), token, c.fee, c.tickSpacing, c.hooks));
        return keccak256(abi.encode(id, POOLS_SLOT));
    }

    function _spot(address token, Coin storage c) private view returns (uint256) {
        uint256 sp = _sqrtPrice(token, c);
        if (sp == 0) return 0;
        // the token is the pool's currency1 when it's v4, or when it sorts after WHYPE in v3
        bool tokenIsOne = c.kind == 2 || token > whype;
        return tokenIsOne
            ? Math.mulDiv(Math.mulDiv(1e18, 1 << 96, sp), 1 << 96, sp)
            : Math.mulDiv(Math.mulDiv(sp, sp, 1 << 96), 1e18, 1 << 96);
    }

    /// @notice The pool's price right now: HYPE wei per token base unit, scaled by 1e18 (so HYPE per whole token for
    ///         an 18-decimal token).
    function spotPrice(address token) external view settled returns (uint256) { return _spot(token, _known(token)); }

    function _snap(address token, Coin storage c) private returns (bool) {
        if (c.snaps > 0 && block.timestamp < c.lastSnap + SNAP_INTERVAL) return false;
        uint256 p = _spot(token, c);
        if (c.snaps > 0) {
            uint256 last = c.prices[(c.snapIdx + SNAPS - 1) % SNAPS];
            uint256 hi = last + (last * MAX_SNAP_MOVE_BPS) / BPS + 1;
            uint256 lo = last - (last * MAX_SNAP_MOVE_BPS) / BPS;
            if (p > hi) p = hi;
            else if (p < lo) p = lo;
        }
        c.prices[c.snapIdx] = p;
        c.depths[c.snapIdx] = _depth(token, c);
        c.snapIdx = uint8((c.snapIdx + 1) % SNAPS);
        if (c.snaps < SNAPS) c.snaps += 1;
        c.lastSnap = uint64(block.timestamp);
        emit Snapshot(token, p);
        return true;
    }

    /// @notice Records the pool price, at most once an hour. Anyone can call it (Latch's runner does).
    function poke(address token) external nonReentrant {
        if (!_snap(token, _known(token))) revert TooSoon();
    }

    function _sorted(Coin storage c) private view returns (uint256[] memory a) {
        uint256 n = c.snaps;
        a = new uint256[](n);
        for (uint256 i; i < n; ++i) a[i] = c.prices[i];
        for (uint256 i = 1; i < n; ++i) { uint256 x = a[i]; uint256 j = i; while (j > 0 && a[j - 1] > x) { a[j] = a[j - 1]; --j; } a[j] = x; }
    }

    /// @dev The lower median of the recorded snapshots (0 with fewer than three).
    function _median(Coin storage c) private view returns (uint256) {
        if (c.snaps < 3) return 0;
        uint256[] memory a = _sorted(c);
        return a[(a.length - 1) / 2];
    }

    /// @notice The price new loans are sized with: the lowest of the last six hourly snapshots and the price right
    ///         now. Zero until six snapshots exist.
    function slowPrice(address token) external view settled returns (uint256 p) {
        Coin storage c = _known(token);
        if (c.snaps < SNAPS) return 0;
        p = _spot(token, c);
        for (uint256 i; i < SNAPS; ++i) if (c.prices[i] < p) p = c.prices[i];
    }

    /// @notice The price loan health is judged with: the median of the last six hourly snapshots (no price from the
    ///         current moment), so a single transaction can't make a loan liquidatable. Zero until six exist.
    function liqPrice(address token) external view settled returns (uint256) {
        Coin storage c = _known(token);
        return c.snaps < SNAPS ? 0 : _median(c);
    }

    /// @notice The highest of the recorded snapshots (where liquidation auctions start).
    function highPrice(address token) external view settled returns (uint256 p) {
        Coin storage c = _known(token);
        for (uint256 i; i < c.snaps; ++i) if (c.prices[i] > p) p = c.prices[i];
    }

    /// @notice HYPE on the HYPE side of the token's pool's active liquidity. Lender loans for a token are capped at a
    ///         share of this.
    ///         It's the lowest of now and the depths recorded with the last six snapshots, so it can't be pumped for
    ///         one transaction.
    function depthHype(address token) external view settled returns (uint256 d) {
        Coin storage c = _known(token);
        d = _depth(token, c);
        for (uint256 i; i < c.snaps; ++i) if (c.depths[i] < d) d = c.depths[i];
    }

    /// @dev The HYPE side of the pool's active liquidity at the current price (out-of-range positions and stray
    ///      balances don't count): L × 2^96 / √P when HYPE is the pool's first currency, L × √P / 2^96 when second.
    function _depth(address token, Coin storage c) private view returns (uint256) {
        uint256 sp = _sqrtPrice(token, c);
        if (sp == 0) return 0;
        if (c.kind == 1) {
            uint256 l = IV3PoolH(c.pool).liquidity();
            return whype < token ? Math.mulDiv(l, 1 << 96, sp) : Math.mulDiv(l, sp, 1 << 96);
        }
        uint256 liq = uint128(uint256(manager.extsload(bytes32(uint256(_v4Slot(token, c)) + 3))));
        return Math.mulDiv(liq, 1 << 96, sp);
    }

    // ── Rising Floor ────────────────────────────────────────────────────────
    /// @notice Supply that can claim the floor: everything minted, minus what sits at the burn and zero addresses.
    function floorSupply(address token) public view returns (uint256 s) {
        s = IERC20(token).totalSupply();
        uint256 out = IERC20(token).balanceOf(DEAD) + _balanceOfZero(token);
        s = s > out ? s - out : 0;
    }

    function _balanceOfZero(address token) private view returns (uint256) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSelector(IERC20.balanceOf.selector, address(0)));
        return ok && r.length >= 32 ? abi.decode(r, (uint256)) : 0;
    }

    function _supplyOk(address token, Coin storage c) private view returns (bool) { return IERC20(token).totalSupply() <= c.supplyCap; }

    /// @notice The floor per token (HYPE wei per base unit, 1e18): floor treasury (including what it has lent) ÷ floor
    ///         supply. Zero if the token's supply has grown since it was connected.
    function floorPrice(address token) external view settled returns (uint256) {
        Coin storage c = _known(token);
        uint256 s = floorSupply(token);
        return s == 0 || !_supplyOk(token, c) ? 0 : Math.mulDiv(c.floor + c.floorLent, 1e18, s);
    }

    /// @notice Redeems `amount` tokens for their share of the floor, paid in HYPE. The tokens go to the burn address,
    ///         so every remaining token's floor stays the same and keeps rising with deposits. Approve the hub first.
    function redeem(address token, uint256 amount, uint256 minOut) external nonReentrant returns (uint256 out) {
        Coin storage c = _known(token);
        if (amount == 0) revert BadAmount();
        if (!_supplyOk(token, c)) revert SupplyGrew();
        uint256 s = floorSupply(token);
        uint256 deadBefore = IERC20(token).balanceOf(DEAD);
        IERC20(token).safeTransferFrom(msg.sender, DEAD, amount);
        uint256 got = IERC20(token).balanceOf(DEAD) - deadBefore; // fee-on-transfer tokens count what arrived
        out = Math.mulDiv(c.floor + c.floorLent, got, s);
        if (out > c.floor) revert NothingToDo(); // the rest of the floor is out on loan; try a smaller amount
        if (out < minOut || out == 0) revert Slippage();
        c.floor -= out;
        c.burned += got;
        emit Redeemed(token, msg.sender, got, out);
        _pay(msg.sender, out);
    }

    /// @notice LatchLocks borrows from the floor against locked tokens (never more than half the floor in total).
    function floorLend(address token, uint256 amount, address to) external nonReentrant {
        if (msg.sender != locks) revert NotAllowed();
        Coin storage c = _known(token);
        if (!_supplyOk(token, c)) revert SupplyGrew();
        if (amount == 0 || (c.floorLent + amount) * BPS > (c.floor + c.floorLent) * FLOOR_LEND_BPS) revert BadAmount();
        c.floor -= amount;
        c.floorLent += amount;
        emit FloorLent(token, to, amount);
        _pay(to, amount);
    }

    /// @notice LatchLocks repays floor principal; anything sent above it (the loan fee) raises the floor.
    function floorRepay(address token, uint256 principal) external payable nonReentrant {
        if (msg.sender != locks) revert NotAllowed();
        Coin storage c = _known(token);
        if (principal > c.floorLent || msg.value < principal) revert BadAmount();
        c.floorLent -= principal;
        c.floor += msg.value;
        emit FloorRepaid(token, principal, msg.value - principal);
    }

    /// @notice LatchLocks settles an unpaid floor loan with the locked tokens: it has sent `tokensBurned` to the burn
    ///         address, worth at least `principal` at the floor price, so the floor per token doesn't fall.
    function floorSettle(address token, uint256 principal, uint256 tokensBurned) external nonReentrant {
        if (msg.sender != locks) revert NotAllowed();
        Coin storage c = _known(token);
        if (principal > c.floorLent) revert BadAmount();
        c.floorLent -= principal;
        c.burned += tokensBurned;
        emit FloorSettled(token, principal, tokensBurned);
    }

    // ── helpers and views ───────────────────────────────────────────────────
    function _known(address token) private view returns (Coin storage c) {
        c = _coins[token];
        if (c.kind == 0) revert NotImported();
    }

    function _pay(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert PayFailed();
    }

    function isImported(address token) external view returns (bool) { return _coins[token].kind != 0; }
    function stewardOf(address token) external view returns (address) { return _coins[token].steward; }
    function tokenCount() external view returns (uint256) { return tokens.length; }

    /// @notice Everything about a connected token in one read.
    function coin(address token) external view returns (Coin memory) { return _coins[token]; }
}
