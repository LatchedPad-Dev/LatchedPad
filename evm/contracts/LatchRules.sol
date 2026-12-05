// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title Latch rule modules
/// @notice Each module is one rule a Latch v3 coin can pick at launch, with its own settings. The coin calls its
///         modules inside every transfer that isn't between its own venues or Latch's contracts. A module keeps its
///         settings and state per coin (keyed by the calling coin), is configured once by that coin at launch, and
///         can never be changed afterwards. No owner, no admin.
///         Kinds: BUY = from the coin's curve, its pool or any other contract (another DEX, a router) to a wallet;
///         SELL = from a wallet to any of those; MOVE = wallet to wallet; RECEIVE = from one of Latch's contracts (a
///         lock being withdrawn) to a wallet, which only the receiver-side rules (blocklist, allowlist, wallets only)
///         check. Selling is never blocked for longer than a bounded time by any module, except for wallets a
///         coin's blocklist names.

interface IERC20R { function balanceOf(address) external view returns (uint256); function totalSupply() external view returns (uint256); }
struct ClaimsR { uint32 flags; uint256 maxTx; uint256 capStart; uint256 capEnd; uint32 rampSecs; uint64 openTs; uint64 unlockTs; uint8 hoursStart; uint8 hoursEnd; uint8 weekdayMask; uint256 lot; }
interface ICoinR { function totalSupply() external view returns (uint256); function pad() external view returns (address); function pool() external view returns (address); function exempt(address) external view returns (bool); function claims() external view returns (ClaimsR memory); }

abstract contract LatchRule {
    uint8 public constant BUY = 1;
    uint8 public constant SELL = 2;
    uint8 public constant MOVE = 3;
    uint8 public constant RECEIVE = 4;
    uint8 public constant DEPOSIT = 5;

    mapping(address coin => bool) public configured;

    error AlreadyConfigured();
    error BadParams();

    /// @notice Called once by the coin at launch with this rule's settings.
    function configure(bytes calldata params) external {
        if (configured[msg.sender]) revert AlreadyConfigured();
        configured[msg.sender] = true;
        _configure(msg.sender, params);
    }

    /// @notice Called by the coin inside a transfer: whether it passes, recording what the rule needs to remember.
    function check(address from, address to, uint256 amount, uint8 kind, uint256 fromBal, uint256 toBal) external returns (bool ok) {
        ok = _ok(msg.sender, from, to, amount, kind, fromBal, toBal);
        if (ok) _record(msg.sender, from, to, amount, kind, fromBal, toBal);
    }

    /// @notice What `check` would say for `coin`, without recording anything (for the site's preview).
    function wouldPass(address coin, address from, address to, uint256 amount, uint8 kind, uint256 fromBal, uint256 toBal) external view returns (bool) {
        return _ok(coin, from, to, amount, kind, fromBal, toBal);
    }

    function _configure(address coin, bytes calldata params) internal virtual;
    function _ok(address coin, address from, address to, uint256 amount, uint8 kind, uint256 fromBal, uint256 toBal) internal view virtual returns (bool);
    function _record(address coin, address from, address to, uint256 amount, uint8 kind, uint256 fromBal, uint256 toBal) internal virtual {}

    /// @dev Whether `a` is the coin's own curve or pool.
    function _venue(address coin, address a) internal view returns (bool) { return a == ICoinR(coin).pad() || a == ICoinR(coin).pool(); }

    /// @dev A timestamp averaged by amount: what `bal` held before `amount` arrived at `ts` keeps its own time, so a
    ///      speck sent to someone barely moves their clock.
    function _blend(uint256 old, uint256 ts, uint256 amount, uint256 toBal) internal pure returns (uint64) {
        if (toBal == 0) return uint64(ts);
        uint256 prev = toBal > amount ? toBal - amount : 0;
        return uint64((old * prev + ts * (toBal - prev)) / toBal);
    }
}

