// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IPoolManagerB {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32);
}

interface IERC20B {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

/// @title LatchBuyback
/// @notice Latch's public buyback wallet. Send it HYPE; every 15 minutes it buys LATCH with 15% of the HYPE it holds,
///         from LATCH's Uniswap v4 pool (native HYPE / LATCH). Every hour, from one snapshot of the LATCH it holds:
///         25% goes to the burn address, and 25% is shared among LATCH holders of 100k+ in proportion to what they
///         hold. The rest stays here.
///         Buys and burns can be triggered by anyone. The holder share is sent by the distributor (Latch's runner),
///         which only picks the list of wallets: this contract reads each wallet's LATCH balance itself, enforces the
///         100k minimum, skips pools, contracts and the burn address, and pays pro rata. The distributor can't change
///         the amounts, can't send anything else, and nobody can take HYPE or LATCH out of here.
contract LatchBuyback {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant BPS = 10_000;
    /// @notice Every 15 minutes a buy spends this share of the HYPE held...
    uint256 public constant BUY_BPS = 1_500; // 15%
    /// @notice ...but at least this much, or everything if less is left.
    uint256 public constant MIN_BUY = 0.001 ether;
    uint256 public constant BUY_INTERVAL = 15 minutes;
    /// @notice One buy can move LATCH's price at most about 1% (0.5% in sqrt terms); the rest of the amount waits.
    uint256 public constant MAX_SQRT_MOVE_BPS = 50;
    /// @notice Each hour: this share of the snapshot is burned, and the same share goes to holders.
    uint256 public constant HOUR = 1 hours;
    uint256 public constant BURN_BPS = 2_500; // 25%
    uint256 public constant SHARE_BPS = 2_500; // 25%
    /// @notice Holders need at least this much LATCH to share; at most MAX_HOLDERS are paid per hour.
    uint256 public constant MIN_HOLD = 100_000 ether;
    uint256 public constant MAX_HOLDERS = 200;
    bytes32 private constant POOLS_SLOT = bytes32(uint256(6)); // PoolManager's pools mapping (v4-core StateLibrary)

    IPoolManagerB public immutable manager;
    address public immutable latch;
    uint24 public immutable fee;
    int24 public immutable tickSpacing;
    address public immutable hooks;
    bytes32 public immutable poolId;
    /// @notice The only address that may send the hourly holder share (it picks the list; the contract does the rest).
    address public immutable distributor;

    uint64 public lastBuy;
    uint64 public buys;
    uint64 public burns;
    uint64 public shares;
    uint64 public snapHour; // the hour the snapshot below was taken in
    uint64 public burnedHour; // the last hour a burn ran
    uint64 public sharedHour; // the last hour a holder share ran
    uint256 public snapLatch; // LATCH held at the hour's first burn or share
    uint256 public totalHypeSpent;
    uint256 public totalLatchBought;
    uint256 public totalLatchBurned;
    uint256 public totalLatchShared;
    uint256 private _lock = 1;

    event Received(address indexed from, uint256 hype);
    event Bought(address indexed caller, uint256 hypeSpent, uint256 latchBought, uint160 sqrtPriceAfter);
    event Burned(address indexed caller, uint256 latchBurned);
    event Shared(uint64 indexed hour, uint256 holders, uint256 latchShared);

    error TooSoon();
    error NothingToDo();
    error NotManager();
    error NotDistributor();
    error Locked();
    error BadSwap();
    error BadList();

    modifier nonReentrant() { if (_lock != 1) revert Locked(); _lock = 2; _; _lock = 1; }

    constructor(address manager_, address latch_, uint24 fee_, int24 tickSpacing_, address hooks_, address distributor_) {
        require(manager_ != address(0) && latch_ != address(0) && distributor_ != address(0), "params");
        manager = IPoolManagerB(manager_);
        latch = latch_;
        fee = fee_;
        tickSpacing = tickSpacing_;
        hooks = hooks_;
        distributor = distributor_;
        poolId = keccak256(abi.encode(address(0), latch_, fee_, tickSpacing_, hooks_));
    }

    receive() external payable { if (msg.sender != address(manager)) emit Received(msg.sender, msg.value); }

    // ── views ───────────────────────────────────────────────────────────────
    function sqrtPrice() public view returns (uint160) {
        return uint160(uint256(manager.extsload(keccak256(abi.encode(poolId, POOLS_SLOT)))));
    }

    function hourNow() public view returns (uint64) { return uint64(block.timestamp / HOUR); }

    /// @notice LATCH this hour's burn and share are each a share of (taken at the hour's first burn or share).
    function snapshot() public view returns (uint256) {
        return snapHour == hourNow() ? snapLatch : IERC20B(latch).balanceOf(address(this));
    }

    /// @notice What the next buy would spend (before the price cap trims it) and whether it may run now.
    function buyQuote() public view returns (uint256 hype, bool ready) {
        uint256 bal = address(this).balance;
        hype = (bal * BUY_BPS) / BPS;
        if (hype < MIN_BUY) hype = bal < MIN_BUY ? bal : MIN_BUY;
        ready = hype > 0 && block.timestamp >= lastBuy + BUY_INTERVAL;
    }

    /// @notice What this hour's burn would send to the burn address and whether it may run now.
    function burnQuote() public view returns (uint256 amount, bool ready) {
        amount = (snapshot() * BURN_BPS) / BPS;
        ready = amount > 0 && burnedHour < hourNow();
    }

    /// @notice What this hour's holder share would pay out and whether it may run now.
    function shareQuote() public view returns (uint256 amount, bool ready) {
        amount = (snapshot() * SHARE_BPS) / BPS;
        ready = amount > 0 && sharedHour < hourNow();
    }

    /// @notice Whether a wallet can receive the holder share: 100k+ LATCH, a plain or EIP-7702 wallet, not a pool.
    function eligible(address a) public view returns (bool) {
        if (a == address(0) || a == DEAD || a == address(this) || a == address(manager) || a == hooks || a == latch) return false;
        if (IERC20B(latch).balanceOf(a) < MIN_HOLD) return false;
        uint256 size;
        assembly ("memory-safe") { size := extcodesize(a) }
        if (size == 0) return true;
        if (size != 23) return false;
        bytes3 head;
        assembly ("memory-safe") { let p := mload(0x40) extcodecopy(a, p, 0, 3) head := mload(p) }
        return head == 0xef0100;
    }

    // ── actions ─────────────────────────────────────────────────────────────
    function buy() external nonReentrant {
        (uint256 hype, bool ready) = buyQuote();
        if (hype == 0) revert NothingToDo();
        if (!ready) revert TooSoon();
        lastBuy = uint64(block.timestamp);
        uint160 limit = uint160((uint256(sqrtPrice()) * (BPS - MAX_SQRT_MOVE_BPS)) / BPS); // HYPE in: price falls
        (uint256 spent, uint256 got) = abi.decode(manager.unlock(abi.encode(hype, limit)), (uint256, uint256));
        if (got == 0) revert BadSwap();
        ++buys;
        totalHypeSpent += spent;
        totalLatchBought += got;
        emit Bought(msg.sender, spent, got, sqrtPrice());
    }

    /// @dev PoolManager calls back here inside `unlock`: swap HYPE for LATCH, pay what's owed, take what's bought.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || _lock != 2) revert NotManager();
        (uint256 hype, uint160 limit) = abi.decode(data, (uint256, uint160));
        IPoolManagerB.PoolKey memory key = IPoolManagerB.PoolKey(address(0), latch, fee, tickSpacing, hooks);
        int256 delta = manager.swap(key, IPoolManagerB.SwapParams(true, -int256(hype), limit), "");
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
        if (snapHour != h) { snapHour = h; snapLatch = IERC20B(latch).balanceOf(address(this)); }
        return snapLatch;
    }

