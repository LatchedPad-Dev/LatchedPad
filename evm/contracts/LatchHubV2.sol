// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IWHYPE2 {
    function deposit() external payable;
    function withdraw(uint256) external;
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IV3Factory2 { function getPool(address a, address b, uint24 fee) external view returns (address); }

interface IV3Pool2 {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function liquidity() external view returns (uint128);
    function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16, uint8, bool);
    function observations(uint256 i) external view returns (uint32 blockTimestamp, int56 tickCumulative, uint160, bool initialized);
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory tickCumulatives, uint160[] memory);
    function increaseObservationCardinalityNext(uint16 next) external;
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data) external returns (int256, int256);
}

interface IPoolManager2 {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32);
}

/// @dev What the Hub reads from a Latch launcher (v4, v5 and v6 have these) and from the coins it launched.
interface ILauncher2 {
    function curves(address token) external view returns (address creator, address quote, uint256 virtualQuote, uint256 quoteReserve, uint256 tokenReserve);
    function priceE18(address token) external view returns (uint256);
    function tokensForQuote(address token, uint256 quoteIn) external view returns (uint256);
    function quoteBuy(address token, uint256 tokensOut) external view returns (uint256 cost, uint256 fee);
    function buy(address token, uint256 tokensOut, uint256 maxIn, uint256 deadline) external payable;
}

interface ILaunched2 { function pad() external view returns (address); function pool() external view returns (address); }
interface ILocks2 { function notifyReward(address token) external payable; function totalWeight(address token) external view returns (uint256); }
interface IAlliances2 { function activeOf(address token) external view returns (uint256); function fund(address token) external payable; }

