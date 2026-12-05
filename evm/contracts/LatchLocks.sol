// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IHubL {
    function isImported(address token) external view returns (bool);
    function floorPrice(address token) external view returns (uint256);
    function slowPrice(address token) external view returns (uint256);
    function liqPrice(address token) external view returns (uint256);
    function highPrice(address token) external view returns (uint256);
    function depthHype(address token) external view returns (uint256);
    function floorLend(address token, uint256 amount, address to) external;
    function floorRepay(address token, uint256 principal) external payable;
    function floorSettle(address token, uint256 principal, uint256 tokensBurned) external;
    function fundFloor(address token) external payable;
}

interface ILendL {
    function borrow(address token, uint256 amount, address to) external returns (uint256 shares);
    function repay(address token, uint256 maxShares) external payable returns (uint256 burned, uint256 used);
    function writeOff(address token, uint256 shares) external;
    function debtOf(address token, uint256 shares) external view returns (uint256);
    function totalDebt(address token) external view returns (uint256);
    function available(address token) external view returns (uint256);
}

/// @title LatchLocks: locked positions, their rewards, their marketplace and loans against them
/// @notice Lock any token connected to the Latch Hub for 7 days to a year and get an NFT for the position.
///         - Rewards: the token's holder rewards (HYPE from its vault, and anyone can add more) are shared by its
///           locks in proportion to weight: the amount locked × 1 at 7 days, rising in a straight line to × 2 at a
///           year. Ended locks are taken out of the share (anyone can do it; Latch's runner does). Rewards that
///           arrive while nothing is locked go to the token's floor.
///         - Marketplace: sell a position at a fixed or falling price. The lock, its end date, its unclaimed rewards
///           and any loan go to the buyer. Borrowing or claiming cancels a listing. 1% fee: half to the token's
///           lockers, half to the Latch treasury.
///         - Loans, in HYPE, while the lock has more than a day left:
///           floor loans up to half the locked tokens' floor value, from the token's Rising Floor, never liquidated
///           (0.5% fee into the floor; if unpaid when the lock ends, just enough tokens are redeemed into the floor);
///           lender loans up to 30% of the value above the floor (at the slow price), from the token's own lender
///           pool in LatchLend, and never more in total than 10% of the token's pool depth in HYPE. If that debt
///           passes 50% of the value above the floor at the median of six hourly prices, or is still owed a week after
///           the lock ends, anyone can start a 24-hour auction of the position: its price falls from the highest
///           recent value (never below its value when it borrowed) to the position's floor value, and the proceeds
///           repay lenders first.
///         - Rewards repay loans automatically: whenever a position is touched, its unclaimed rewards pay its lender
///           loan first, then its floor loan.
///         No owner, no admin.
contract LatchLocks is ERC721 {
    using SafeERC20 for IERC20;

    struct Lock {
        address token;
        uint64 start;
        uint64 end;
        bool expired; // stopped earning
        uint128 amount;
        uint128 weight;
        uint256 rewardDebt;
        uint256 owed; // rewards earned and not yet claimed or used to repay
        uint256 floorDebt;
        uint256 lendShares;
        uint256 floorPriceAtBorrow; // settles the floor loan if the floor later closes
        uint256 valueAtBorrow; // the position's value at its last lender loan: auctions never start below it
    }

    struct Pool { uint256 totalWeight; uint256 acc; uint256 locked; uint256 rewarded; }
    struct Listing { address seller; uint128 startPrice; uint128 endPrice; uint64 start; uint64 duration; }
    struct Auction { address borrower; uint64 start; uint128 startPrice; uint128 endPrice; }

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant BPS = 10_000;
    uint256 public constant MIN_LOCK = 7 days;
    uint256 public constant MAX_LOCK = 365 days;
    uint256 public constant ACC = 1e36;
    uint256 public constant FLOOR_LTV_BPS = 5_000;
    uint256 public constant FLOOR_FEE_BPS = 50;
    uint256 public constant LEND_LTV_BPS = 3_000;
    uint256 public constant LIQ_LTV_BPS = 5_000;
    uint256 public constant DEPTH_BPS = 1_000; // lender loans per token ≤ 10% of its pool's HYPE depth
    uint256 public constant GRACE = 7 days;
    uint256 public constant AUCTION = 24 hours;
    uint256 public constant MARKET_FEE_BPS = 100;
    uint256 public constant MAX_LISTING = 90 days;
    uint256 public constant MIN_LOCK_BPS = 1; // a lock holds at least 0.01% of the token's supply

    IHubL public immutable hub;
    ILendL public immutable lend;
    address public immutable treasury;

    mapping(uint256 => Lock) private _locks;
    mapping(address token => Pool) public pools;
    mapping(uint256 => Listing) public listings;
    mapping(uint256 => Auction) public auctions;
    mapping(address => uint256) public credit; // HYPE a recipient's wallet refused; withdraw with withdrawCredit
    uint256 public totalCredit;
    uint256 public nextId = 1;
    uint256 private _lockFlag = 1;

    event Locked(uint256 indexed id, address indexed token, address indexed owner, uint256 amount, uint64 end, uint256 weight);
    event Rewarded(address indexed token, address indexed from, uint256 amount);
    event Claimed(uint256 indexed id, address indexed to, uint256 amount);
    event Expired(uint256 indexed id);
    event Withdrawn(uint256 indexed id, address indexed to, uint256 amount);
    event Borrowed(uint256 indexed id, uint256 floorAmount, uint256 lendAmount);
    event Repaid(uint256 indexed id, uint256 toLender, uint256 toFloor);
    event FloorSettled(uint256 indexed id, uint256 debt, uint256 tokensBurned);
    event Listed(uint256 indexed id, address indexed seller, uint256 startPrice, uint256 endPrice, uint64 duration);
    event Unlisted(uint256 indexed id);
    event Sold(uint256 indexed id, address indexed seller, address indexed buyer, uint256 price, uint256 fee);
    event LiquidationStarted(uint256 indexed id, address indexed caller, uint256 startPrice, uint256 endPrice);
    event Liquidated(uint256 indexed id, address indexed buyer, uint256 price, uint256 toLender, uint256 toFloor, uint256 badDebtShares);

    error Reentered();
    error NotImported();
    error BadAmount();
    error BadDuration();
    error NotOwner();
    error StillLocked();
    error InAuction();
    error NotListed();
    error TooMuch();
    error Healthy();
    error PayFailed();

    modifier nonReentrant() { if (_lockFlag != 1) revert Reentered(); _lockFlag = 2; _; _lockFlag = 1; }

    constructor(address hub_, address lend_, address treasury_) ERC721("Latch Lock", "LOCK") {
        require(hub_ != address(0) && lend_ != address(0) && treasury_ != address(0), "params");
        hub = IHubL(hub_);
        lend = ILendL(lend_);
        treasury = treasury_;
    }

    receive() external payable {
        if (msg.sender != address(hub) && msg.sender != address(lend)) revert PayFailed();
    }

    // ── locking ─────────────────────────────────────────────────────────────
    /// @notice Locks `amount` of `token` for `duration` seconds (7 days to a year). Approve this contract first.
    function lock(address token, uint256 amount, uint256 duration) external nonReentrant returns (uint256 id) {
        if (!hub.isImported(token)) revert NotImported();
        if (duration < MIN_LOCK || duration > MAX_LOCK) revert BadDuration();
        uint256 b = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 got = IERC20(token).balanceOf(address(this)) - b; // fee-on-transfer tokens lock what arrived
        if (got == 0 || got > type(uint128).max / 2 || got * BPS < IERC20(token).totalSupply() * MIN_LOCK_BPS) revert BadAmount();
        uint256 weight = got + Math.mulDiv(got, duration - MIN_LOCK, MAX_LOCK - MIN_LOCK);
        Pool storage p = pools[token];
        id = nextId++;
        Lock storage l = _locks[id];
        l.token = token;
        l.start = uint64(block.timestamp);
        l.end = uint64(block.timestamp + duration);
        l.amount = uint128(got);
        l.weight = uint128(weight);
        p.totalWeight += weight;
        p.locked += got;
        l.rewardDebt = Math.mulDiv(weight, p.acc, ACC);
        _safeMint(msg.sender, id);
        emit Locked(id, token, msg.sender, got, l.end, weight);
    }

    // ── rewards ─────────────────────────────────────────────────────────────
    function totalWeight(address token) external view returns (uint256) { return pools[token].totalWeight; }

    /// @notice Adds HYPE to `token`'s lockers' rewards (the Hub does this from deposits; anyone can). While nothing is
    ///         locked it goes to the token's floor instead.
    function notifyReward(address token) external payable {
        if (!hub.isImported(token)) revert NotImported();
        if (msg.value == 0) revert BadAmount();
        _reward(token, msg.value, msg.sender);
    }

    function _reward(address token, uint256 amount, address from) private {
        Pool storage p = pools[token];
        if (p.totalWeight == 0) { hub.fundFloor{value: amount}(token); return; }
        p.rewarded += amount;
        p.acc += Math.mulDiv(amount, ACC, p.totalWeight);
        emit Rewarded(token, from, amount);
    }

    function _accrue(Lock storage l) private {
        if (l.weight == 0) return;
        uint256 a = Math.mulDiv(l.weight, pools[l.token].acc, ACC);
        l.owed += a - l.rewardDebt;
        l.rewardDebt = a;
    }

    /// @notice Rewards a position has earned and not claimed yet.
    function earned(uint256 id) public view returns (uint256) {
        Lock storage l = _locks[id];
        if (l.weight == 0) return l.owed;
        return l.owed + Math.mulDiv(l.weight, pools[l.token].acc, ACC) - l.rewardDebt;
    }

    /// @dev Unclaimed rewards pay the lender loan first, then the floor loan.
    function _applyRewards(uint256 id, Lock storage l) private {
        _accrue(l);
        if (l.owed == 0 || (l.lendShares == 0 && l.floorDebt == 0)) return;
        uint256 have = l.owed;
        uint256 free = _free();
        if (have > free) have = free; // rounding dust
        (uint256 toLender, uint256 toFloor, uint256 left) = _repay(id, l, have);
        l.owed -= have - left;
        if (toLender + toFloor > 0) emit Repaid(id, toLender, toFloor);
    }

    function _repay(uint256 id, Lock storage l, uint256 value) private returns (uint256 toLender, uint256 toFloor, uint256 left) {
        left = value;
        if (l.lendShares > 0 && left > 0) {
            (uint256 burned, uint256 used) = lend.repay{value: left}(l.token, l.lendShares);
            l.lendShares -= burned;
            toLender = used;
            left -= used;
            if (l.lendShares == 0 && auctions[id].start != 0) delete auctions[id]; // paid off: auction over
        }
        if (l.floorDebt > 0 && left > 0) {
            toFloor = left < l.floorDebt ? left : l.floorDebt;
            l.floorDebt -= toFloor;
            left -= toFloor;
            hub.floorRepay{value: toFloor}(l.token, toFloor);
        }
    }

    /// @notice Applies a position's rewards to its loans. Anyone can call it (Latch's runner does).
    function sweep(uint256 id) external nonReentrant {
        _applyRewards(id, _get(id));
    }

    /// @notice Pays a position's rewards to `to`, after they've repaid any loans on it. Cancels a listing.
    function claim(uint256 id, address to) external nonReentrant returns (uint256 amount) {
        Lock storage l = _owned(id);
        _unlist(id);
        _applyRewards(id, l);
        amount = _takeOwed(l);
        emit Claimed(id, to, amount);
        _pay(to, amount);
    }

    function _takeOwed(Lock storage l) private returns (uint256 amount) {
        amount = l.owed;
        uint256 free = _free();
        if (amount > free) amount = free; // rounding dust at the very end
        l.owed -= amount;
    }

    /// @dev HYPE here that belongs to positions' rewards: everything minus refused payouts and what this call brought in.
    function _free() private view returns (uint256) {
        uint256 b = address(this).balance;
        uint256 out = totalCredit + msg.value;
        return b > out ? b - out : 0;
    }

    /// @notice Takes an ended lock out of the rewards share (so live locks share them). Anyone can, once it ends.
    function expire(uint256 id) public nonReentrant {
        _expire(id, _get(id));
    }

    function _expire(uint256 id, Lock storage l) private {
        if (block.timestamp < l.end) revert StillLocked();
        if (l.expired) return;
        _accrue(l);
        pools[l.token].totalWeight -= l.weight;
        l.weight = 0;
        l.rewardDebt = 0;
        l.expired = true;
        emit Expired(id);
    }

    // ── loans ───────────────────────────────────────────────────────────────
    /// @notice The most a position can borrow right now from the floor and from lenders, on top of what it owes.
    function maxBorrow(uint256 id) public view returns (uint256 fromFloor, uint256 fromLenders) {
        Lock storage l = _locks[id];
        if (l.token == address(0) || block.timestamp + 1 days >= l.end) return (0, 0);
        uint256 fpt = hub.floorPrice(l.token);
        uint256 capF = Math.mulDiv(Math.mulDiv(l.amount, fpt, 1e18), FLOOR_LTV_BPS, BPS);
        fromFloor = capF > l.floorDebt ? capF - l.floorDebt : 0;
        uint256 slow = hub.slowPrice(l.token);
        uint256 above = slow > fpt ? Math.mulDiv(l.amount, slow - fpt, 1e18) : 0;
        uint256 capL = (above * LEND_LTV_BPS) / BPS;
        uint256 owe = lend.debtOf(l.token, l.lendShares);
        fromLenders = capL > owe ? capL - owe : 0;
        uint256 room = lend.available(l.token);
        uint256 depthCap = (hub.depthHype(l.token) * DEPTH_BPS) / BPS;
        uint256 tokenDebt = lend.totalDebt(l.token);
        uint256 depthRoom = depthCap > tokenDebt ? depthCap - tokenDebt : 0;
        if (depthRoom < room) room = depthRoom;
        if (fromLenders > room) fromLenders = room;
    }

    /// @notice Borrows HYPE against a position: `fromFloor` from the token's floor, `fromLenders` from its lender
    ///         pool. Cancels a listing.
    function borrow(uint256 id, uint256 fromFloor, uint256 fromLenders) external nonReentrant {
        Lock storage l = _owned(id);
        if (auctions[id].start != 0) revert InAuction();
        _unlist(id);
        _applyRewards(id, l);
        (uint256 maxF, uint256 maxL) = maxBorrow(id);
        if (fromFloor > maxF || fromLenders > maxL) revert TooMuch();
        if (fromFloor + fromLenders == 0) revert BadAmount();
        if (fromFloor > 0) {
            l.floorDebt += fromFloor;
            l.floorPriceAtBorrow = hub.floorPrice(l.token);
            hub.floorLend(l.token, fromFloor, address(this));
            uint256 fee = (fromFloor * FLOOR_FEE_BPS) / BPS;
            if (fee > 0) hub.floorRepay{value: fee}(l.token, 0); // the fee raises the floor
            _pay(msg.sender, fromFloor - fee);
        }
        if (fromLenders > 0) {
            l.valueAtBorrow = Math.mulDiv(l.amount, hub.slowPrice(l.token), 1e18);
            l.lendShares += lend.borrow(l.token, fromLenders, msg.sender);
        }
        emit Borrowed(id, fromFloor, fromLenders);
    }

    /// @notice What a position owes: to lenders (with interest so far) and to the floor.
    function debts(uint256 id) public view returns (uint256 toLenders, uint256 toFloor) {
        Lock storage l = _locks[id];
        return (lend.debtOf(l.token, l.lendShares), l.floorDebt);
    }

    /// @notice Repays a position's loans (lenders first, then the floor). Anyone can repay for anyone; the rest is
    ///         refunded.
    function repay(uint256 id) external payable nonReentrant {
        Lock storage l = _get(id);
        _applyRewards(id, l);
        (uint256 toLender, uint256 toFloor, uint256 left) = _repay(id, l, msg.value);
        emit Repaid(id, toLender, toFloor);
        _pay(msg.sender, left);
    }

    /// @notice Once a lock has ended, settles its floor loan by redeeming just enough of its tokens into the floor.
    ///         The owner can call it any time after the end; anyone can a week after (so lent floor comes home).
    function settleFloor(uint256 id) public nonReentrant {
        Lock storage l = _get(id);
        if (block.timestamp < l.end) revert StillLocked();
        if (msg.sender != ownerOf(id) && block.timestamp < l.end + GRACE) revert NotOwner();
        if (auctions[id].start != 0) revert InAuction();
        _expire(id, l);
        _settleFloor(id, l);
    }

    function _settleFloor(uint256 id, Lock storage l) private {
        _applyRewards(id, l);
        uint256 debt = l.floorDebt;
        if (debt == 0) return;
        uint256 fpt = hub.floorPrice(l.token);
        if (fpt == 0) fpt = l.floorPriceAtBorrow; // the floor closed (supply grew): settle at the price it lent at
        uint256 q = fpt == 0 ? l.amount : Math.mulDiv(debt, 1e18, fpt, Math.Rounding.Ceil);
        if (q > l.amount) q = l.amount;
        l.amount -= uint128(q);
        pools[l.token].locked -= q;
        l.floorDebt = 0;
        IERC20(l.token).safeTransfer(DEAD, q);
        hub.floorSettle(l.token, debt, q);
        emit FloorSettled(id, debt, q);
    }

    // ── withdrawing ─────────────────────────────────────────────────────────
    /// @notice After the lock ends: settles any floor loan, pays the rewards, returns the tokens and closes the
    ///         position. A lender loan must be repaid first.
    function withdraw(uint256 id, address to) external nonReentrant {
        Lock storage l = _owned(id);
        if (block.timestamp < l.end) revert StillLocked();
        if (auctions[id].start != 0) revert InAuction();
        _expire(id, l);
        _settleFloor(id, l);
        if (l.lendShares != 0) revert TooMuch();
        uint256 rewards = _takeOwed(l);
        uint256 amount = l.amount;
        address token = l.token;
        pools[token].locked -= amount;
        delete _locks[id];
        _burn(id);
        if (amount > 0) IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(id, to, amount);
        _pay(to, rewards);
    }

    // ── liquidation ─────────────────────────────────────────────────────────
    function _aboveFloorAt(Lock storage l, uint256 price, uint256 fpt) private view returns (uint256) {
        return price > fpt ? Math.mulDiv(l.amount, price - fpt, 1e18) : 0;
    }

    /// @notice Whether a position's lender loan can be auctioned: the debt passed 50% of the value above the floor at
    ///         the median of six hourly prices, or it's still owed a week after the lock ended.
    function liquidatable(uint256 id) public view returns (bool) {
        Lock storage l = _locks[id];
        if (l.lendShares == 0 || auctions[id].start != 0) return false;
        uint256 owe = lend.debtOf(l.token, l.lendShares);
        uint256 e = earned(id);
        uint256 unpaid = owe > e ? owe - e : 0;
        if (unpaid == 0) return false;
        if (block.timestamp > l.end + GRACE) return true;
        uint256 p = hub.liqPrice(l.token);
        if (p == 0) return false; // no settled price history (a moved pool): wait for it
        return unpaid * BPS > _aboveFloorAt(l, p, hub.floorPrice(l.token)) * LIQ_LTV_BPS;
    }

    /// @notice Starts the 24-hour auction of a liquidatable position. Anyone can call it.
    function liquidate(uint256 id) external nonReentrant {
        Lock storage l = _get(id);
        _applyRewards(id, l);
        if (!liquidatable(id)) revert Healthy();
        uint256 fpt = hub.floorPrice(l.token);
        uint256 high = Math.mulDiv(l.amount, hub.highPrice(l.token), 1e18);
        uint256 owe = lend.debtOf(l.token, l.lendShares);
        uint256 start = high > owe * 2 ? high : owe * 2;
        if (l.valueAtBorrow > start) start = l.valueAtBorrow;
        uint256 floorValue = Math.mulDiv(l.amount, fpt, 1e18);
        uint256 end = floorValue > l.floorDebt ? floorValue - l.floorDebt : 0; // what's left at the floor after its loan
        if (end > start) end = start;
        if (start > type(uint128).max) start = type(uint128).max;
        auctions[id] = Auction(ownerOf(id), uint64(block.timestamp), uint128(start), uint128(end));
        _unlist(id);
        emit LiquidationStarted(id, msg.sender, start, end);
    }

    /// @notice The auction price now: it falls in a straight line from the highest recent value to the position's
    ///         floor value (after its floor loan) over 24 hours, then stays there.
    function auctionPrice(uint256 id) public view returns (uint256) {
        Auction storage a = auctions[id];
        if (a.start == 0) return 0;
        uint256 el = block.timestamp - a.start;
        if (el >= AUCTION) return a.endPrice;
        return a.startPrice - ((uint256(a.startPrice) - a.endPrice) * el) / AUCTION;
    }

    /// @notice Buys a position at auction. The price repays lenders (any shortfall is written off against that
    ///         token's lenders), then the floor loan; the rest goes to the borrower. The buyer gets the position with
    ///         whatever floor loan the price didn't cover.
    function buyAuction(uint256 id) external payable nonReentrant {
        Auction memory a = auctions[id];
        if (a.start == 0) revert NotListed();
        Lock storage l = _locks[id];
        uint256 price = auctionPrice(id);
        if (msg.value < price) revert BadAmount();
        delete auctions[id];
        _accrue(l);
        uint256 pot = price + _takeOwed(l);
        (uint256 toLender, uint256 toFloor, uint256 left) = _repay(id, l, pot);
        uint256 bad = l.lendShares;
        if (bad > 0) { lend.writeOff(l.token, bad); l.lendShares = 0; }
        _transfer(a.borrower, msg.sender, id);
        emit Liquidated(id, msg.sender, price, toLender, toFloor, bad);
        _payOrCredit(a.borrower, left);
        _pay(msg.sender, msg.value - price);
    }

    // ── marketplace ─────────────────────────────────────────────────────────
    /// @notice Lists a position: a fixed price (duration 0), or a price falling from startPrice to endPrice over
    ///         `duration` seconds (then staying at endPrice). Moving, borrowing against or claiming from the position
    ///         cancels the listing.
    function list(uint256 id, uint256 startPrice, uint256 endPrice, uint64 duration) external {
        _owned(id);
        if (auctions[id].start != 0) revert InAuction();
        if (startPrice == 0 || startPrice > type(uint128).max || endPrice > startPrice || duration > MAX_LISTING) revert BadAmount();
        if (duration == 0) endPrice = startPrice;
        listings[id] = Listing(msg.sender, uint128(startPrice), uint128(endPrice), uint64(block.timestamp), duration);
        emit Listed(id, msg.sender, startPrice, endPrice, duration);
    }

    function unlist(uint256 id) external {
        if (listings[id].seller != msg.sender) revert NotOwner();
        _unlist(id);
    }

    function _unlist(uint256 id) private {
        if (listings[id].seller == address(0)) return;
        delete listings[id];
        emit Unlisted(id);
    }

    function listPrice(uint256 id) public view returns (uint256) {
        Listing storage s = listings[id];
        if (s.seller == address(0)) return 0;
        if (s.duration == 0) return s.startPrice;
        uint256 el = block.timestamp - s.start;
        if (el >= s.duration) return s.endPrice;
        return s.startPrice - ((uint256(s.startPrice) - s.endPrice) * el) / s.duration;
    }

    /// @notice Buys a listed position for at most `maxPrice`. Send at least the price; the rest is refunded.
    function buy(uint256 id, uint256 maxPrice) external payable nonReentrant {
        Listing memory s = listings[id];
        if (s.seller == address(0) || s.seller != _ownerOf(id)) revert NotListed();
        if (auctions[id].start != 0) revert InAuction();
        uint256 price = listPrice(id);
        if (msg.value < price || price > maxPrice) revert BadAmount();
        delete listings[id];
        uint256 fee = (price * MARKET_FEE_BPS) / BPS;
        uint256 half = fee / 2;
        Lock storage l = _locks[id];
        _transfer(s.seller, msg.sender, id);
        if (half > 0) _reward(l.token, half, address(this));
        emit Sold(id, s.seller, msg.sender, price, fee);
        _payOrCredit(treasury, fee - half);
        _payOrCredit(s.seller, price - fee);
        _pay(msg.sender, msg.value - price);
    }

    /// @dev Moving a position cancels its listing; a position in liquidation only moves by its auction.
    function _update(address to, uint256 id, address auth) internal override returns (address from) {
        if (auctions[id].start != 0 && to != address(0)) revert InAuction();
        if (listings[id].seller != address(0)) delete listings[id];
        return super._update(to, id, auth);
    }

    // ── helpers ─────────────────────────────────────────────────────────────
    function _get(uint256 id) private view returns (Lock storage l) {
        l = _locks[id];
        if (l.token == address(0)) revert NotListed();
    }

    function _owned(uint256 id) private view returns (Lock storage l) {
        l = _get(id);
        if (ownerOf(id) != msg.sender) revert NotOwner();
    }

    function _pay(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert PayFailed();
    }

    function _payOrCredit(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount, gas: 50_000}("");
        if (!ok) { credit[to] += amount; totalCredit += amount; }
    }

    /// @notice Pays out HYPE a wallet refused earlier (sale proceeds, auction leftovers).
    function withdrawCredit(address to) external nonReentrant {
        uint256 amt = credit[msg.sender];
        credit[msg.sender] = 0;
        totalCredit -= amt;
        _pay(to, amt);
    }

    // ── views ───────────────────────────────────────────────────────────────
    function lockInfo(uint256 id) external view returns (Lock memory) { return _locks[id]; }

    function tokenURI(uint256 id) public view override returns (string memory) {
        _requireOwned(id);
        Lock storage l = _locks[id];
        return string.concat(
            'data:application/json;utf8,{"name":"Latch Lock #', Strings.toString(id),
            '","description":"A locked position on Latch. Token ', Strings.toHexString(l.token),
            ', amount ', Strings.toString(l.amount), ' (base units), unlocks at ', Strings.toString(l.end),
            ' (unix time).","external_url":"https://latchedpad.com/connect.html?t=', Strings.toHexString(l.token), '"}'
        );
    }
}
