// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";

interface IStagePad { function stageOf(address token) external view returns (uint8); function drop() external view returns (address); }
interface ILatchPairPad { function latchV6() external view returns (address); function zap() external view returns (address); function latchPairPool(address) external view returns (bool); }

interface IRedLight { function cfg(address coin) external view returns (uint64 start, uint32 open, uint32 closed); }

interface ILatchRule {
    function configure(bytes calldata params) external;
    function check(address from, address to, uint256 amount, uint8 kind, uint256 fromBal, uint256 toBal) external returns (bool);
    function wouldPass(address coin, address from, address to, uint256 amount, uint8 kind, uint256 fromBal, uint256 toBal) external view returns (bool);
}

/// @title LatchTokenV6
/// @notice The v6 edition: everything LatchTokenV5 does, plus
///         - vault v2 (LatchPQVaultFactoryV2's clones) counts as a wallet, like a v1 vault;
///         - VAULTS_ONLY, a rule set at launch and kept for good: the coin can only be held by Latch vaults (v1 or v2),
///           its own curve and pool, Latch's contracts (the Hub, locks, alliances, the drop) and the burn address. The
///           check runs on every transfer, whoever sends it, the drop included, so no ordinary key can hold the coin.
/// @notice The v5 edition: its wallet test also counts Latch vaults and 0xef01 delegated accounts as wallets
///         (see _isWallet). Otherwise as the v4 edition: everything LatchTokenV3 does, and each rule module can be switched on at one of the coin's
///         market-cap stages and off at a later one (the pad says which stage the coin has reached; stages only
///         move up). The pad may fund Latch's own contracts (the holder drop) at launch whatever the time rules say.
/// @notice The v3 edition of the paired Latch coin: everything LatchTokenPair does, plus up to six rule modules
///         picked at launch from Latch's fixed library (LatchRules.sol), checked inside every buy, sell and
///         wallet-to-wallet transfer, and Latch's own contracts (the Hub, locks, alliances, the burn address) exempt
///         from the per-wallet rules so the coin always works with them.
/// @notice Paired edition of LatchToken (same seven rules, same Snowball pool exemptions as
///         LatchTokenSnowball; its pool is coin/pair-token). It also keeps track of who has held at
///         least 1% of the circulating supply for a whole 30-minute window, so the pad can pay those
///         holders their share of the coin's fees, in the pair token.
/// @dev    Rewards bookkeeping: a holder joins the list when they rise to the threshold (or anyone calls
///         register for them) and counts from the next full window. For each member the token keeps the
///         lowest balance it reached in the current window and in the one before, so a payout can tell who
///         held the threshold the whole time. The threshold is 1% of the circulating supply (total minus
///         the pad's curve, the pool and the burn address), fixed at each window's start. The pad, the
///         pool, the creator, the Latch treasury and the burn address never earn.
/// @notice An ERC-20 whose rules ("claims") are written at launch and checked
///         on every transfer, from any wallet, router or contract. A transfer
///         that breaks a rule reverts. Rules can never be changed.
/// @dev    LatchPad creates each token as a minimal clone (EIP-1167) of one implementation
///         and initializes it once; the pad holds the whole supply on its bonding curve.
///         Rules bind everyone the same way, the creator included. The only exception is
///         the pad itself: it may hold past the wallet cap and send during a lock-up, so the
///         curve can sell to buyers. Lock-ups and opening times are bounded so a coin can
///         never be launched as a trap.
contract LatchTokenV6 is ERC20Upgradeable {
    /// @notice Code hash of a Latch post-quantum vault (an EIP-1167 clone of the vault implementation). Vaults count as
    ///         wallets: they earn holder rewards and pass wallet-only rules like an EOA with the same balance.
    bytes32 public immutable VAULT_CLONE_CODEHASH;
    /// @notice Code hash of a vault v2 clone (LatchPQVaultFactoryV2's implementation).
    bytes32 public immutable VAULT2_CLONE_CODEHASH;
    /// @notice Latch's red light rule (RuleRedLight in the pad's rule library): its cycle closes buys and sells.
    address public immutable RED_LIGHT;
    /// @notice LatchLocks. Exempt like Latch's other contracts, but it can't hold a vaults-only coin: a lock is an NFT
    ///         any wallet can hold, so locked coins would answer to an ordinary key (audits/24 M-1).
    address public immutable LOCKS;

    // rule flags (same bits as site/js/chain.js)
    uint32 public constant MAX_TX = 1 << 0;
    uint32 public constant WALLET_CAP = 1 << 1;
    uint32 public constant OPEN_AT = 1 << 2;
    uint32 public constant HOURS = 1 << 3;
    uint32 public constant WEEKDAYS = 1 << 4;
    uint32 public constant LOCKUP = 1 << 5;
    uint32 public constant LOTS = 1 << 6;
    /// @notice Only vaults (v1 or v2), the coin's venues, Latch's contracts and the burn address can hold the coin.
    uint32 public constant VAULTS_ONLY = 1 << 7;
    uint32 public constant ALL_FLAGS = (1 << 8) - 1;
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
    error NothingToSettle();
    error RuleRefused(uint8 index);
    error NotAVault();
    error BadRules();

    address public pad;
    /// @notice The coin's Uniswap v3 pool (coin/pair token, 1%; fixed address, created by the pad's first Snowball roll).
    address public pool;
    address public treasury;

    // ── holder rewards ─────────────────────────────────────────────────────
    uint256 public constant WINDOW = 30 minutes;
    uint256 public constant MAX_MEMBERS = 120; // at most 100 can hold 1% at once; the rest is slack
    address private constant DEAD = 0x000000000000000000000000000000000000dEaD;
    struct Member { uint64 win; uint64 idx1; uint256 low; uint256 prevLow; }
    mapping(address => Member) private _m;
    address[] private _members;
    uint64 public thresholdWindow;
    uint256 public threshold; // for window thresholdWindow
    uint256 public prevThreshold; // for the window before it
    uint64 public settledWindow; // the last window the pad has paid out (or skipped)
    address public creator;
    uint64 public launched;
    string public metadataURI;
    Claims private _claims;
    uint256 public constant MAX_RULES = 6;
    uint8 private constant BUY = 1;
    uint8 private constant SELL = 2;
    uint8 private constant MOVE = 3;
    uint8 private constant RECEIVE = 4;
    uint8 private constant DEPOSIT = 5;
    address[] private _rules;
    mapping(address => bool) public exempt; // Latch's contracts and the burn address
    uint16[] private _windows; // per rule: (fromStage << 8) | untilStage (untilStage 0 = never ends)
    bool private _staged; // whether any rule has a window other than "from launch, forever"
    /// @notice LatchDrop, which pays out the coin's holder drop. Its claims pass every rule; the time rules and rule
    ///         modules apply to whatever the holder does with the coins afterwards.
    address public drop;

    event Configured(address indexed pad, address indexed creator, uint256 supply, uint32 flags);

    /// @dev The implementation itself can never be initialized; only clones are.
    constructor(bytes32 vaultCloneCodehash, bytes32 vault2CloneCodehash, address redLight, address locks) {
        VAULT_CLONE_CODEHASH = vaultCloneCodehash;
        VAULT2_CLONE_CODEHASH = vault2CloneCodehash;
        RED_LIGHT = redLight;
        LOCKS = locks;
        _disableInitializers();
    }

    function initialize(
        string calldata name_,
        string calldata symbol_,
        string calldata uri_,
        uint256 supply,
        address creator_,
        address pool_,
        address treasury_,
        Claims calldata claims_,
        address[] calldata rules_,
        bytes[] calldata params_,
        uint16[] calldata windows_,
        address[] calldata exempt_
    ) external initializer {
        if (bytes(name_).length == 0 || bytes(name_).length > 32 || bytes(symbol_).length == 0 || bytes(symbol_).length > 10 || bytes(uri_).length > 200) revert BadText();
        __ERC20_init(name_, symbol_);
        pad = msg.sender;
        drop = IStagePad(msg.sender).drop();
        creator = creator_;
        pool = pool_;
        treasury = treasury_;
        settledWindow = uint64(block.timestamp / WINDOW);
        launched = uint64(block.timestamp);
        metadataURI = uri_;
        _validate(claims_, supply);
        _claims = claims_;
        if (rules_.length > MAX_RULES || rules_.length != params_.length || rules_.length != windows_.length) revert BadRules();
        for (uint256 i; i < exempt_.length; ++i) exempt[exempt_[i]] = true;
        exempt[DEAD] = true;
        _mint(msg.sender, supply);
        for (uint256 i; i < rules_.length; ++i) {
            for (uint256 j; j < i; ++j) if (rules_[j] == rules_[i]) revert BadRules();
            _rules.push(rules_[i]);
            _windows.push(windows_[i]);
            if (windows_[i] != 0) _staged = true;
            ILatchRule(rules_[i]).configure(params_[i]);
        }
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
            && (f & VAULTS_ONLY == 0 || VAULT2_CLONE_CODEHASH != bytes32(0)) // no vaults-only coin before vault v2 can trade it
            && (f & LOTS == 0 || (c.lot > 0 && c.lot <= supply
                && (f & MAX_TX == 0 || c.lot <= c.maxTx)
                && (f & WALLET_CAP == 0 || c.lot <= c.capStart)));
        if (!ok) revert BadClaims();
    }

    // ── views ────────────────────────────────────────────────────────────────
    function claims() external view returns (Claims memory) { return _claims; }

    /// @notice The rule modules this coin checks, in order (their settings live in each module, keyed by this coin).
    function rules() external view returns (address[] memory) { return _rules; }
    function ruleCount() external view returns (uint256) { return _rules.length; }
    /// @notice Per rule, in order: (fromStage << 8) | untilStage. A rule checks transfers while the coin's stage is
    ///         at least fromStage and (if untilStage isn't 0) below untilStage.
    function ruleWindows() external view returns (uint16[] memory) { return _windows; }

    /// @notice Whether rule `i` (0-based) is switched on right now.
    function ruleActive(uint256 i) external view returns (bool) { return _on(i, _stageNow()); }

    function _stageNow() private view returns (uint8) { return _staged ? IStagePad(pad).stageOf(address(this)) : 0; }

    function _on(uint256 i, uint8 stage) private view returns (bool) {
        uint16 w = _windows[i];
        if (w == 0) return true;
        uint8 from = uint8(w >> 8);
        uint8 until = uint8(w);
        return stage >= from && (until == 0 || stage < until);
    }

    /// @dev A wallet: no code, a protocol delegation designator (code starting 0xef01: EIP-7702, and the 7851/8164 drafts),
    ///      or a Latch vault. Anything else with code is a venue (the curve, a pool, a router). Elysium refuses created code
    ///      starting 0xEF other than Stylus (0xEFF0...), so no contract can pose as 0xef01; Stylus code is a venue.
    ///      A delegated (EIP-7702) account runs its delegate's code, so it can act as a market. Coins moving between
    ///      it and a wallet are wallet-to-wallet moves, which the buy- and sell-only modules (holder gate, FOMO buys,
    ///      red light, Latch-only) do not see; the venue lock and the allowlist still apply. v4 is the same.
    function _isWallet(address a) private view returns (bool) {
        uint256 size;
        assembly ("memory-safe") { size := extcodesize(a) }
        if (size == 0) return true;
        if (size >= 2) {
            uint256 head;
            assembly ("memory-safe") { let p := mload(0x40) extcodecopy(a, p, 0, 2) head := shr(240, mload(p)) }
            if (head == 0xef01) return true;
        }
        return _isVault(a);
    }

    function _isVault(address a) private view returns (bool) {
        bytes32 h = a.codehash;
        return h == VAULT_CLONE_CODEHASH || h == VAULT2_CLONE_CODEHASH;
    }

    /// @notice Whether `a` may receive the coin: always, unless the coin is VAULTS_ONLY; then only a vault (v1 or v2),
    ///         the coin's curve or pool, the drop, Latch's contracts except LatchLocks, or the burn address. The new LATCH (the pad's
    ///         latchV6) may also sit in the pools of the coins paired with it and in the pad's zap, which passes it
    ///         straight on within one transaction.
    function canHold(address a) public view returns (bool) {
        return _claims.flags & VAULTS_ONLY == 0 || a == pad || a == pool || a == drop || (exempt[a] && a != LOCKS) || _isVault(a) || _latchHolder(a);
    }

    /// @dev The pools this coin may move in or out of only with the pad on the other side: its own pool and, while
    ///      it is the new LATCH, the pools of the coins paired with it.
    function _padOnly(address a) private view returns (bool) {
        if (a == pool) return true;
        if (a == pad || a == drop || _isVault(a)) return false;
        ILatchPairPad p = ILatchPairPad(pad);
        return p.latchV6() == address(this) && p.latchPairPool(a);
    }

    function _latchHolder(address a) private view returns (bool) {
        ILatchPairPad p = ILatchPairPad(pad);
        return p.latchV6() == address(this) && (a == p.zap() || p.latchPairPool(a));
    }

    /// @dev BUY = from the coin's curve or pool to anyone, or from any other contract (another DEX) to a wallet;
    ///      SELL = from anyone to the curve or pool, or from a wallet to another contract; MOVE = wallet to wallet;
    ///      RECEIVE = from one of Latch's contracts to anyone but the curve or pool (a lock withdrawn);
    ///      DEPOSIT = from a wallet or a contract into one of Latch's contracts or the burn address (only the blocklist
    ///      checks it). 0 = the modules don't run: curve and pool between themselves, the curve, pool or Latch's own
    ///      contracts paying into Latch's contracts, and contract to contract elsewhere.
    function _kind(address from, address to) private view returns (uint8) {
        bool fv = from == pad || from == pool;
        bool tv = to == pad || to == pool;
        if (fv && tv) return 0;
        if (exempt[to]) return fv || exempt[from] ? 0 : DEPOSIT;
        if (exempt[from]) return tv ? 0 : RECEIVE;
        if (fv) return BUY;
        if (tv) return SELL;
        bool fw = _isWallet(from);
        bool tw = _isWallet(to);
        if (fw && tw) return MOVE;
        if (tw) return BUY;
        if (fw) return SELL;
        return 0;
    }

    /// @notice Which rule module (1-based index into rules()) would refuse this transfer right now, or 0.
    function wouldRefuseRule(address from, address to, uint256 amount) external view returns (uint8) {
        uint8 k = from == drop ? 0 : _kind(from, to);
        if (k == 0) return 0;
        uint256 fb = balanceOf(from);
        uint256 tb = from == to ? balanceOf(to) : balanceOf(to) + amount;
        uint8 st = _stageNow();
        for (uint256 i; i < _rules.length; ++i) if (_on(i, st) && !ILatchRule(_rules[i]).wouldPass(address(this), from, to, amount, k, fb, tb)) return uint8(i + 1);
        return 0;
    }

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

    /// @notice Whether the coin's time rules let holders sell at every moment from `since` until now (`since` at most an
    ///         hour back): its opening time, lock-up, trading hours, weekdays and, while switched on, the red light. The
    ///         pad moves a stage only after a full hold of such time, so a closure can't keep sellers from stopping it.
    function sellsOpenSince(uint256 since) external view returns (bool) {
        uint256 t = block.timestamp;
        if (since > t || t - since > 1 hours) return false;
        Claims memory c = _claims;
        uint32 f = c.flags;
        if (f & OPEN_AT != 0 && since < c.openTs) return false;
        if (f & LOCKUP != 0 && since < c.unlockTs) return false;
        // hours and weekdays close for whole hours and days, so within an hour both ends decide it
        if (f & HOURS != 0 && !(_inHours(c, since) && _inHours(c, t))) return false;
        if (f & WEEKDAYS != 0 && !(_onDay(c, since) && _onDay(c, t))) return false;
        uint8 st = _stageNow();
        for (uint256 i; i < _rules.length; ++i) {
            if (_rules[i] != RED_LIGHT || !_on(i, st)) continue;
            (uint64 start, uint32 open, uint32 closed) = IRedLight(RED_LIGHT).cfg(address(this));
            uint256 cycle = uint256(open) + closed;
            if (cycle == 0) continue;
            uint256 into = (t - start) % cycle; // green while into < open; this green phase began `into` seconds ago
            if (into >= open || into < t - since) return false;
        }
        return true;
    }

    function _inHours(Claims memory c, uint256 t) private pure returns (bool) {
        uint256 h = (t % 86400) / 3600;
        return c.hoursStart < c.hoursEnd ? (h >= c.hoursStart && h < c.hoursEnd) : (h >= c.hoursStart || h < c.hoursEnd);
    }

    function _onDay(Claims memory c, uint256 t) private pure returns (bool) {
        return c.weekdayMask & (1 << ((t / 86400 + 3) % 7)) != 0; // 1970-01-01 was a Thursday; Monday = 0
    }

    // ── the heart of it ─────────────────────────────────────────────────────
    function _check(address from, address to, uint256 amount, uint256 toBalanceAfter) private view returns (uint8) {
        // Snowball: the pad adding liquidity, trading the pool back to its curve price, and collecting its fees
        if ((from == pad && to == pool) || (from == pool && to == pad)) return 0;
        if (from == pad && exempt[to] && block.timestamp == launched) return 0; // the pad funding the holder drop at launch
        if (from == drop) return 0; // holder-drop claims
        Claims memory c = _claims;
        uint32 f = c.flags;
        if (f == 0) return 0;
        uint256 t = block.timestamp;
        if (f & OPEN_AT != 0 && t < c.openTs) return 3;
        if (f & LOCKUP != 0 && t < c.unlockTs && from != pad && from != pool && !(exempt[from] && to == DEAD)) return 6;
        if (f & HOURS != 0 && !_inHours(c, t)) return 4;
        if (f & WEEKDAYS != 0 && !_onDay(c, t)) return 5;
        if (exempt[from] || exempt[to]) return 0; // Latch's own contracts: buybacks, locks, the floor
        if (f & MAX_TX != 0 && amount > c.maxTx) return 1;
        if (f & LOTS != 0 && amount % c.lot != 0) return 7;
        if (f & WALLET_CAP != 0 && to != pad && to != pool && toBalanceAfter > _capAt(c, t)) return 2;
        return 0;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            if (!canHold(to)) revert NotAVault();
            // A VAULTS_ONLY coin enters and leaves its pools only through the pad (review 24a M-1). Anyone can open a
            // Uniswap position on a pool, and a position whose range the price crosses fills with this coin; its NFT
            // could then pay the coin to a plain wallet. With this check a pool pays the coin only to the pad, so a
            // position opened by anyone else can never collect it, and nobody but the pad can swap on these pools.
            if (_claims.flags & VAULTS_ONLY != 0 && ((from != pad && _padOnly(to)) || (to != pad && _padOnly(from)))) revert NotAVault();
        }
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
        if (from == address(0) || to == address(0)) { super._update(from, to, value); return; }
        _touchThreshold();
        uint256 fb = balanceOf(from);
        uint256 tb = balanceOf(to);
        uint8 k = _rules.length == 0 || value == 0 || from == drop ? 0 : _kind(from, to);
        if (k != 0) {
            uint256 tAfter = from == to ? tb : tb + value;
            uint8 st = _stageNow();
            for (uint256 i; i < _rules.length; ++i) if (_on(i, st) && !ILatchRule(_rules[i]).check(from, to, value, k, fb, tAfter)) revert RuleRefused(uint8(i + 1));
        }
        super._update(from, to, value);
        if (from != to) {
            _track(from, fb, fb - value);
            _track(to, tb, tb + value);
        }
    }

    // ── holder rewards ─────────────────────────────────────────────────────
    function _circulating() private view returns (uint256) {
        uint256 out = balanceOf(pad) + balanceOf(pool) + balanceOf(DEAD);
        uint256 t = totalSupply();
        return t > out ? t - out : 0;
    }

    /// @dev Fixes the current window's threshold the first time anything happens in it. Nothing moved since
    ///      the last touch, so the supply now is the supply at the window's start (and through any idle windows).
    function _touchThreshold() private {
        uint64 c = uint64(block.timestamp / WINDOW);
        if (thresholdWindow == c) return;
        uint256 now_ = _circulating() / 100;
        if (now_ == 0) now_ = 1;
        prevThreshold = thresholdWindow + 1 == c ? threshold : now_;
        threshold = now_;
        thresholdWindow = c;
    }

    /// @dev Pools, routers and other contracts never earn (their share would be stuck or go to the wrong people);
    ///      plain wallets, delegated (0xef01) wallets and Latch vaults do.
    function _excluded(address a) private view returns (bool) {
        if (a == pad || a == pool || a == creator || a == treasury || a == DEAD) return true;
        return !_isWallet(a);
    }

    /// @dev To join, a holder needs 1% of the supply circulating right now as well as at the window's start, so
    ///      dust can't fill the list while the supply is still small.
    function _joinBar() private view returns (uint256 bar) {
        bar = _circulating() / 100;
        if (bar < threshold) bar = threshold;
    }

    /// @dev Moves a member's lows into window `c`; `bal` is their balance before anything changes in `c`.
    function _roll(Member storage m, uint64 c, uint256 bal) private {
        if (m.win == c) return;
        m.prevLow = m.win + 1 == c ? m.low : bal; // no change in the window before: it held `bal` throughout
        m.low = bal;
        m.win = c;
    }

    /// @dev The lowest balance `a` held during window `w`, which has ended; valid for w >= now's window - 1.
    function _lowIn(Member storage m, uint64 w, uint256 bal) private view returns (uint256) {
        if (m.win == w) return m.low;
        if (m.win == w + 1) return m.prevLow;
        return bal; // nothing changed since before w
    }

    function _track(address a, uint256 before, uint256 after_) private {
        if (_excluded(a)) return;
        uint64 c = uint64(block.timestamp / WINDOW);
        Member storage m = _m[a];
        if (m.idx1 != 0) {
            _roll(m, c, before);
            if (after_ < m.low) m.low = after_;
            if (after_ < threshold) {
                // stay listed only while the window just ended may still be owed to this holder
                bool owed = settledWindow + 1 < c && _lowIn(m, c - 1, before) >= prevThreshold;
                if (!owed) _remove(a);
            }
        } else if (after_ >= threshold && after_ >= _joinBar()) {
            _add(a, c);
        }
    }

    function _add(address a, uint64 c) private {
        if (_members.length >= MAX_MEMBERS) {
            // full: make room by dropping someone who no longer holds the bar and isn't owed the last window
            uint256 bar = _joinBar();
            bool unsettled = settledWindow + 1 < c;
            address out;
            for (uint256 i; i < _members.length; ++i) {
                address x = _members[i];
                uint256 b = balanceOf(x);
                if (b < bar && !(unsettled && _lowIn(_m[x], c - 1, b) >= prevThreshold)) { out = x; break; }
            }
            if (out == address(0)) return;
            _remove(out);
        }
        _members.push(a);
        // counts from the next full window
        _m[a] = Member({win: c, idx1: uint64(_members.length), low: 0, prevLow: 0});
    }

    function _remove(address a) private {
        uint256 i = _m[a].idx1 - 1;
        address last = _members[_members.length - 1];
        _members[i] = last;
        _m[last].idx1 = uint64(i + 1);
        _members.pop();
        delete _m[a];
    }

    /// @notice Adds a holder who already holds the threshold to the rewards list (normally that happens on
    ///         their next transfer). Anyone can call it for anyone; they count from the next full window.
    function register(address a) external {
        _touchThreshold();
        if (!_excluded(a) && _m[a].idx1 == 0 && balanceOf(a) >= threshold && balanceOf(a) >= _joinBar()) _add(a, uint64(block.timestamp / WINDOW));
    }

    /// @notice The holders on the rewards list right now (not all of them have earned yet).
    function members() external view returns (address[] memory) { return _members; }

    /// @notice Whether `a` is on the list, and the lowest balance it has held in the current window so far.
    function memberInfo(address a) external view returns (bool listed, uint256 lowThisWindow) {
        Member storage m = _m[a];
        if (m.idx1 == 0) return (false, 0);
        uint64 c = uint64(block.timestamp / WINDOW);
        return (true, m.win == c ? m.low : balanceOf(a));
    }

    /// @notice Called by the pad when it pays out: returns who held the threshold for the whole window that just
    ///         ended, weighted by the least they held in it, and drops members now below the threshold.
    ///         A window that wasn't paid out before the next one ended is skipped; its pot rolls forward.
    function settle() external returns (uint64 w, address[] memory holders, uint256[] memory weights, uint256 total) {
        if (msg.sender != pad) revert OnlyPad();
        uint64 c = uint64(block.timestamp / WINDOW);
        w = c - 1;
        if (w <= settledWindow) revert NothingToSettle();
        _touchThreshold();
        uint256 n = _members.length;
        holders = new address[](n);
        weights = new uint256[](n);
        uint256 k;
        for (uint256 i = n; i > 0; --i) {
            address a = _members[i - 1];
            Member storage m = _m[a];
            uint256 bal = balanceOf(a);
            uint256 lo = _lowIn(m, w, bal);
            // a member that joined during w has low 0 for w; joined in c: win == c with prevLow 0
            bool gone = _excluded(a); // e.g. a contract deployed at an address that joined while it was empty
            if (!gone && lo >= prevThreshold && lo > 0) { holders[k] = a; weights[k] = lo; total += lo; ++k; }
            if (gone || bal < threshold) _remove(a);
        }
        assembly ("memory-safe") { mstore(holders, k) mstore(weights, k) }
        settledWindow = w;
    }

    /// @notice Lets the pad take tokens a seller is selling to its curve, so selling needs no approval.
    ///         Only the pad can call it, and the pad only ever passes the seller: msg.sender of its sell, or the caller
    ///         of its zap (sellFor, which only the zap can call).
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