/// @title LatchHubV2: connects live tokens on Elysium to Latch's post-launch features
/// @notice The second Hub. What changed from the first (audits/25 points 1 and 2):
///         - Prices. A token on a Uniswap v3 pool is recorded at the pool's own time-weighted average over the last
///           30 minutes (or as long as the pool's history goes back, at least 5 minutes), so a swap in the same
///           block as a snapshot counts for nothing. Uniswap v4 pools have no such average and are recorded at their
///           price; a v6 vaults-only coin trades only on its launcher's curve and is recorded at the curve's price,
///           only once the curve has been quiet for 5 minutes. Every snapshot is within 10% above or 5% below the
///           one before.
///         - Connecting. A coin launched on Latch's v6 launcher and paired with HYPE can be connected by anyone, but
///           only with its own launch pool (or, for a vaults-only coin, its curve): nobody picks a pool for it, and it
///           can't be moved. Coins of the v4 and v5 launchers exempt the first Hub's contracts, not these, so they stay
///           on the first Hub. Any other token (and a v6 coin paired with something other than HYPE) can be connected
///           only by its recorded creator (creator() or owner()), with a pool the creator chooses.
///         - v6 vaults-only coins. Their buybacks buy on the launcher's curve, each buy spending at most 0.5% of the
///           curve's depth (about a 1% price move), and only vaults (and Latch's contracts) can hold their locks.
///         - No lender loans. LatchLocksV2 lends only from a token's Rising Floor, which is priced by the floor and
///           never liquidated, so no loan depends on a market price.
///         Every connected token has a vault that takes HYPE deposits and splits them between holder rewards for
///         locked positions, hourly buybacks (burned), its Rising Floor and its alliance, as in the first Hub.
///         No owner, no admin, nothing can change after deploy.
contract LatchHubV2 {
    using SafeERC20 for IERC20;

    struct Coin {
        uint8 kind; // 0 = not connected, 1 = Uniswap v3 token/WHYPE, 2 = Uniswap v4 native/token, 3 = a launcher's curve
        address pool; // v3 pool; v4: the PoolManager; curve: the launcher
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
        uint256[6] depths; // the HYPE depth at each snapshot
    }

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant BPS = 10_000;
    uint256 public constant SNAPS = 6;
    uint256 public constant SNAP_INTERVAL = 1 hours;
    uint256 public constant MAX_SNAP_MOVE_BPS = 1_000; // a snapshot is at most 10% above the one before...
    uint256 public constant MAX_SNAP_DROP_BPS = 500; // ...and at most 5% below it
    uint256 public constant CURVE_QUIET = 5 minutes; // a curve's price is recorded only after it has been quiet this long
    uint32 public constant TWAP_WINDOW = 30 minutes;
    uint32 public constant MIN_TWAP = 5 minutes; // a v3 pool with less history than this gets no snapshot yet
    uint16 public constant OBSERVATIONS = 48; // the price history slots connecting asks a v3 pool to keep
    uint256 public constant MOVE_COOLDOWN = 7 days;
    uint256 public constant MOVE_BAND_BPS = 500; // a new pool must trade within 5% of the recent median
    uint256 public constant BUY_INTERVAL = 1 hours;
    uint256 public constant BUY_BPS = 2_500; // each buyback spends up to 25% of the pot...
    uint256 public constant MIN_BUY = 0.001 ether; // ...but at least this much (or all of a smaller pot)
    uint256 public constant MAX_SQRT_MOVE_BPS = 50; // one pool buy moves the price at most about 1%
    uint256 public constant MAX_CURVE_BUY_BPS = 50; // one curve buy spends at most 0.5% of the curve's depth (about 1%)
    uint256 public constant BAND_BPS = 300; // buys only while the price is within 3% of the recent median
    uint256 public constant MIN_OUT_BPS = 9_000; // and must return at least 90% of what that price promises (after fees)
    uint256 public constant TIP_BPS = 50; // 0.5% of what was spent, to whoever triggers a buyback
    uint256 public constant FLOOR_LEND_BPS = 5_000; // the floor lends out at most half of itself
    uint256 private constant VAULTS_ONLY = 1 << 7; // LatchTokenV6's claim flag
    uint24 private constant DYNAMIC_FEE = 0x800000;
    uint160 private constant MIN_SQRT = 4_295_128_740;
    uint160 private constant MAX_SQRT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;
    bytes32 private constant POOLS_SLOT = bytes32(uint256(6)); // v4 PoolManager's pools mapping

    address public immutable whype;
    IV3Factory2 public immutable v3Factory;
    IPoolManager2 public immutable manager;
    address public immutable trustedHook; // Montra's v4 hook; any other hook is refused
    address public immutable locks;
    address public immutable alliances;
    address public immutable padV4;
    address public immutable padV5;
    address public immutable padV6;

    mapping(address token => Coin) private _coins;
    address[] public tokens;
    address private _swapPool; // v3 pool allowed to call back during a swap
    uint256 private _lock = 1;
    uint256 private _depthBefore;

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
    event HeldBurned(address indexed token, uint256 tokens);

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

    /// @param locks_ and alliances_ are the addresses LatchLocksV2 and LatchAlliancesV2 will be deployed at, and
    ///        padV6_ the v6 launcher's (the deploy script computes them from the deployer's nonce and checks them).
    constructor(address whype_, address v3Factory_, address manager_, address trustedHook_, address locks_, address alliances_, address padV4_, address padV5_, address padV6_) {
        require(whype_ != address(0) && v3Factory_ != address(0) && manager_ != address(0) && locks_ != address(0) && alliances_ != address(0)
            && padV4_ != address(0) && padV5_ != address(0) && padV6_ != address(0), "params");
        whype = whype_;
        v3Factory = IV3Factory2(v3Factory_);
        manager = IPoolManager2(manager_);
        trustedHook = trustedHook_;
        locks = locks_;
        alliances = alliances_;
        padV4 = padV4_;
        padV5 = padV5_;
        padV6 = padV6_;
    }

    receive() external payable {
        if (msg.sender != whype && msg.sender != address(manager) && msg.sender != padV6) revert PayFailed();
    }

    // ── connecting ──────────────────────────────────────────────────────────
    /// @notice Connects a coin launched on Latch's v6 launcher with its own launch pool against WHYPE, or, for a
    ///         vaults-only coin, with its curve. Anyone can (Latchers do it for their coins), once. A coin paired with
    ///         something other than HYPE has no HYPE launch pool: its creator connects it with connectV3.
    function connect(address token) external nonReentrant {
        Coin storage c = _start(token);
        (address pad, address quote) = _latch(token);
        if (pad == address(0)) revert NotAllowed();
        if (_vaultsOnly(token)) {
            if (quote != whype) revert BadPool();
            c.kind = 3;
            c.pool = pad;
        } else {
            _setV3(token, c, ILaunched2(token).pool());
        }
        _finish(token, c);
    }

    /// @notice Connects `token` with a Uniswap v3 pool against WHYPE (any fee tier the factory lists). Only the
    ///         token's recorded creator (creator() or owner()) can, once. A Latch coin paired with HYPE can't: it is
    ///         connected with its own launch pool (connect).
    function connectV3(address token, address pool) external nonReentrant {
        Coin storage c = _start(token);
        _creatorOnly(token, c);
        _setV3(token, c, pool);
        _finish(token, c);
    }

    /// @notice Connects `token` with its Uniswap v4 pool against native HYPE (currency0 = HYPE, currency1 = token):
    ///         a pool with no hook and a fixed fee, or a pool on Montra's hook. Only the token's recorded creator can.
    function connectV4(address token, uint24 fee, int24 tickSpacing, address hooks) external nonReentrant {
        Coin storage c = _start(token);
        _creatorOnly(token, c);
        _setV4(token, c, fee, tickSpacing, hooks);
        _finish(token, c);
    }

    /// @notice The steward of a token the creator connected (not a Latch coin) moves it to a deeper HYPE pool on
    ///         Uniswap v3. The new pool must have more HYPE in its active liquidity than the current one and trade
    ///         within 5% of the recent median price, at most once a week; the price history carries on. A token without
    ///         a steward, a Latch coin, or a coin on its curve keeps its market.
    function movePoolV3(address token, address pool) external nonReentrant {
        Coin storage c = _movable(token);
        _setV3(token, c, pool);
        _afterMove(token, c);
    }

    function _creatorOnly(address token, Coin storage c) private view {
        if (c.steward == address(0) || msg.sender != c.steward) revert NotAllowed();
        (address pad, address quote) = _latch(token);
        // a Latch coin paired with HYPE connects with its own launch pool; a vaults-only coin trades only on its curve
        if (pad != address(0) && (quote == whype || _vaultsOnly(token))) revert NotAllowed();
    }

    /// @dev For a coin launched on Latch's v4, v5 or v6 launcher: that launcher and the coin's quote; (0, 0) for any
    ///      other token. Reverts for a Latch coin that doesn't exempt this Hub, LatchLocksV2 and LatchAlliancesV2
    ///      (v4 and v5 coins exempt the first Hub's contracts): its rules would refuse this Hub's buys, burns and locks.
    function _latch(address token) private view returns (address pad, address quote) {
        pad = _padOf(token);
        if (pad == address(0) || (pad != padV4 && pad != padV5 && pad != padV6)) return (address(0), address(0));
        address creator;
        (creator, quote,,,) = ILauncher2(pad).curves(token);
        if (creator == address(0)) return (address(0), address(0)); // not launched there
        if (!_exempts(token, address(this)) || !_exempts(token, locks) || !_exempts(token, alliances)) revert NotAllowed();
    }

    function _exempts(address token, address a) private view returns (bool) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSignature("exempt(address)", a));
        return ok && r.length >= 32 && abi.decode(r, (uint256)) != 0;
    }

    function _setV3(address token, Coin storage c, address pool) private {
        if (token == address(0) || token == whype || pool.code.length == 0) revert BadPool();
        (address t0, address t1) = token < whype ? (token, whype) : (whype, token);
        if (IV3Pool2(pool).token0() != t0 || IV3Pool2(pool).token1() != t1 || v3Factory.getPool(t0, t1, IV3Pool2(pool).fee()) != pool) revert BadPool();
        c.kind = 1;
        c.pool = pool;
        (c.fee, c.tickSpacing, c.hooks) = (0, 0, address(0));
        // keep enough price history for the 30-minute average (the caller pays for the slots, once per pool)
        try IV3Pool2(pool).increaseObservationCardinalityNext(OBSERVATIONS) {} catch {}
    }

    function _setV4(address token, Coin storage c, uint24 fee, int24 tickSpacing, address hooks) private {
        if (token == address(0) || token.code.length == 0) revert BadPool();
        if (hooks == address(0) ? fee & DYNAMIC_FEE != 0 : (hooks != trustedHook || trustedHook == address(0))) revert BadPool();
        c.kind = 2;
        c.pool = address(manager);
        (c.fee, c.tickSpacing, c.hooks) = (fee, tickSpacing, hooks);
    }

    function _movable(address token) private returns (Coin storage c) {
        c = _known(token);
        if (c.steward == address(0) || msg.sender != c.steward || c.kind == 3) revert NotAllowed();
        (address pad,) = _latch(token);
        if (pad != address(0)) revert NotAllowed(); // a Latch coin keeps its launch market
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
        if (_spot(token, c) == 0) revert BadPool();
        c.supplyCap = IERC20(token).totalSupply();
        c.imported = uint64(block.timestamp);
        tokens.push(token);
        _snap(token, c); // the first snapshot, if a price is ready (a v3 pool may need a few minutes of history)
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

    function _padOf(address token) private view returns (address) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSelector(ILaunched2.pad.selector));
        return ok && r.length >= 32 ? abi.decode(r, (address)) : address(0);
    }

    /// @dev The first word of a v6 coin's claims() is its flags (other tokens have no claims() and aren't).
    function _vaultsOnly(address token) private view returns (bool) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSignature("claims()"));
        return ok && r.length >= 32 && abi.decode(r, (uint256)) & VAULTS_ONLY != 0;
    }

    /// @notice The steward can hand stewardship to another address (a vault, a multisig, a new wallet).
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
        if (toRewards > 0 && ILocks2(locks).totalWeight(token) == 0) { toFloor += toRewards; toRewards = 0; }
        if (toAlliance > 0 && IAlliances2(alliances).activeOf(token) == 0) { toBuyback += toAlliance; toAlliance = 0; }
        if (toFloor > 0 && !_supplyOk(token, c)) { toBuyback += toFloor; toFloor = 0; } // the floor is closed
        c.deposited += v;
        c.floor += toFloor;
        c.buybackPot += toBuyback;
        if (toRewards > 0) ILocks2(locks).notifyReward{value: toRewards}(token);
        if (toAlliance > 0) IAlliances2(alliances).fund{value: toAlliance}(token);
        emit Deposited(token, msg.sender, v, toRewards, toBuyback, toFloor, toAlliance);
    }

    /// @notice Adds HYPE straight to `token`'s floor (LatchLocksV2 sends rewards here while nothing is locked; anyone can).
    function fundFloor(address token) external payable nonReentrant {
        Coin storage c = _known(token);
        if (_supplyOk(token, c)) c.floor += msg.value;
        else c.buybackPot += msg.value; // the floor is closed: buybacks instead
        emit FloorFunded(token, msg.sender, msg.value);
    }

    // ── buybacks ────────────────────────────────────────────────────────────
    /// @notice What the next buyback could spend from the pot and whether it may run now (hourly, with at least three
    ///         hourly prices recorded, while the market trades within 3% of their median).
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

    /// @notice Anyone can call it once an hour (Latchers do): buys the token with up to a quarter of the buyback pot
    ///         and burns it. What the price limits leave unspent stays in the pot. The caller gets 0.5% of what was spent.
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
        if (got > 0) { c.boughtHype += spent; c.boughtTokens += got; }
        uint256 burned = _burnOrHold(token, c, got);
        _snap(token, c);
        emit BoughtBack(token, msg.sender, spent, got, burned, tip);
        _pay(msg.sender, tip);
    }

    /// @notice A guarded buy anyone can use (LatchAlliancesV2 does): spends up to msg.value of HYPE on `token` under
    ///         the same price rules as buybacks, sends what it bought to `to` and refunds the rest. Spends nothing (and
    ///         refunds everything) while the market trades outside its band. A vaults-only coin is bought on its curve
    ///         by this Hub, which the coin's buy rules don't see, so it goes only to LatchAlliancesV2.
    function buyFor(address token, address to) external payable nonReentrant returns (uint256 got) {
        Coin storage c = _known(token);
        if (msg.value == 0 || to == address(0)) revert BadAmount();
        if (c.kind == 3 && to != alliances) revert NotAllowed();
        uint256 spent;
        if (_inBand(token, c)) (spent, got) = _buy(token, c, msg.value, to);
        _pay(msg.sender, msg.value - spent);
    }

    /// @notice Tries again to burn what buybacks bought but couldn't burn (the token refused the transfer then, during a
    ///         lock-up or outside trading hours). Anyone can.
    function burnHeld(address token) external nonReentrant {
        Coin storage c = _known(token);
        uint256 h = c.held;
        c.held = 0;
        if (_burnOrHold(token, c, h) == 0) revert NothingToDo();
        emit HeldBurned(token, h);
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
        if (c.kind == 3) {
            (spent, got) = _buyCurve(token, c.pool, hype);
            if (to != address(this) && got > 0) IERC20(token).safeTransfer(to, got);
        } else {
            uint256 before = IERC20(token).balanceOf(to);
            if (c.kind == 1) spent = _buyV3(token, c.pool, hype, to);
            else {
                uint160 limit = uint160((uint256(_sqrtPrice(token, c)) * (BPS - MAX_SQRT_MOVE_BPS)) / BPS); // HYPE in: price falls
                if (limit <= MIN_SQRT) limit = MIN_SQRT + 1;
                spent = abi.decode(manager.unlock(abi.encode(token, hype, limit, to)), (uint256));
            }
            got = IERC20(token).balanceOf(to) - before;
        }
        // what came back must be worth at least 90% of what was paid at the recent median price (a market that keeps
        // the HYPE, or a launch's sniper fee, fails this)
        if (Math.mulDiv(got, ref, 1e18) * BPS < spent * MIN_OUT_BPS) revert Slippage();
    }

    function _buyV3(address token, address pool, uint256 hype, address to) private returns (uint256 spent) {
        bool zeroForOne = whype < token; // paying WHYPE
        (uint160 sp,,,,,,) = IV3Pool2(pool).slot0();
        uint160 limit = zeroForOne
            ? uint160((uint256(sp) * (BPS - MAX_SQRT_MOVE_BPS)) / BPS)
            : uint160(Math.min((uint256(sp) * (BPS + MAX_SQRT_MOVE_BPS)) / BPS, MAX_SQRT - 1));
        if (limit <= MIN_SQRT) limit = MIN_SQRT + 1;
        IWHYPE2(whype).deposit{value: hype}();
        _swapPool = pool;
        (int256 a0, int256 a1) = IV3Pool2(pool).swap(to, zeroForOne, int256(hype), limit, "");
        _swapPool = address(0);
        int256 paid = zeroForOne ? a0 : a1;
        spent = paid > 0 ? uint256(paid) : 0;
        if (spent > hype) revert Slippage();
        if (hype > spent) IWHYPE2(whype).withdraw(hype - spent);
    }

    /// @dev Buys on the launcher's curve, for this Hub, spending at most `hype` and at most 0.5% of the curve's depth
    ///      (virtual plus real HYPE), which moves a constant-product curve's price about 1%.
    function _buyCurve(address token, address pad, uint256 hype) private returns (uint256 spent, uint256 got) {
        (,, uint256 vq, uint256 qr,) = ILauncher2(pad).curves(token);
        uint256 budget = Math.min(hype, ((vq + qr) * MAX_CURVE_BUY_BPS) / BPS);
        uint256 out = ILauncher2(pad).tokensForQuote(token, budget);
        if (out == 0) return (0, 0);
        (uint256 cost, uint256 fee) = ILauncher2(pad).quoteBuy(token, out);
        if (cost + fee > budget) { // rounding: ask for slightly less
            out = (out * 999) / 1000;
            if (out == 0) return (0, 0);
            (cost, fee) = ILauncher2(pad).quoteBuy(token, out);
            if (cost + fee > budget) return (0, 0);
        }
        spent = cost + fee;
        uint256 before = IERC20(token).balanceOf(address(this));
        ILauncher2(pad).buy{value: spent}(token, out, spent, block.timestamp);
        got = IERC20(token).balanceOf(address(this)) - before;
    }

    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata) external {
        if (msg.sender != _swapPool || _swapPool == address(0)) revert BadPool();
        uint256 owe = amount0 > 0 ? uint256(amount0) : uint256(amount1);
        if (!IWHYPE2(whype).transfer(msg.sender, owe)) revert PayFailed();
    }

    /// @dev The v4 PoolManager calls back here inside `unlock`: swap HYPE for the token, pay, take.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || _lock != 2) revert BadPool();
        (address token, uint256 hype, uint160 limit, address to) = abi.decode(data, (address, uint256, uint160, address));
        Coin storage c = _coins[token];
        IPoolManager2.PoolKey memory key = IPoolManager2.PoolKey(address(0), token, c.fee, c.tickSpacing, c.hooks);
        int256 delta = manager.swap(key, IPoolManager2.SwapParams(true, -int256(hype), limit), "");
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
        if (c.kind == 1) (sp,,,,,,) = IV3Pool2(c.pool).slot0();
        else sp = uint160(uint256(manager.extsload(_v4Slot(token, c))));
    }

    function _v4Slot(address token, Coin storage c) private view returns (bytes32) {
        bytes32 id = keccak256(abi.encode(address(0), token, c.fee, c.tickSpacing, c.hooks));
        return keccak256(abi.encode(id, POOLS_SLOT));
    }

    /// @dev HYPE wei per token base unit, scaled by 1e18, from a pool's square-root price.
    function _fromSqrt(address token, Coin storage c, uint256 sp) private view returns (uint256) {
        if (sp == 0) return 0;
        // the token is the pool's currency1 when it's v4, or when it sorts after WHYPE in v3
        bool tokenIsOne = c.kind == 2 || token > whype;
        return tokenIsOne
            ? Math.mulDiv(Math.mulDiv(1e18, 1 << 96, sp), 1 << 96, sp)
            : Math.mulDiv(Math.mulDiv(sp, sp, 1 << 96), 1e18, 1 << 96);
    }

    function _spot(address token, Coin storage c) private view returns (uint256) {
        if (c.kind == 3) return ILauncher2(c.pool).priceE18(token);
        return _fromSqrt(token, c, _sqrtPrice(token, c));
    }

    /// @notice The market's price right now: HYPE wei per token base unit, scaled by 1e18 (so HYPE per whole token for
    ///         an 18-decimal token).
    function spotPrice(address token) external view settled returns (uint256) { return _spot(token, _known(token)); }

    /// @notice The price the next snapshot would record before its limit (10% up, 5% down): a v3 pool's time-weighted
    ///         average (0 while it has less than 5 minutes of history), a v4 pool's price, or the curve's price (0 until
    ///         the curve has been quiet for 5 minutes).
    function snapPrice(address token) external view settled returns (uint256) { return _snapPrice(token, _known(token)); }

    function _snapPrice(address token, Coin storage c) private view returns (uint256) {
        if (c.kind == 1) return _twap(token, c);
        if (c.kind == 3) {
            (bool ok, bytes memory r) = c.pool.staticcall(abi.encodeWithSignature("curve(address)", token));
            if (!ok || r.length < 256 || abi.decode(_word(r, 7), (uint256)) + CURVE_QUIET > block.timestamp) return 0; // lastTradeTime
        }
        return _spot(token, c);
    }

    function _word(bytes memory r, uint256 i) private pure returns (bytes memory w) {
        w = new bytes(32);
        assembly ("memory-safe") { mstore(add(w, 32), mload(add(r, add(32, mul(i, 32))))) }
    }

    /// @dev The pool's time-weighted average price over the last 30 minutes, or over all of its recorded history if
    ///      that's shorter (at least 5 minutes, else 0). A swap in this block weighs nothing in it.
    function _twap(address token, Coin storage c) private view returns (uint256) {
        IV3Pool2 p = IV3Pool2(c.pool);
        (,, uint16 idx, uint16 card,,,) = p.slot0();
        if (card == 0) return 0;
        (uint32 oldest,,, bool init) = p.observations((uint256(idx) + 1) % card);
        if (!init) (oldest,,,) = p.observations(0);
        uint256 age = block.timestamp - oldest;
        uint32 win = age < TWAP_WINDOW ? uint32(age) : TWAP_WINDOW;
        if (win < MIN_TWAP) return 0;
        uint32[] memory ago = new uint32[](2);
        ago[0] = win;
        try p.observe(ago) returns (int56[] memory cum, uint160[] memory) {
            int56 d = cum[1] - cum[0];
            int56 w = int56(uint56(win));
            int24 t = int24(d / w);
            if (d < 0 && d % w != 0) t--;
            return _fromSqrt(token, c, _sqrtAtTick(t));
        } catch {
            return 0;
        }
    }

    /// @dev sqrt(1.0001^tick) as a Q64.96: a product of sqrt(1.0001)^-(2^i) over the bits of |tick| in Q128.128,
    ///      inverted for positive ticks.
    function _sqrtAtTick(int24 tick) private pure returns (uint160) {
        uint256 a = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
        if (a > 887_272) revert BadPool();
        uint256 r = a & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 1 << 128;
        if (a & 0x2 != 0) r = (r * 0xfff97272373d413259a46990580e2139) >> 128;
        if (a & 0x4 != 0) r = (r * 0xfff2e50f5f656932ef12357cf3c7fdcb) >> 128;
        if (a & 0x8 != 0) r = (r * 0xffe5caca7e10e4e61c3624eaa0941ccf) >> 128;
        if (a & 0x10 != 0) r = (r * 0xffcb9843d60f6159c9db58835c926643) >> 128;
        if (a & 0x20 != 0) r = (r * 0xff973b41fa98c081472e6896dfb254bf) >> 128;
        if (a & 0x40 != 0) r = (r * 0xff2ea16466c96a3843ec78b326b52860) >> 128;
        if (a & 0x80 != 0) r = (r * 0xfe5dee046a99a2a811c461f1969c3052) >> 128;
        if (a & 0x100 != 0) r = (r * 0xfcbe86c7900a88aedcffc83b479aa3a3) >> 128;
        if (a & 0x200 != 0) r = (r * 0xf987a7253ac413176f2b074cf7815e53) >> 128;
        if (a & 0x400 != 0) r = (r * 0xf3392b0822b70005940c7a398e4b70f2) >> 128;
        if (a & 0x800 != 0) r = (r * 0xe7159475a2c29b7443b29c7fa6e889d8) >> 128;
        if (a & 0x1000 != 0) r = (r * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
        if (a & 0x2000 != 0) r = (r * 0xa9f746462d870fdf8a65dc1f90e061e4) >> 128;
        if (a & 0x4000 != 0) r = (r * 0x70d869a156d2a1b890bb3df62baf32f6) >> 128;
        if (a & 0x8000 != 0) r = (r * 0x31be135f97d08fd981231505542fcfa5) >> 128;
        if (a & 0x10000 != 0) r = (r * 0x9aa508b5b7a84e1c677de54f3e99bc8) >> 128;
        if (a & 0x20000 != 0) r = (r * 0x5d6af8dedb81196699c329225ee604) >> 128;
        if (a & 0x40000 != 0) r = (r * 0x2216e584f5fa1ea926041bedfe97) >> 128;
        if (a & 0x80000 != 0) r = (r * 0x48a170391f7dc42444e8fa2) >> 128;
        if (tick > 0) r = type(uint256).max / r;
        return uint160((r >> 32) + (r % (1 << 32) == 0 ? 0 : 1));
    }

    function _snap(address token, Coin storage c) private returns (bool) {
        if (c.snaps > 0 && block.timestamp < c.lastSnap + SNAP_INTERVAL) return false;
        uint256 p = _snapPrice(token, c);
        if (p == 0) return false;
        if (c.snaps > 0) {
            uint256 last = c.prices[(c.snapIdx + SNAPS - 1) % SNAPS];
            uint256 hi = last + (last * MAX_SNAP_MOVE_BPS) / BPS + 1;
            uint256 lo = last - (last * MAX_SNAP_DROP_BPS) / BPS;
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

    /// @notice Records the price, at most once an hour. Anyone can call it (Latchers do). Reverts with TooSoon when
    ///         no snapshot is due or no price is ready (see snapPrice).
    function poke(address token) external nonReentrant {
        if (!_snap(token, _known(token))) revert TooSoon();
    }

    function _median(Coin storage c) private view returns (uint256) {
        uint256 n = c.snaps;
        if (n < 3) return 0;
        uint256[] memory a = new uint256[](n);
        for (uint256 i; i < n; ++i) a[i] = c.prices[i];
        for (uint256 i = 1; i < n; ++i) { uint256 x = a[i]; uint256 j = i; while (j > 0 && a[j - 1] > x) { a[j] = a[j - 1]; --j; } a[j] = x; }
        return a[(n - 1) / 2];
    }

    /// @notice The lower median of the recorded hourly snapshots (0 with fewer than three): buybacks run only within
    ///         3% of it.
    function medianPrice(address token) external view settled returns (uint256) { return _median(_known(token)); }

    /// @notice HYPE on the HYPE side of the token's market: the lowest of now and the depths recorded with the last
    ///         six snapshots, so it can't be pumped for one transaction.
    function depthHype(address token) external view settled returns (uint256 d) {
        Coin storage c = _known(token);
        d = _depth(token, c);
        for (uint256 i; i < c.snaps; ++i) if (c.depths[i] < d) d = c.depths[i];
    }

    /// @dev Pools: the HYPE side of the active liquidity at the current price (L × 2^96 / √P when HYPE is the pool's
    ///      first currency, L × √P / 2^96 when second). A curve: the real HYPE it holds.
    function _depth(address token, Coin storage c) private view returns (uint256) {
        if (c.kind == 3) {
            (,,, uint256 qr,) = ILauncher2(c.pool).curves(token);
            return qr;
        }
        uint256 sp = _sqrtPrice(token, c);
        if (sp == 0) return 0;
        if (c.kind == 1) {
            uint256 l = IV3Pool2(c.pool).liquidity();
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

    /// @notice Redeems `amount` tokens for their share of the floor, paid in HYPE to the caller. The tokens go to the
    ///         burn address, so every remaining token's floor stays the same and keeps rising with deposits. Approve
    ///         the Hub first (a vault v2 does both in its HUB_REDEEM action).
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

    /// @notice LatchLocksV2 borrows from the floor against locked tokens (never more than half the floor in total).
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

    /// @notice LatchLocksV2 repays floor principal; anything sent above it (the loan fee) raises the floor.
    function floorRepay(address token, uint256 principal) external payable nonReentrant {
        if (msg.sender != locks) revert NotAllowed();
        Coin storage c = _known(token);
        if (principal > c.floorLent || msg.value < principal) revert BadAmount();
        c.floorLent -= principal;
        c.floor += msg.value;
        emit FloorRepaid(token, principal, msg.value - principal);
    }

    /// @notice LatchLocksV2 settles an unpaid floor loan with the locked tokens: it has sent `tokensBurned` to the burn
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