/// @notice FOMO-only buys: every buy restarts a countdown of `window` seconds. If it runs out with no buy, buying
///         closes for `pause` seconds, then reopens (the next buy starts a new countdown). Selling is never blocked.
contract RuleFomoBuys is LatchRule {
    /// @dev minPpm: a buy must be at least this many millionths of the supply to restart the countdown (0 = any buy),
    ///      so specks can't hold the window open for free
    struct Cfg { uint32 window; uint32 pause; uint32 minPpm; }
    mapping(address => Cfg) public cfg;
    mapping(address => uint64) public lastBuy;

    function _configure(address coin, bytes calldata p) internal override {
        uint32 window; uint32 pause; uint32 minPpm;
        if (p.length == 64) (window, pause) = abi.decode(p, (uint32, uint32));
        else (window, pause, minPpm) = abi.decode(p, (uint32, uint32, uint32));
        if (window < 60 || window > 1 days || pause < 60 || pause > 7 days || minPpm > 100_000) revert BadParams();
        cfg[coin] = Cfg(window, pause, minPpm);
    }

    /// @notice Whether buying is open right now, and when the countdown (or the pause) ends.
    function status(address coin) public view returns (bool open, uint256 until) {
        Cfg memory c = cfg[coin];
        uint256 lb = lastBuy[coin];
        if (lb == 0) return (true, 0);
        if (block.timestamp <= lb + c.window) return (true, lb + c.window);
        uint256 reopen = lb + c.window + c.pause;
        return (block.timestamp >= reopen, reopen);
    }

    function _ok(address coin, address, address, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind != BUY) return true;
        (bool open,) = status(coin);
        return open;
    }

    function _record(address coin, address from, address, uint256 amount, uint8 kind, uint256, uint256) internal override {
        if (kind != BUY || !_venue(coin, from)) return; // only real buys restart it...
        uint32 m = cfg[coin].minPpm;
        if (m != 0 && amount * 1_000_000 < ICoinR(coin).totalSupply() * m) return; // ...and only big enough ones
        lastBuy[coin] = uint64(block.timestamp);
    }
}

/// @notice Sell cooldown: a wallet must wait `secs` after its buys before it can sell or send. The wait is weighed by
///         amount (a speck bought or sent to a wallet barely moves its clock), and coins sent on carry their clock.
contract RuleSellCooldown is LatchRule {
    mapping(address => uint32) public secs;
    mapping(address => mapping(address => uint64)) public lastBuyAt;

    function _configure(address coin, bytes calldata p) internal override {
        uint32 s = abi.decode(p, (uint32));
        if (s < 30 || s > 1 days) revert BadParams();
        secs[coin] = s;
    }

    function _ok(address coin, address from, address, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind != SELL && kind != MOVE) return true;
        return block.timestamp >= lastBuyAt[coin][from] + secs[coin];
    }

    function _record(address coin, address from, address to, uint256 amount, uint8 kind, uint256, uint256 toBal) internal override {
        if (kind == BUY) lastBuyAt[coin][to] = _blend(lastBuyAt[coin][to], block.timestamp, amount, toBal);
        else if (kind == MOVE) lastBuyAt[coin][to] = _blend(lastBuyAt[coin][to], lastBuyAt[coin][from], amount, toBal);
    }
}

/// @notice Daily sell cap: a wallet can sell or send at most `bps` (10% to 100%) of its balance per UTC day (measured
///         at its first sale of the day), and always at least 0.1% of the supply, so every holder can fully exit.
contract RuleDailySellCap is LatchRule {
    struct Day { uint32 day; uint256 base; uint256 out; }
    mapping(address => uint16) public bps;
    mapping(address => mapping(address => Day)) public days_;

    function _configure(address coin, bytes calldata p) internal override {
        uint16 b = abi.decode(p, (uint16));
        if (b < 1_000 || b > 10_000) revert BadParams(); // at least 10% a day
        if (ICoinR(coin).claims().flags & 64 != 0) revert BadParams(); // with whole lots a holder could be left unable to sell one
        bps[coin] = b;
    }

    function _today(address coin, address w, uint256 bal) private view returns (uint256 base, uint256 out) {
        Day memory d = days_[coin][w];
        if (d.day != block.timestamp / 1 days) return (bal, 0);
        return (d.base, d.out);
    }

    function _cap(address coin, uint256 base) private view returns (uint256 cap) {
        cap = (base * bps[coin]) / 10_000;
        uint256 floor_ = IERC20R(coin).totalSupply() / 1000;
        if (cap < floor_) cap = floor_;
    }

    /// @notice What `w` can still sell or send today.
    function left(address coin, address w) external view returns (uint256) {
        (uint256 base, uint256 out) = _today(coin, w, IERC20R(coin).balanceOf(w));
        uint256 cap = _cap(coin, base);
        return cap > out ? cap - out : 0;
    }

    function _ok(address coin, address from, address, uint256 amount, uint8 kind, uint256 fromBal, uint256) internal view override returns (bool) {
        if (kind != SELL && kind != MOVE) return true;
        (uint256 base, uint256 out) = _today(coin, from, fromBal);
        return out + amount <= _cap(coin, base);
    }

    function _record(address coin, address from, address, uint256 amount, uint8 kind, uint256 fromBal, uint256) internal override {
        if (kind != SELL && kind != MOVE) return;
        (uint256 base, uint256 out) = _today(coin, from, fromBal);
        days_[coin][from] = Day(uint32(block.timestamp / 1 days), base, out + amount);
    }
}

