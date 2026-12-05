// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IPoolManagerB2 {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32);
}
interface IERC20B2 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}
interface ILocksB2 { function notifyReward(address token) external payable; }

/// @title LatchBuybackV2
/// @notice Latch's public buyback wallet, with no privileged role. Send it HYPE. Every 15 minutes anyone can run a buy:
///         it takes 15% of the HYPE held (at least 0.001 HYPE), spends half of that on LATCH from LATCH's Uniswap v4
///         pool (native HYPE / LATCH), and sends the other half to LATCH lockers through LatchLocks.notifyReward(LATCH),
///         weighted by lock. Every hour anyone can burn 25% of the LATCH it holds. Lockers never get more than half of
///         all the HYPE this contract has received, so the half meant for buying can't end up with them.
///         Over time half of the value goes to LATCH lockers and the LATCH bought with the other half is burned, the
///         same long-run split as LatchBuyback v1, whose holder share needed a distributor key to submit the list.
///         Nobody can take HYPE or LATCH out of here.
///         Price guard: a buy's limit sits 0.5% (sqrt) below the higher of the pool's price now and a reference price.
///         The reference comes from a window that the first `poke` opens: every poke in the window records the pool's
///         price and the reference is the highest one recorded, so a poke can raise it and never lower it. A buy may
///         use the window from REF_MIN_AGE to REF_MAX_AGE after it opened, once. A caller who pushes the price down
///         inside one transaction to poke low is overruled by any later poke at the fair price (the runner pokes once
///         in every window), and a buy below the limit reverts with nothing changed, so a swap placed before the buy
///         can only make that call fail. Pushing the reference up makes buys revert until the window closes; it costs
///         the pusher a round trip through the pool each window and moves no HYPE.
contract LatchBuybackV2 {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant BPS = 10_000;
    uint256 public constant BUY_BPS = 1_500; // 15% of the HYPE held, every 15 minutes
    uint256 public constant MIN_BUY = 0.001 ether;
    uint256 public constant BUY_INTERVAL = 15 minutes;
    /// @notice Share of each buy's HYPE sent to LATCH lockers; the rest buys LATCH.
    uint256 public constant LOCKER_BPS = 5_000;
    /// @notice One buy can move LATCH's price at most about 1% (0.5% in sqrt terms); the rest of the amount waits.
    uint256 public constant MAX_SQRT_MOVE_BPS = 50;
    /// @notice How many times a buy halves its amount when the swap would stop at the price limit.
    uint256 public constant MAX_HALVINGS = 7;
    uint256 public constant HOUR = 1 hours;
    uint256 public constant BURN_BPS = 2_500; // 25% of the hour's snapshot
    /// @notice A reference window can be used from REF_MIN_AGE after its first poke until REF_MAX_AGE after it.
    uint256 public constant REF_MIN_AGE = 2 minutes;
    uint256 public constant REF_MAX_AGE = 10 minutes;
    /// @notice When the pool refuses every size inside the limit and no LATCH has been bought for this long, a buy
    ///         still sends the lockers' half (a pool that no longer trades can't hold their share back for good).
    uint256 public constant NO_FILL_GRACE = 7 days;
    bytes32 private constant POOLS_SLOT = bytes32(uint256(6)); // PoolManager's pools mapping (v4-core StateLibrary)

    IPoolManagerB2 public immutable manager;
    address public immutable latch;
    uint24 public immutable fee;
    int24 public immutable tickSpacing;
    address public immutable hooks;
    bytes32 public immutable poolId;
    ILocksB2 public immutable locks;

    uint64 public lastBuy;
    uint64 public lastBought;
    uint64 public buys;
    uint64 public burns;
    uint64 public snapHour;
    uint64 public burnedHour;
    uint256 public snapLatch;
    uint256 public totalHypeSpent;
    uint256 public totalHypeToLockers;
    uint256 public totalLatchBought;
    uint256 public totalLatchBurned;
    /// @notice The current window's reference (the highest price poked in it) and when its first poke ran (0: none).
    uint160 public refSqrt;
    uint64 public refTime;
    uint256 private _lock = 1;

    event Received(address indexed from, uint256 hype);
    event Bought(address indexed caller, uint256 hypeSpent, uint256 latchBought, uint160 sqrtPriceAfter);
    event ToLockers(address indexed caller, uint256 hype);
    event Burned(address indexed caller, uint256 latchBurned);
    /// @notice A poke recorded `sqrtPrice`; `ref` is the window's reference after it, `windowStart` its first poke.
    event Poked(address indexed caller, uint160 sqrtPrice, uint160 ref, uint64 windowStart);
    /// @notice The pool refused every size inside the limit and no LATCH has been bought for NO_FILL_GRACE: the lockers'
    ///         half was sent and the buying half waits here.
    event BuySkipped(address indexed caller, uint256 hype, uint160 sqrtPriceNow, uint160 limit);

    error TooSoon();
    error NothingToDo();
    error NotManager();
    error Locked();
    error BadSwap();
    error NeedsPoke();
    error TooFar();
    error NoFill();

    modifier nonReentrant() { if (_lock != 1) revert Locked(); _lock = 2; _; _lock = 1; }

    constructor(address manager_, address latch_, uint24 fee_, int24 tickSpacing_, address hooks_, address locks_) {
        require(manager_ != address(0) && latch_ != address(0) && locks_ != address(0), "params");
        manager = IPoolManagerB2(manager_);
        latch = latch_;
        fee = fee_;
        tickSpacing = tickSpacing_;
        hooks = hooks_;
        locks = ILocksB2(locks_);
        poolId = keccak256(abi.encode(address(0), latch_, fee_, tickSpacing_, hooks_));
        lastBought = uint64(block.timestamp);
    }

    receive() external payable { if (msg.sender != address(manager) && msg.sender != address(locks)) emit Received(msg.sender, msg.value); }

    // ── views ───────────────────────────────────────────────────────────────
    function sqrtPrice() public view returns (uint160) {
        return uint160(uint256(manager.extsload(keccak256(abi.encode(poolId, POOLS_SLOT)))));
    }
    function hourNow() public view returns (uint64) { return uint64(block.timestamp / HOUR); }
    function snapshot() public view returns (uint256) {
        return snapHour == hourNow() ? snapLatch : IERC20B2(latch).balanceOf(address(this));
    }
    /// @notice True when a buy may use the current window: REF_MIN_AGE to REF_MAX_AGE after its first poke.
    function refReady() public view returns (bool) {
        return refTime != 0 && block.timestamp >= refTime + REF_MIN_AGE && block.timestamp <= refTime + REF_MAX_AGE;
    }
    /// @notice True when the next `poke` opens a new window (none is open, or the open one is past REF_MAX_AGE).
    function needsPoke() public view returns (bool) {
        return refTime == 0 || block.timestamp > refTime + REF_MAX_AGE;
    }
    /// @notice HYPE the lockers may still be sent: half of everything received, less what they have had.
    function lockersRoom() public view returns (uint256) {
        uint256 half = ((address(this).balance + totalHypeSpent + totalHypeToLockers) * LOCKER_BPS) / BPS;
        return half > totalHypeToLockers ? half - totalHypeToLockers : 0;
    }
    /// @notice What the next buy would use in all (lockers' half plus the half that buys) and whether its time and
    ///         reference window allow it now. The price check happens in `buy`.
    function buyQuote() public view returns (uint256 hype, bool ready) {
        uint256 bal = address(this).balance;
        hype = (bal * BUY_BPS) / BPS;
        if (hype < MIN_BUY) hype = bal < MIN_BUY ? bal : MIN_BUY;
        ready = hype > 0 && block.timestamp >= lastBuy + BUY_INTERVAL && refReady();
    }
    function burnQuote() public view returns (uint256 amount, bool ready) {
        amount = (snapshot() * BURN_BPS) / BPS;
        ready = amount > 0 && burnedHour < hourNow();
    }

    // ── actions ─────────────────────────────────────────────────────────────
    /// @notice Anyone: records the pool's price in the reference window. The first poke opens a window (when none is
    ///         open or the last is past REF_MAX_AGE); a later poke in it raises the reference if the price is higher.
    function poke() external nonReentrant {
        uint160 p = sqrtPrice();
        if (p == 0) revert NothingToDo();
        if (needsPoke()) {
            refSqrt = p;
            refTime = uint64(block.timestamp);
        } else if (p > refSqrt) {
            refSqrt = p;
        }
        emit Poked(msg.sender, p, refSqrt, refTime);
    }

    /// @notice Anyone, every 15 minutes: half of the amount buys LATCH, half goes to LATCH lockers. Reverts, changing
    ///         nothing, when the window isn't usable (NeedsPoke), the price is at or below the limit (TooFar), or the
    ///         pool refuses every size (NoFill, until no LATCH has been bought for NO_FILL_GRACE).
    function buy() external nonReentrant {
        (uint256 hype, ) = buyQuote();
        if (hype == 0) revert NothingToDo();
        if (block.timestamp < lastBuy + BUY_INTERVAL) revert TooSoon();
        if (!refReady()) revert NeedsPoke();
        uint256 half = (hype * LOCKER_BPS) / BPS;
        uint256 toLockers = half;
        uint256 room = lockersRoom();
        if (toLockers > room) toLockers = room;
        uint256 forBuy = hype - half;
        // HYPE in: price falls. The limit sits 0.5% (sqrt) below the higher of the reference and the price now, so a
        // swap just before this one that lowered the price leaves less room or none, and never a worse limit.
        uint160 ref = refSqrt;
        uint160 cur = sqrtPrice();
        uint160 limit = uint160((uint256(cur > ref ? cur : ref) * (BPS - MAX_SQRT_MOVE_BPS)) / BPS);
        if (cur <= limit) revert TooFar();
        // Montra's hook refuses a swap that stops at the price limit (PartialFillRejected), so a buy too large for the
        // limit is retried at half the size, up to MAX_HALVINGS times; what is not spent waits for later buys.
        uint256 spent;
        uint256 got;
        for (uint256 i; i <= MAX_HALVINGS && forBuy > 0; ++i) {
            try manager.unlock(abi.encode(forBuy, limit)) returns (bytes memory res) {
                (spent, got) = abi.decode(res, (uint256, uint256));
                break;
            } catch {
                forBuy /= 2;
            }
        }
        lastBuy = uint64(block.timestamp);
        if (got == 0) {
            if (block.timestamp < uint256(lastBought) + NO_FILL_GRACE) revert NoFill();
            emit BuySkipped(msg.sender, hype - half, sqrtPrice(), limit);
        } else {
            refTime = 0; // each window serves one buy
            lastBought = uint64(block.timestamp);
            ++buys;
            totalHypeSpent += spent;
            totalLatchBought += got;
            emit Bought(msg.sender, spent, got, sqrtPrice());
        }
        // if LatchLocks refuses (it should not: LATCH is imported in the Hub), the HYPE stays here for later buys
        if (toLockers > 0) {
            try locks.notifyReward{value: toLockers}(latch) { totalHypeToLockers += toLockers; emit ToLockers(msg.sender, toLockers); }
            catch {}
        }
    }

    /// @dev PoolManager calls back here inside `unlock`: swap HYPE for LATCH, pay what's owed, take what's bought.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || _lock != 2) revert NotManager();
        (uint256 hype, uint160 limit) = abi.decode(data, (uint256, uint160));
        IPoolManagerB2.PoolKey memory key = IPoolManagerB2.PoolKey(address(0), latch, fee, tickSpacing, hooks);
        int256 delta = manager.swap(key, IPoolManagerB2.SwapParams(true, -int256(hype), limit), "");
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

    function _snap() private returns (uint256) {
        uint64 h = hourNow();
        if (snapHour != h) { snapHour = h; snapLatch = IERC20B2(latch).balanceOf(address(this)); }
        return snapLatch;
    }

    /// @notice Anyone, once an hour: burns 25% of this hour's snapshot.
    function burn() external nonReentrant {
        uint64 h = hourNow();
        if (burnedHour >= h) revert TooSoon();
        uint256 amount = (_snap() * BURN_BPS) / BPS;
        if (amount == 0) revert NothingToDo();
        burnedHour = h;
        ++burns;
        totalLatchBurned += amount;
        if (!IERC20B2(latch).transfer(DEAD, amount)) revert BadSwap();
        emit Burned(msg.sender, amount);
    }
}
