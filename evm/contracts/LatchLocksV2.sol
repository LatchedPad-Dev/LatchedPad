// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IHubL2 {
    function isImported(address token) external view returns (bool);
    function floorPrice(address token) external view returns (uint256);
    function floorLend(address token, uint256 amount, address to) external;
    function floorRepay(address token, uint256 principal) external payable;
    function floorSettle(address token, uint256 principal, uint256 tokensBurned) external;
    function fundFloor(address token) external payable;
}

/// @title LatchLocksV2: locked positions on Latch Hub v2, their rewards, their marketplace and floor loans
/// @notice Lock any token connected to LatchHubV2 for 7 days to a year and get an NFT for the position.
///         - Rewards: the token's holder rewards (HYPE from its Hub vault, and anyone can add more) are shared by its
///           locks in proportion to weight: the amount locked × 1 at 7 days, rising in a straight line to × 2 at a
///           year. Ended locks are taken out of the share (anyone can do it; Latchers do). Rewards that arrive while
///           nothing is locked go to the token's floor.
///         - Marketplace: sell a position at a fixed or falling price. The lock, its end date, its unclaimed rewards
///           and any floor loan go to the buyer. Borrowing or claiming cancels a listing. 1% fee: half to the token's
///           lockers, half to the Latch treasury.
///         - Floor loans, in HYPE, while the lock has more than a day left: up to half the locked tokens' floor
///           value, from the token's Rising Floor, never liquidated (0.5% fee into the floor; if unpaid when the lock
///           ends, just enough tokens are redeemed into the floor). Rewards repay them automatically.
///         - Vaults-only coins (v6): a position's NFT can only be held where its coin can be (a vault, or Latch's
///           contracts), so locking never lets such a coin reach a plain wallet. Their positions can't be listed:
///           the buyer would be a wallet.
///         What changed from LatchLocks: no lender loans, so no auctions and no prices from the market.
///         No owner, no admin.
contract LatchLocksV2 is ERC721 {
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
        uint256 floorPriceAtBorrow; // settles the floor loan if the floor later closes
    }

    struct Pool { uint256 totalWeight; uint256 acc; uint256 locked; uint256 rewarded; }
    struct Listing { address seller; uint128 startPrice; uint128 endPrice; uint64 start; uint64 duration; }

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// @dev An address with no code that is no Latch contract: a vaults-only coin's canHold refuses it.
    address private constant A_WALLET = address(1);
    uint256 public constant BPS = 10_000;
    uint256 public constant MIN_LOCK = 7 days;
    uint256 public constant MAX_LOCK = 365 days;
    uint256 public constant ACC = 1e36;
    uint256 public constant FLOOR_LTV_BPS = 5_000;
    uint256 public constant FLOOR_FEE_BPS = 50;
    uint256 public constant GRACE = 7 days;
    uint256 public constant MARKET_FEE_BPS = 100;
    uint256 public constant MAX_LISTING = 90 days;
    uint256 public constant MIN_LOCK_BPS = 1; // a lock holds at least 0.01% of the token's supply

    IHubL2 public immutable hub;
    address public immutable treasury;

    mapping(uint256 => Lock) private _locks;
    mapping(address token => Pool) public pools;
    mapping(uint256 => Listing) public listings;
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

    error Reentered();
    error NotImported();
    error BadAmount();
    error BadDuration();
    error NotOwner();
    error StillLocked();
    error NotListed();
    error TooMuch();
    error PayFailed();
    error NotAVault();

    modifier nonReentrant() { if (_lockFlag != 1) revert Reentered(); _lockFlag = 2; _; _lockFlag = 1; }

    constructor(address hub_, address treasury_) ERC721("Latch Lock v2", "LOCK2") {
        require(hub_ != address(0) && treasury_ != address(0), "params");
        hub = IHubL2(hub_);
        treasury = treasury_;
    }

    receive() external payable {
        if (msg.sender != address(hub)) revert PayFailed();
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

    /// @dev Unclaimed rewards pay the floor loan.
    function _applyRewards(uint256 id, Lock storage l) private {
        _accrue(l);
        if (l.owed == 0 || l.floorDebt == 0) return;
        uint256 have = l.owed;
        uint256 free = _free();
        if (have > free) have = free; // rounding dust
        (uint256 toFloor, uint256 left) = _repay(l, have);
        l.owed -= have - left;
        if (toFloor > 0) emit Repaid(id, 0, toFloor);
    }

    function _repay(Lock storage l, uint256 value) private returns (uint256 toFloor, uint256 left) {
        left = value;
        if (l.floorDebt > 0 && left > 0) {
            toFloor = left < l.floorDebt ? left : l.floorDebt;
            l.floorDebt -= toFloor;
            left -= toFloor;
            hub.floorRepay{value: toFloor}(l.token, toFloor);
        }
    }

    /// @notice Applies a position's rewards to its floor loan. Anyone can call it (Latchers do).
    function sweep(uint256 id) external nonReentrant {
        _applyRewards(id, _get(id));
    }

    /// @notice Pays a position's rewards to `to`, after they've repaid any floor loan on it. Cancels a listing.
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

    // ── floor loans ─────────────────────────────────────────────────────────
    /// @notice The most a position can borrow right now from the floor, on top of what it owes. The second value is
    ///         always 0: this version has no lender loans (kept so callers of the first version still work).
    function maxBorrow(uint256 id) public view returns (uint256 fromFloor, uint256 fromLenders) {
        Lock storage l = _locks[id];
        if (l.token == address(0) || block.timestamp + 1 days >= l.end) return (0, 0);
        uint256 capF = Math.mulDiv(Math.mulDiv(l.amount, hub.floorPrice(l.token), 1e18), FLOOR_LTV_BPS, BPS);
        fromFloor = capF > l.floorDebt ? capF - l.floorDebt : 0;
        fromLenders = 0;
    }

    /// @notice Borrows `fromFloor` HYPE against a position from its token's floor. `fromLenders` must be 0. Cancels a
    ///         listing.
    function borrow(uint256 id, uint256 fromFloor, uint256 fromLenders) external nonReentrant {
        Lock storage l = _owned(id);
        _unlist(id);
        _applyRewards(id, l);
        (uint256 maxF,) = maxBorrow(id);
        if (fromFloor > maxF || fromLenders != 0) revert TooMuch();
        if (fromFloor == 0) revert BadAmount();
        l.floorDebt += fromFloor;
        l.floorPriceAtBorrow = hub.floorPrice(l.token);
        hub.floorLend(l.token, fromFloor, address(this));
        uint256 fee = (fromFloor * FLOOR_FEE_BPS) / BPS;
        if (fee > 0) hub.floorRepay{value: fee}(l.token, 0); // the fee raises the floor
        emit Borrowed(id, fromFloor, 0);
        _pay(msg.sender, fromFloor - fee);
    }

    /// @notice What a position owes: to lenders (always 0 here) and to the floor.
    function debts(uint256 id) public view returns (uint256 toLenders, uint256 toFloor) {
        return (0, _locks[id].floorDebt);
    }

    /// @notice Repays a position's floor loan. Anyone can repay for anyone; the rest is refunded.
    function repay(uint256 id) external payable nonReentrant {
        Lock storage l = _get(id);
        _applyRewards(id, l);
        (uint256 toFloor, uint256 left) = _repay(l, msg.value);
        emit Repaid(id, 0, toFloor);
        _pay(msg.sender, left);
    }

    /// @notice Once a lock has ended, settles its floor loan by redeeming just enough of its tokens into the floor.
    ///         The owner can call it any time after the end; anyone can a week after (so lent floor comes home).
    function settleFloor(uint256 id) public nonReentrant {
        Lock storage l = _get(id);
        if (block.timestamp < l.end) revert StillLocked();
        if (msg.sender != ownerOf(id) && block.timestamp < l.end + GRACE) revert NotOwner();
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
    ///         position. A vaults-only coin can only be withdrawn to an address that can hold it.
    function withdraw(uint256 id, address to) external nonReentrant {
        Lock storage l = _owned(id);
        if (block.timestamp < l.end) revert StillLocked();
        _expire(id, l);
        _settleFloor(id, l);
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

    // ── marketplace ─────────────────────────────────────────────────────────
    /// @notice Lists a position: a fixed price (duration 0), or a price falling from startPrice to endPrice over
    ///         `duration` seconds (then staying at endPrice). Moving, borrowing against or claiming from the position
    ///         cancels the listing. A vaults-only coin's position can't be listed.
    function list(uint256 id, uint256 startPrice, uint256 endPrice, uint64 duration) external {
        Lock storage l = _owned(id);
        if (!_holdable(l.token, A_WALLET)) revert NotAVault();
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

    /// @dev Moving a position cancels its listing. A vaults-only coin's position only goes where the coin could.
    function _update(address to, uint256 id, address auth) internal override returns (address from) {
        if (to != address(0) && !_holdable(_locks[id].token, to)) revert NotAVault();
        if (listings[id].seller != address(0)) delete listings[id];
        return super._update(to, id, auth);
    }

    /// @dev Whether `token` lets `who` hold it: asks a v6 coin's canHold; any other token can be held by anyone.
    function _holdable(address token, address who) private view returns (bool) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSignature("canHold(address)", who));
        return !ok || r.length < 32 || abi.decode(r, (bool));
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

    /// @notice Pays out HYPE a wallet refused earlier (sale proceeds).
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
            'data:application/json;utf8,{"name":"Latch Lock v2 #', Strings.toString(id),
            '","description":"A locked position on Latch Hub v2. Token ', Strings.toHexString(l.token),
            ', amount ', Strings.toString(l.amount), ' (base units), unlocks at ', Strings.toString(l.end),
            ' (unix time).","external_url":"https://latchedpad.com/connect.html?t=', Strings.toHexString(l.token), '"}'
        );
    }
}