/// @notice Anti-bundle: a wallet can buy at most once every `secs`.
contract RuleAntiBundle is LatchRule {
    mapping(address => uint32) public secs;
    mapping(address => mapping(address => uint64)) public lastBuyAt;

    function _configure(address coin, bytes calldata p) internal override {
        uint32 s = abi.decode(p, (uint32));
        if (s < 1 || s > 1 hours) revert BadParams();
        secs[coin] = s;
    }

    function _ok(address coin, address from, address to, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind != BUY || !_venue(coin, from)) return true;
        uint64 lb = lastBuyAt[coin][to];
        return lb == 0 || block.timestamp >= lb + secs[coin];
    }

    function _record(address coin, address from, address to, uint256, uint8 kind, uint256, uint256) internal override {
        if (kind == BUY && _venue(coin, from)) lastBuyAt[coin][to] = uint64(block.timestamp);
    }
}

/// @notice Holder-gated buys: a buyer must hold at least `min` of `gate` (another token, such as LATCH). Liquidity
///         providers in the coin's pool count as buyers when they withdraw.
contract RuleHolderGated is LatchRule {
    struct Cfg { address gate; uint256 min; }
    mapping(address => Cfg) public cfg;

    function _configure(address coin, bytes calldata p) internal override {
        (address gate, uint256 min) = abi.decode(p, (address, uint256));
        if (gate.code.length == 0 || gate == coin || min == 0) revert BadParams();
        (bool ok,) = _held(gate, address(this));
        if (!ok) revert BadParams(); // must answer balanceOf within the gas cap
        cfg[coin] = Cfg(gate, min);
    }

    function _ok(address coin, address, address to, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind != BUY) return true;
        Cfg memory c = cfg[coin];
        (bool ok, uint256 v) = _held(c.gate, to);
        return ok && v >= c.min;
    }

    function _held(address g, address who) private view returns (bool ok, uint256 v) {
        bytes memory data = abi.encodeWithSelector(IERC20R.balanceOf.selector, who);
        uint256 size;
        assembly ("memory-safe") {
            ok := staticcall(50000, g, add(data, 32), mload(data), 0, 0)
            size := returndatasize()
            if gt(size, 31) { returndatacopy(0, 0, 32) v := mload(0) }
        }
        ok = ok && size >= 32;
    }
}

/// @notice Blocklist: listed wallets (up to 50, fixed at launch) can never receive, send, sell, lock or redeem the
///         coin. The coin's curve, its pool and Latch's contracts can't be listed.
contract RuleBlocklist is LatchRule {
    mapping(address => mapping(address => bool)) public blocked;

    function _configure(address coin, bytes calldata p) internal override {
        address[] memory list = abi.decode(p, (address[]));
        if (list.length == 0 || list.length > 50) revert BadParams();
        (address pad, address pool) = (ICoinR(coin).pad(), ICoinR(coin).pool());
        for (uint256 i; i < list.length; ++i) {
            address a = list[i];
            if (a == address(0) || a == pad || a == pool || a == coin || ICoinR(coin).exempt(a)) revert BadParams();
            blocked[coin][a] = true;
        }
    }

    function _ok(address coin, address from, address to, uint256, uint8, uint256, uint256) internal view override returns (bool) {
        return !blocked[coin][from] && !blocked[coin][to];
    }
}

/// @notice Allowlist: only listed wallets (up to 200, fixed at launch) can buy or receive the coin. Anyone holding it
///         can always sell.
contract RuleAllowlist is LatchRule {
    mapping(address => mapping(address => bool)) public allowed;

    function _configure(address coin, bytes calldata p) internal override {
        address[] memory list = abi.decode(p, (address[]));
        if (list.length == 0 || list.length > 200) revert BadParams();
        for (uint256 i; i < list.length; ++i) allowed[coin][list[i]] = true;
    }

    function _ok(address coin, address, address to, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind == DEPOSIT) return true; // locking, redeeming
        if (kind == SELL && _venue(coin, to)) return true; // holders can always sell to the curve or pool
        return allowed[coin][to]; // anything else (a buy, a move, a lock withdrawn, a send to a contract) needs a listed receiver
    }
}