    /// @notice Burns 25% of this hour's snapshot. Anyone can call it, once an hour.
    function burn() external nonReentrant {
        uint64 h = hourNow();
        if (burnedHour >= h) revert TooSoon();
        uint256 amount = (_snap() * BURN_BPS) / BPS;
        if (amount == 0) revert NothingToDo();
        burnedHour = h;
        ++burns;
        totalLatchBurned += amount;
        if (!IERC20B(latch).transfer(DEAD, amount)) revert BadSwap();
        emit Burned(msg.sender, amount);
    }

    /// @notice Pays 25% of this hour's snapshot to the listed holders, pro rata to the LATCH each holds right now.
    ///         Only the distributor can call it, once an hour. The list must be in ascending address order (so no
    ///         wallet appears twice); wallets that aren't eligible are skipped.
    function share(address[] calldata holders) external nonReentrant {
        if (msg.sender != distributor) revert NotDistributor();
        uint64 h = hourNow();
        if (sharedHour >= h) revert TooSoon();
        if (holders.length == 0 || holders.length > MAX_HOLDERS) revert BadList();
        uint256 pot = (_snap() * SHARE_BPS) / BPS;
        if (pot == 0) revert NothingToDo();
        sharedHour = h;
        uint256[] memory w = new uint256[](holders.length);
        uint256 total;
        address prev;
        for (uint256 i; i < holders.length; ++i) {
            address a = holders[i];
            if (a <= prev) revert BadList();
            prev = a;
            if (eligible(a)) { w[i] = IERC20B(latch).balanceOf(a); total += w[i]; }
        }
        if (total == 0) revert NothingToDo();
        uint256 paid;
        uint256 n;
        for (uint256 i; i < holders.length; ++i) {
            if (w[i] == 0) continue;
            uint256 amt = (pot * w[i]) / total;
            if (amt == 0) continue;
            (bool ok, bytes memory r) = latch.call(abi.encodeWithSelector(IERC20B.transfer.selector, holders[i], amt));
            if (ok && (r.length == 0 || abi.decode(r, (bool)))) { paid += amt; ++n; }
        }
        ++shares;
        totalLatchShared += paid;
        emit Shared(h, n, paid);
    }
}
