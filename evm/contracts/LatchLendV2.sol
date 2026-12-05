// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title LatchLendV2: per-token HYPE lender pools behind loans on locked positions, with transferable shares
/// @notice Each token connected to the Latch Hub has its own lender pool. Lenders choose the token whose borrowers they
///         fund: deposit HYPE into that token's pool and earn the interest its borrowers pay. Only LatchLocks borrows,
///         against locked positions of that token, up to 30% of their value above the floor (see LatchLocks). A loan
///         an auction can't fully repay is written off against that token's lenders only; no other pool is touched.
///         The rate follows how much of the pool is lent out: 5% a year when idle, up to 50% when fully lent.
///         A lender can move shares to another address (transferShares) without withdrawing. The vaults made by the
///         current factory withdraw only from LatchLend v1, so a vault can't withdraw shares itself; instead anyone can
///         withdraw a vault's shares to that vault (withdrawFor). A vault's address is known before it is deployed, so
///         shares can reach it early; once it is deployed they can always come out. No owner, no admin.
contract LatchLendV2 {
    struct Market {
        uint256 totalShares;
        uint256 cash; // HYPE here, ready to lend or withdraw
        uint256 borrowShares;
        uint256 index; // 1e18 at the first deposit
        uint64 lastAccrue;
    }

    uint256 public constant BPS = 10_000;
    uint256 public constant BASE_RATE_BPS = 500; // a year
    uint256 public constant SLOPE_BPS = 4_500; // added at 100% lent
    uint256 public constant YEAR = 365 days;
    uint256 private constant VIRTUAL_SHARES = 1e6;

    address public immutable locks;
    /// @notice Code hash of a deployed Latch vault (a clone of the factory's vault implementation); withdrawFor pays such
    ///         an address its shares.
    bytes32 public immutable vaultCodeHash;

    mapping(address token => Market) public markets;
    mapping(address token => mapping(address => uint256)) public sharesOf;
    uint256 private _lock = 1;

    event Deposited(address indexed token, address indexed who, uint256 hype, uint256 shares);
    event Withdrawn(address indexed token, address indexed who, address to, uint256 hype, uint256 shares);
    event Borrowed(address indexed token, address indexed to, uint256 hype, uint256 shares);
    event Repaid(address indexed token, uint256 hype, uint256 shares);
    event SharesTransferred(address indexed token, address indexed from, address indexed to, uint256 shares);
    event WrittenOff(address indexed token, uint256 shares, uint256 hype);

    error Locked();
    error NotLocks();
    error BadAmount();
    error NoCash();
    error PayFailed();
    error NotVault();

    modifier nonReentrant() { if (_lock != 1) revert Locked(); _lock = 2; _; _lock = 1; }
    modifier onlyLocks() { if (msg.sender != locks) revert NotLocks(); _; }

    constructor(address locks_, bytes32 vaultCodeHash_) {
        require(locks_ != address(0) && vaultCodeHash_ != bytes32(0), "params");
        locks = locks_;
        vaultCodeHash = vaultCodeHash_;
    }

    receive() external payable { revert BadAmount(); }

    // ── interest ────────────────────────────────────────────────────────────
    function _idx(Market storage m) private view returns (uint256) { return m.index == 0 ? 1e18 : m.index; }
    function _debtAt(Market storage m, uint256 idx) private view returns (uint256) { return Math.mulDiv(m.borrowShares, idx, 1e18, Math.Rounding.Ceil); }

    /// @notice `token` pool's yearly borrow rate right now, in basis points.
    function rateBps(address token) public view returns (uint256) {
        Market storage m = markets[token];
        uint256 d = _debtAt(m, _idx(m));
        uint256 total = m.cash + d;
        return total == 0 ? BASE_RATE_BPS : BASE_RATE_BPS + (SLOPE_BPS * d) / total;
    }

    /// @notice `token` pool's borrow index with interest up to now.
    function index(address token) public view returns (uint256) {
        Market storage m = markets[token];
        uint256 idx = _idx(m);
        uint256 dt = block.timestamp - m.lastAccrue;
        if (m.lastAccrue == 0 || dt == 0 || m.borrowShares == 0) return idx;
        return idx + Math.mulDiv(idx, rateBps(token) * dt, BPS * YEAR);
    }

    function _accrue(address token) private returns (Market storage m) {
        m = markets[token];
        m.index = index(token);
        m.lastAccrue = uint64(block.timestamp);
    }

    function totalDebt(address token) public view returns (uint256) { return _debtAt(markets[token], index(token)); }
    function totalAssets(address token) public view returns (uint256) { return markets[token].cash + totalDebt(token); }

    /// @notice What `shares` of `token`'s borrowing are worth in HYPE now (rounded up).
    function debtOf(address token, uint256 shares) public view returns (uint256) { return Math.mulDiv(shares, index(token), 1e18, Math.Rounding.Ceil); }

    /// @notice How much `token`'s positions can borrow right now: its pool's free cash.
    function available(address token) external view returns (uint256) { return markets[token].cash; }

    /// @notice A lender's balance in `token`'s pool, in HYPE.
    function balanceOf(address token, address who) external view returns (uint256) { return _toHype(token, sharesOf[token][who]); }

    function _toHype(address token, uint256 shares) private view returns (uint256) {
        return Math.mulDiv(shares, totalAssets(token) + 1, markets[token].totalShares + VIRTUAL_SHARES);
    }

    // ── lenders ─────────────────────────────────────────────────────────────
    /// @notice Lends HYPE to `token`'s borrowers.
    function deposit(address token) external payable nonReentrant returns (uint256 shares) {
        if (msg.value == 0 || token == address(0)) revert BadAmount();
        uint256 assets = totalAssets(token);
        Market storage m = _accrue(token);
        shares = Math.mulDiv(msg.value, m.totalShares + VIRTUAL_SHARES, assets + 1);
        if (shares == 0) revert BadAmount();
        m.totalShares += shares;
        sharesOf[token][msg.sender] += shares;
        m.cash += msg.value;
        emit Deposited(token, msg.sender, msg.value, shares);
    }

    /// @notice Withdraws `shares` from `token`'s pool as HYPE (as much as isn't lent out right now).
    function withdraw(address token, uint256 shares, uint256 minOut, address to) external nonReentrant returns (uint256 out) {
        out = _withdraw(token, msg.sender, shares, minOut, to);
    }

    /// @notice Withdraws `shares` of a deployed Latch vault's balance in `token`'s pool and pays the HYPE to that vault.
    ///         Anyone can call it: the HYPE only ever goes to the vault that owns the shares.
    function withdrawFor(address token, address vault, uint256 shares, uint256 minOut) external nonReentrant returns (uint256 out) {
        if (vault.codehash != vaultCodeHash) revert NotVault();
        out = _withdraw(token, vault, shares, minOut, vault);
    }

    function _withdraw(address token, address owner, uint256 shares, uint256 minOut, address to) private returns (uint256 out) {
        if (shares == 0 || shares > sharesOf[token][owner]) revert BadAmount();
        Market storage m = _accrue(token);
        out = _toHype(token, shares);
        if (out > m.cash) revert NoCash();
        if (out < minOut) revert BadAmount();
        sharesOf[token][owner] -= shares;
        m.totalShares -= shares;
        m.cash -= out;
        emit Withdrawn(token, owner, to, out, shares);
        (bool ok,) = to.call{value: out}("");
        if (!ok) revert PayFailed();
    }

    /// @notice Moves `shares` of `token`'s pool from the caller to `to`. Value and interest move with them.
    function transferShares(address token, address to, uint256 shares) external nonReentrant {
        if (shares == 0 || to == address(0) || to == msg.sender || shares > sharesOf[token][msg.sender]) revert BadAmount();
        sharesOf[token][msg.sender] -= shares;
        sharesOf[token][to] += shares;
        emit SharesTransferred(token, msg.sender, to, shares);
    }

    // ── LatchLocks ──────────────────────────────────────────────────────────
    function borrow(address token, uint256 amount, address to) external onlyLocks nonReentrant returns (uint256 shares) {
        if (amount == 0) revert BadAmount();
        Market storage m = _accrue(token);
        if (amount > m.cash) revert NoCash();
        shares = Math.mulDiv(amount, 1e18, m.index, Math.Rounding.Ceil);
        m.borrowShares += shares;
        m.cash -= amount;
        emit Borrowed(token, to, amount, shares);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert PayFailed();
    }

    /// @notice Repays up to `maxShares` of `token`'s borrowing with the HYPE sent; returns the shares cleared and the
    ///         HYPE used, and refunds the rest to LatchLocks.
    function repay(address token, uint256 maxShares) external payable onlyLocks nonReentrant returns (uint256 burned, uint256 used) {
        Market storage m = _accrue(token);
        uint256 all = Math.mulDiv(maxShares, m.index, 1e18, Math.Rounding.Ceil);
        if (msg.value >= all) { burned = maxShares; used = all; }
        else { burned = Math.mulDiv(msg.value, 1e18, m.index); used = msg.value; }
        if (burned > m.borrowShares) burned = m.borrowShares;
        m.borrowShares -= burned;
        m.cash += used;
        emit Repaid(token, used, burned);
        if (msg.value > used) { (bool ok,) = msg.sender.call{value: msg.value - used}(""); if (!ok) revert PayFailed(); }
    }

    /// @notice A loan an auction couldn't fully repay: the rest is written off against `token`'s lenders.
    function writeOff(address token, uint256 shares) external onlyLocks nonReentrant {
        Market storage m = _accrue(token);
        if (shares > m.borrowShares) shares = m.borrowShares;
        m.borrowShares -= shares;
        emit WrittenOff(token, shares, Math.mulDiv(shares, m.index, 1e18));
    }
}