/// @notice Wallets only: only plain wallets (and EIP-7702 wallets) can hold the coin; it can't be sent to any other
///         contract (another DEX, a vault) except its own curve, its pool and Latch's contracts.
contract RuleWalletsOnly is LatchRule {
    function _configure(address, bytes calldata) internal override {}

    function _ok(address coin, address, address to, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind == DEPOSIT || _venue(coin, to)) return true; // selling to its curve or pool, locking, redeeming
        uint256 size;
        assembly ("memory-safe") { size := extcodesize(to) }
        if (size == 0) return true;
        if (size != 23) return false;
        bytes3 head;
        assembly ("memory-safe") { let q := mload(0x40) extcodecopy(to, q, 0, 3) head := mload(q) }
        return head == 0xef0100;
    }
}

/// @notice Venue lock: the coin moves only through its curve, its pool and Latch's contracts (locks, the floor,
///         alliances): no wallet-to-wallet transfers, and no other DEX or contract in between.
contract RuleVenueLock is LatchRule {
    function _configure(address, bytes calldata) internal override {}

    function _ok(address coin, address from, address to, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind == RECEIVE || kind == DEPOSIT) return true; // Latch's contracts are venues too
        return _venue(coin, from) || _venue(coin, to); // only through the curve or the pool: no wallets, no other contracts
    }
}

/// @notice No dust: a balance must be zero or at least `min` (at most 0.1% of the supply).
contract RuleNoDust is LatchRule {
    mapping(address => uint256) public min;

    function _configure(address coin, bytes calldata p) internal override {
        uint256 m = abi.decode(p, (uint256));
        if (m == 0 || m * 1000 > IERC20R(coin).totalSupply()) revert BadParams();
        min[coin] = m;
    }

    function _ok(address coin, address, address, uint256 amount, uint8 kind, uint256 fromBal, uint256 toBal) internal view override returns (bool) {
        uint256 m = min[coin];
        if ((kind == BUY || kind == MOVE) && toBal < m) return false; // the receiver ends with at least the minimum
        if (kind == RECEIVE) return toBal >= m;
        if (kind != BUY) { if (amount > fromBal) return true; uint256 after_ = fromBal - amount; if (after_ != 0 && after_ < m) return false; }
        return true;
    }
}

/// @notice Red light, green light: trading (buys and sells) opens for `open` seconds, then closes for `closed`
///         seconds, on a fixed cycle from launch. Wallet-to-wallet transfers are never stopped.
contract RuleRedLight is LatchRule {
    struct Cfg { uint64 start; uint32 open; uint32 closed; }
    mapping(address => Cfg) public cfg;

    function _configure(address coin, bytes calldata p) internal override {
        (uint32 open, uint32 closed) = abi.decode(p, (uint32, uint32));
        if (open < 5 minutes || open > 1 days || closed < 1 minutes || closed > 1 hours) revert BadParams();
        cfg[coin] = Cfg(uint64(block.timestamp), open, closed);
    }

    /// @notice Whether trading is open now, and when the current phase ends.
    function status(address coin) public view returns (bool green, uint256 until) {
        Cfg memory c = cfg[coin];
        uint256 cycle = uint256(c.open) + c.closed;
        if (cycle == 0) return (true, 0);
        uint256 t = (block.timestamp - c.start) % cycle;
        green = t < c.open;
        until = block.timestamp + (green ? c.open - t : cycle - t);
    }

    function _ok(address coin, address, address, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind != BUY && kind != SELL) return true;
        (bool green,) = status(coin);
        return green;
    }
}

/// @notice Latch-only trading: the coin can only be bought from and sold to its Latch curve (latchedpad.com). Buying
///         or selling through its Uniswap pool, another DEX or a router is refused. Wallet-to-wallet transfers and
///         Latch's contracts (locks, the floor, alliances) work as usual, and the coin's Snowball pool keeps deepening
///         (the pad and the pool trade with each other freely). Selling to the curve never stops.
contract RuleLatchOnly is LatchRule {
    function _configure(address, bytes calldata) internal override {}

    function _ok(address coin, address from, address to, uint256, uint8 kind, uint256, uint256) internal view override returns (bool) {
        if (kind == BUY) return from == ICoinR(coin).pad();
        if (kind == SELL) return to == ICoinR(coin).pad();
        return true;
    }
}
