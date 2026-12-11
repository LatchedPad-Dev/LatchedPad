// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IHubA2 {
    function isImported(address token) external view returns (bool);
    function stewardOf(address token) external view returns (address);
    function buyFor(address token, address to) external payable returns (uint256 got);
    function deposit(address token, uint16 rewardsBps, uint16 buybackBps, uint16 floorBps, uint16 allianceBps) external payable;
}

interface IERC20A2 { function transfer(address to, uint256 amount) external returns (bool); }

/// @title LatchAlliancesV2: shared treasury and buyback agreements between tokens on Latch Hub v2
/// @notice The stewards of 2 to 5 tokens connected to LatchHubV2 agree on chain: one proposes the members and what
///         happens to the coins the alliance buys back (a share burned, the rest held here in the shared treasury for
///         good), and every other member's steward signs. Once all have signed it's active:
///         - each member's alliance share of its deposits flows into one shared HYPE treasury (anyone can add);
///         - every hour, a quarter of it buys back every member token in equal parts from each token's own pool, under
///           the Hub's price rules, and burns or holds them as agreed (the caller gets 0.5% of what was spent). A
///           member whose buy fails or is out of its price band just sits that hour out; the others still run;
///         - a member can leave 30 days after the alliance started and takes its share of the treasury (in proportion
///           to what it put in) back to its own buybacks. When fewer than two remain it ends, and the last member's
///           share goes to its buybacks.
///         No owner, no admin.
contract LatchAlliancesV2 {
    struct Alliance {
        address proposer;
        uint16 burnBps; // of what's bought back; the rest is held here
        uint64 created;
        uint64 activeSince;
        uint64 lastRun;
        bool active;
        bool ended;
        uint256 treasury; // HYPE
        uint256 spent;
        uint256 runs;
        uint256 totalIn; // sum of members' contributions still in the alliance (for fair shares on leaving)
        address[] members;
    }

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant BPS = 10_000;
    uint256 public constant MIN_MEMBERS = 2;
    uint256 public constant MAX_MEMBERS = 5;
    uint256 public constant RUN_INTERVAL = 1 hours;
    uint256 public constant RUN_BPS = 2_500;
    uint256 public constant MIN_RUN = 0.002 ether;
    uint256 public constant TIP_BPS = 50;
    uint256 public constant MIN_TERM = 30 days;
    uint256 public constant BUY_GAS = 1_500_000; // per member, so one token can't eat a run's gas
    uint256 public constant BURN_GAS = 200_000;

    IHubA2 public immutable hub;

    mapping(uint256 => Alliance) private _a;
    mapping(uint256 => mapping(address => bool)) public signed;
    mapping(uint256 => mapping(address => uint256)) public contributed;
    mapping(uint256 => mapping(address => uint256)) public bought;
    mapping(uint256 => mapping(address => uint256)) public burned;
    mapping(uint256 => mapping(address => uint256)) public held;
    mapping(address token => uint256) public activeOf; // the alliance a token is in (0 = none)
    uint256 public count;
    bool private _running; // a run is waiting for the Hub's refunds
    uint256 private _refunded;
    uint256 private _lock = 1;

    event Proposed(uint256 indexed id, address indexed proposer, address[] members, uint16 burnBps);
    event Signed(uint256 indexed id, address indexed token, address indexed steward);
    event Activated(uint256 indexed id);
    event Cancelled(uint256 indexed id);
    event Funded(uint256 indexed id, address indexed token, address indexed from, uint256 amount);
    event Ran(uint256 indexed id, address indexed caller, uint256 spent, uint256 tip);
    event BoughtFor(uint256 indexed id, address indexed token, uint256 hype, uint256 tokens, uint256 burned);
    event Skipped(uint256 indexed id, address indexed token);
    event Left(uint256 indexed id, address indexed token, uint256 returned);
    event Ended(uint256 indexed id, address indexed lastMember, uint256 treasuryReturned);

    error Locked();
    error NotSteward();
    error BadMembers();
    error NotMember();
    error AlreadyIn();
    error NotActive();
    error TooSoon();
    error NothingToDo();
    error PayFailed();
    error BadAmount();

    modifier nonReentrant() { if (_lock != 1) revert Locked(); _lock = 2; _; _lock = 1; }

    constructor(address hub_) {
        require(hub_ != address(0), "params");
        hub = IHubA2(hub_);
    }

    /// @dev Unspent HYPE from a buy comes back from the Hub during a run.
    receive() external payable {
        if (msg.sender != address(hub) || !_running) revert PayFailed();
        _refunded += msg.value;
    }

    // ── agreements ──────────────────────────────────────────────────────────
    /// @notice Proposes an alliance. The caller must be the steward of members[0], which signs at once.
    function propose(address[] calldata members, uint16 burnBps) external returns (uint256 id) {
        uint256 n = members.length;
        if (n < MIN_MEMBERS || n > MAX_MEMBERS || burnBps > BPS) revert BadMembers();
        if (hub.stewardOf(members[0]) != msg.sender || msg.sender == address(0)) revert NotSteward();
        for (uint256 i; i < n; ++i) {
            if (!hub.isImported(members[i])) revert BadMembers();
            for (uint256 j; j < i; ++j) if (members[j] == members[i]) revert BadMembers();
        }
        if (activeOf[members[0]] != 0) revert AlreadyIn();
        id = ++count;
        Alliance storage a = _a[id];
        a.proposer = msg.sender;
        a.burnBps = burnBps;
        a.created = uint64(block.timestamp);
        a.members = members;
        signed[id][members[0]] = true;
        emit Proposed(id, msg.sender, members, burnBps);
        emit Signed(id, members[0], msg.sender);
    }

    /// @notice A member's steward signs. When every member has signed, the alliance is active.
    function sign(uint256 id, address token) external {
        Alliance storage a = _a[id];
        if (a.active || a.ended || a.created == 0) revert NotActive();
        if (!_isMember(a, token)) revert NotMember();
        if (hub.stewardOf(token) != msg.sender || msg.sender == address(0)) revert NotSteward();
        if (signed[id][token]) revert AlreadyIn();
        signed[id][token] = true;
        emit Signed(id, token, msg.sender);
        for (uint256 i; i < a.members.length; ++i) if (!signed[id][a.members[i]]) return;
        for (uint256 i; i < a.members.length; ++i) if (activeOf[a.members[i]] != 0) revert AlreadyIn();
        for (uint256 i; i < a.members.length; ++i) activeOf[a.members[i]] = id;
        a.active = true;
        a.activeSince = uint64(block.timestamp);
        emit Activated(id);
    }

    /// @notice The proposer can withdraw a proposal before it's active.
    function cancel(uint256 id) external {
        Alliance storage a = _a[id];
        if (msg.sender != a.proposer || a.active || a.ended) revert NotSteward();
        a.ended = true;
        emit Cancelled(id);
    }

    // ── the shared treasury ─────────────────────────────────────────────────
    /// @notice Adds HYPE to the shared treasury of the alliance `token` is in, counted as `token`'s contribution (the
    ///         Hub sends members' alliance shares here; anyone can).
    function fund(address token) external payable {
        uint256 id = activeOf[token];
        if (id == 0) revert NotActive();
        if (msg.value == 0) revert BadAmount();
        Alliance storage a = _a[id];
        a.treasury += msg.value;
        a.totalIn += msg.value;
        contributed[id][token] += msg.value;
        emit Funded(id, token, msg.sender, msg.value);
    }

    /// @notice What the next hourly run would spend and whether it may run now.
    function runQuote(uint256 id) public view returns (uint256 amount, bool ready) {
        Alliance storage a = _a[id];
        if (!a.active) return (0, false);
        uint256 t = a.treasury;
        amount = (t * RUN_BPS) / BPS;
        if (amount < MIN_RUN) amount = t < MIN_RUN ? t : MIN_RUN;
        ready = amount / a.members.length > 0 && block.timestamp >= a.lastRun + RUN_INTERVAL;
    }

    /// @notice Anyone can call it once an hour (Latchers do): a quarter of the treasury buys back every member
    ///         in equal parts; each buy's agreed share is burned and the rest held. The caller gets 0.5% of what was
    ///         spent. A member whose buy fails sits the hour out; its part stays in the treasury.
    function run(uint256 id) external nonReentrant {
        (uint256 amount, bool ready) = runQuote(id);
        if (amount == 0) revert NothingToDo();
        if (!ready) revert TooSoon();
        Alliance storage a = _a[id];
        a.lastRun = uint64(block.timestamp);
        uint256 n = a.members.length;
        uint256 each = amount / n;
        uint256 out; // HYPE sent to the Hub
        _running = true;
        _refunded = 0;
        for (uint256 i; i < n; ++i) {
            address t = a.members[i];
            try hub.buyFor{value: each, gas: BUY_GAS}(t, address(this)) returns (uint256 got) {
                out += each;
                uint256 b = (got * a.burnBps) / BPS;
                if (b > 0 && !_burn(t, b)) b = 0;
                bought[id][t] += got;
                burned[id][t] += b;
                held[id][t] += got - b;
                emit BoughtFor(id, t, each, got, b);
            } catch {
                if (gasleft() < BUY_GAS / 63) revert NothingToDo(); // the caller sent too little gas: no skipping members
                emit Skipped(id, t);
            }
        }
        _running = false;
        uint256 spent = out - _refunded;
        uint256 tip = (spent * TIP_BPS) / BPS;
        if (spent + tip > a.treasury) tip = a.treasury - spent;
        a.treasury -= spent + tip;
        a.spent += spent;
        a.runs += 1;
        emit Ran(id, msg.sender, spent, tip);
        if (spent == 0) revert NothingToDo(); // nobody was in band: nothing changes, try next hour
        (bool paid,) = msg.sender.call{value: tip}("");
        if (!paid) revert PayFailed();
    }

    /// @notice A member's steward takes it out of the alliance, 30 days after the alliance started. Its share of the
    ///         treasury (in proportion to what it put in) goes back to its own buybacks.
    function leave(uint256 id, address token) external nonReentrant {
        Alliance storage a = _a[id];
        if (!a.active || activeOf[token] != id) revert NotMember();
        if (hub.stewardOf(token) != msg.sender) revert NotSteward();
        if (block.timestamp < a.activeSince + MIN_TERM) revert TooSoon();
        uint256 give = a.totalIn == 0 ? 0 : (a.treasury * contributed[id][token]) / a.totalIn;
        a.treasury -= give;
        a.totalIn -= contributed[id][token];
        contributed[id][token] = 0;
        activeOf[token] = 0;
        uint256 n = a.members.length;
        for (uint256 i; i < n; ++i) if (a.members[i] == token) { a.members[i] = a.members[n - 1]; a.members.pop(); break; }
        emit Left(id, token, give);
        if (give > 0) hub.deposit{value: give}(token, 0, uint16(BPS), 0, 0);
        if (a.members.length < MIN_MEMBERS) {
            address last = a.members[0];
            activeOf[last] = 0;
            a.active = false;
            a.ended = true;
            uint256 t = a.treasury;
            a.treasury = 0;
            a.totalIn = 0;
            if (t > 0) hub.deposit{value: t}(last, 0, uint16(BPS), 0, 0);
            emit Ended(id, last, t);
        }
    }

    /// @dev Sends `amount` of `t` to the burn address with bounded gas, reading at most one word back.
    function _burn(address t, uint256 amount) private returns (bool ok) {
        bytes memory data = abi.encodeWithSelector(IERC20A2.transfer.selector, DEAD, amount);
        uint256 g = BURN_GAS;
        uint256 size;
        uint256 word;
        assembly ("memory-safe") {
            ok := call(g, t, 0, add(data, 32), mload(data), 0, 0)
            size := returndatasize()
            if gt(size, 31) { returndatacopy(0, 0, 32) word := mload(0) }
        }
        if (!ok && gasleft() < g / 63) revert NothingToDo(); // starved by the caller, not refused by the token
        return ok && (size == 0 || (size >= 32 && word == 1));
    }

    // ── views ───────────────────────────────────────────────────────────────
    function _isMember(Alliance storage a, address token) private view returns (bool) {
        for (uint256 i; i < a.members.length; ++i) if (a.members[i] == token) return true;
        return false;
    }

    function alliance(uint256 id) external view returns (Alliance memory) { return _a[id]; }
}
