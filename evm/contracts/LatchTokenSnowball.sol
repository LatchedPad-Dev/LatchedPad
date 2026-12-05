// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";

/// @title LatchTokenSnowball
/// @notice Snowball edition of LatchToken (same seven rules). Differences: the coin's Uniswap v3
///         pool (token/WHYPE, 1%) is a venue like the pad, so it may hold past the wallet cap and
///         send during a lock-up, and the pad's Snowball deposits into that pool are not trades,
///         so no rule refuses them.
/// @notice An ERC-20 whose rules ("claims") are written at launch and checked
///         on every transfer, from any wallet, router or contract. A transfer
///         that breaks a rule reverts. Rules can never be changed.
/// @dev    LatchPad creates each token as a minimal clone (EIP-1167) of one implementation
///         and initializes it once; the pad holds the whole supply on its bonding curve.
///         Rules bind everyone the same way, the creator included. The only exception is
///         the pad itself: it may hold past the wallet cap and send during a lock-up, so the
///         curve can sell to buyers. Lock-ups and opening times are bounded so a coin can
///         never be launched as a trap.
contract LatchTokenSnowball is ERC20Upgradeable {
    // rule flags (same bits as site/js/chain.js)
    uint32 public constant MAX_TX = 1 << 0;
    uint32 public constant WALLET_CAP = 1 << 1;
    uint32 public constant OPEN_AT = 1 << 2;
    uint32 public constant HOURS = 1 << 3;
    uint32 public constant WEEKDAYS = 1 << 4;
    uint32 public constant LOCKUP = 1 << 5;
    uint32 public constant LOTS = 1 << 6;
    uint32 public constant ALL_FLAGS = (1 << 7) - 1;
    /// @notice A lock-up can last at most this long from launch.
    uint256 public constant MAX_LOCKUP = 90 days;
    /// @notice A coin must open within this long of launch.
    uint256 public constant MAX_OPEN_DELAY = 30 days;

    struct Claims {
        uint32 flags;
        uint256 maxTx;
        uint256 capStart;
        uint256 capEnd;
        uint32 rampSecs;
        uint64 openTs;
        uint64 unlockTs;
        uint8 hoursStart;
        uint8 hoursEnd;
        uint8 weekdayMask; // bit 0 = Monday
        uint256 lot;
    }

    // refusals, in rule order; the site turns these into words
    error NotOpenYet();
    error OverMaxTx();
    error OverWalletCap();
    error OutsideHours();
    error ClosedToday();
    error LockedUp();
    error NotWholeLot();
    error BadClaims();
    error BadText();
    error OnlyPad();

    address public pad;
    /// @notice The coin's Uniswap v3 pool (fixed address, created by the pad's first Snowball roll).
    address public pool;
    address public creator;
    uint64 public launched;
    string public metadataURI;
    Claims private _claims;

    event Configured(address indexed pad, address indexed creator, uint256 supply, uint32 flags);

    /// @dev The implementation itself can never be initialized; only clones are.
    constructor() { _disableInitializers(); }

    function initialize(
        string calldata name_,
        string calldata symbol_,
        string calldata uri_,
        uint256 supply,
        address creator_,
        address pool_,
        Claims calldata claims_
    ) external initializer {
        if (bytes(name_).length == 0 || bytes(name_).length > 32 || bytes(symbol_).length == 0 || bytes(symbol_).length > 10 || bytes(uri_).length > 200) revert BadText();
        __ERC20_init(name_, symbol_);
        pad = msg.sender;
        creator = creator_;
        pool = pool_;
        launched = uint64(block.timestamp);
        metadataURI = uri_;
        _validate(claims_, supply);
        _claims = claims_;
        _mint(msg.sender, supply);
        emit Configured(msg.sender, creator_, supply, claims_.flags);
    }

    /// @dev Refuses rule sets that can't trade or that would trap buyers.
    function _validate(Claims memory c, uint256 supply) private view {
        uint32 f = c.flags;
        bool ok = f & ~ALL_FLAGS == 0
            && (f & MAX_TX == 0 || (c.maxTx > 0 && c.maxTx <= supply))
            && (f & WALLET_CAP == 0 || (c.capStart > 0 && c.capEnd >= c.capStart && c.capEnd <= supply))
            && (f & OPEN_AT == 0 || c.openTs <= block.timestamp + MAX_OPEN_DELAY)
            && (f & HOURS == 0 || (c.hoursStart < 24 && c.hoursEnd < 24 && c.hoursStart != c.hoursEnd))
            && (f & WEEKDAYS == 0 || c.weekdayMask & 0x7f != 0)
            && (f & LOCKUP == 0 || c.unlockTs <= block.timestamp + MAX_LOCKUP)
            && (f & LOTS == 0 || (c.lot > 0 && c.lot <= supply
                && (f & MAX_TX == 0 || c.lot <= c.maxTx)
                && (f & WALLET_CAP == 0 || c.lot <= c.capStart)));
        if (!ok) revert BadClaims();
    }

    // ── views ────────────────────────────────────────────────────────────────
    function claims() external view returns (Claims memory) { return _claims; }

    /// @notice Where the coin trades: the pad's bonding curve and the coin's Uniswap v3 pool.
    function venues() external view returns (address[] memory v) { v = new address[](2); v[0] = pad; v[1] = pool; }

    /// @notice The wallet cap at `t`: capStart rising in a straight line to capEnd over rampSecs.
    function capAt(uint256 t) public view returns (uint256) {
        return _capAt(_claims, t);
    }

    function _capAt(Claims memory c, uint256 t) private view returns (uint256) {
        if (c.rampSecs == 0 || c.capEnd <= c.capStart) return c.capEnd > c.capStart ? c.capEnd : c.capStart;
        uint256 el = t > launched ? t - launched : 0;
        if (el > c.rampSecs) el = c.rampSecs;
        return c.capStart + ((c.capEnd - c.capStart) * el) / c.rampSecs;
    }

    /// @notice What the token would say to a transfer right now: 0 = passes, else the rule number (1-7) that refuses it.
    function wouldRefuse(address from, address to, uint256 amount) external view returns (uint8) {
        return _check(from, to, amount, from == to ? balanceOf(to) : balanceOf(to) + amount);
    }

    // ── the heart of it ─────────────────────────────────────────────────────
    function _check(address from, address to, uint256 amount, uint256 toBalanceAfter) private view returns (uint8) {
        // Snowball: the pad adding liquidity, trading the pool back to its curve price, and collecting its fees
        if ((from == pad && to == pool) || (from == pool && to == pad)) return 0;
        Claims memory c = _claims;
        uint32 f = c.flags;
        if (f == 0) return 0;
        uint256 t = block.timestamp;
        if (f & OPEN_AT != 0 && t < c.openTs) return 3;
        if (f & LOCKUP != 0 && t < c.unlockTs && from != pad && from != pool) return 6;
        if (f & HOURS != 0) {
            uint256 h = (t % 86400) / 3600;
            bool open = c.hoursStart < c.hoursEnd ? (h >= c.hoursStart && h < c.hoursEnd) : (h >= c.hoursStart || h < c.hoursEnd);
            if (!open) return 4;
        }
        if (f & WEEKDAYS != 0) {
            uint256 wd = (t / 86400 + 3) % 7; // 1970-01-01 was a Thursday; Monday = 0
            if (c.weekdayMask & (1 << wd) == 0) return 5;
        }
        if (f & MAX_TX != 0 && amount > c.maxTx) return 1;
        if (f & LOTS != 0 && amount % c.lot != 0) return 7;
        if (f & WALLET_CAP != 0 && to != pad && to != pool && toBalanceAfter > _capAt(c, t)) return 2;
        return 0;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint8 r = _check(from, to, value, from == to ? balanceOf(to) : balanceOf(to) + value);
            if (r != 0) {
                if (r == 1) revert OverMaxTx();
                if (r == 2) revert OverWalletCap();
                if (r == 3) revert NotOpenYet();
                if (r == 4) revert OutsideHours();
                if (r == 5) revert ClosedToday();
                if (r == 6) revert LockedUp();
                revert NotWholeLot();
            }
        }
        super._update(from, to, value);
    }

    /// @notice Lets the pad take tokens a seller is selling to its curve, so selling needs no approval.
    ///         Only the pad can call it, and the pad only ever passes the seller (msg.sender of its sell).
    ///         Rules still apply: this goes through _update like any transfer.
    function padPull(address from, uint256 amount) external {
        if (msg.sender != pad) revert OnlyPad();
        _transfer(from, pad, amount);
    }

    /// @notice Burns coins the pad bought back from its own curve. Only the pad, only its own balance.
    function padBurn(uint256 amount) external {
        if (msg.sender != pad) revert OnlyPad();
        _burn(pad, amount);
    }
}
