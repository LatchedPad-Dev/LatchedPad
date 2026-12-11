// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {LatchHSS, LatchHSSVerifier} from "./LatchHSS.sol";
import {PolicyV2, DepsV2} from "./LatchPQVaultV2Types.sol";
import {Action} from "../LatchPQVaultTypes.sol";
import {IPadFees, ILocks, ILend, IHub, IAlliances, IERC721Min, ICanary} from "../LatchPQVault.sol";

interface IFactoryV2 {
    function consumeLeaf(bytes32 key, uint32 index, bytes32 child) external;
    function rotated(bytes32 key) external;
}
interface IWHYPE {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}
interface IPadTrade {
    function buy(address token, uint256 tokensOut, uint256 maxIn, uint256 deadline) external payable;
    function sell(address token, uint256 tokensIn, uint256 minOut, address to, uint256 deadline) external;
}
interface IHubRedeem { function redeem(address token, uint256 amount, uint256 minOut) external returns (uint256); }
interface IV3PoolSwap {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external returns (int256 amount0, int256 amount1);
}

/// @title LatchPQVaultV2
/// @notice Vault v2 (VAULT-V2.md). Like v1, value leaves only through a closed set of actions, each signed by the
///         cold hash-based key (LMS or HSS), or requested by the ECDSA owner in GUARDED mode and run after the delay.
///         New in v2: trades that keep the proceeds in the vault (also open to a limited hot key), launches on v4, v5
///         and v6, key rotation, the COMMITTED policy (a 30-day notice on every value-moving action, whatever signs
///         it), and watchtowers paid from an escrow when a freeze is confirmed.
///         Used through EIP-1167 clones made by LatchPQVaultFactoryV2; this contract's own storage is disabled.
///         No SELFDESTRUCT, no DELEGATECALL, no owner change, no upgrade.
contract LatchPQVaultV2 {
    using SafeERC20 for IERC20;

    // ── action kinds (payload = abi.encode of the arguments shown) ─────────────
    uint8 internal constant SEND_HYPE = 0;          // (address to, uint256 amount)
    uint8 internal constant SEND_ERC20 = 1;         // (address token, address to, uint256 amount)
    uint8 internal constant SEND_NFT = 2;           // (address nft, uint256 id, address to)
    uint8 internal constant EXIT = 3;               // (address to, address[] tokens, uint256[] lockIds)
    uint8 internal constant LOCK_WITHDRAW = 4;      // (uint256 id, address to)
    uint8 internal constant LOCK = 5;               // (address token, uint256 amount, uint256 duration)
    uint8 internal constant LOCK_BORROW = 6;        // (uint256 id, uint256 fromFloor, uint256 fromLenders)
    uint8 internal constant LOCK_LIST = 7;          // (uint256 id, uint256 startPrice, uint256 endPrice, uint64 duration)
    uint8 internal constant LEND_DEPOSIT = 8;       // (address token, uint256 amount)
    uint8 internal constant LEND_WITHDRAW = 9;      // (address token, uint256 shares, uint256 minOut)
    uint8 internal constant CLAIM_FEES = 10;        // (address pad, address quote)
    uint8 internal constant LAUNCH = 11;            // (uint8 version, uint256 value, bytes launchArgs)
    uint8 internal constant HUB_SET_STEWARD = 12;   // (address token, address to)
    uint8 internal constant HUB_MOVE_POOL_V3 = 13;  // (address token, address pool)
    uint8 internal constant HUB_MOVE_POOL_V4 = 14;  // (address token, uint24 fee, int24 tickSpacing, address hooks)
    uint8 internal constant ALLIANCE_PROPOSE = 15;  // (address[] members, uint16 burnBps)
    uint8 internal constant ALLIANCE_SIGN = 16;     // (uint256 id, address token)
    uint8 internal constant ALLIANCE_CANCEL = 17;   // (uint256 id)
    uint8 internal constant ALLIANCE_LEAVE = 18;    // (uint256 id, address token)
    uint8 internal constant BUY_CURVE = 19;         // (uint8 version, address token, address quote, uint256 tokensOut, uint256 maxIn, uint256 deadline)
    uint8 internal constant SELL_CURVE = 20;        // (uint8 version, address token, uint256 tokensIn, uint256 minOut, uint256 deadline)
    uint8 internal constant SWAP_V3 = 21;           // (address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minOut, uint256 deadline)
    uint8 internal constant ROTATE = 22;            // (uint8 alg, bytes16 I, bytes32 root)
    uint8 internal constant SET_HOT = 23;           // (uint8 alg, bytes16 I, bytes32 root, uint128 dailyHype, uint16 sellBps)
    uint8 internal constant CLEAR_HOT = 24;         // ()
    uint8 internal constant ADD_FREEZE = 25;        // (bytes32[] hashes)
    uint8 internal constant REMOVE_FREEZE = 26;     // (bytes32[] hashes)
    uint8 internal constant UNFREEZE = 27;          // ()
    uint8 internal constant ACK_FREEZE = 28;        // (uint256 claim)
    uint8 internal constant DISPUTE_FREEZE = 29;    // (uint256 claim)
    uint8 internal constant BOUNTY_WITHDRAW = 30;   // (address to, uint256 amount)
    uint8 internal constant HUB_REDEEM = 31;        // (address token, uint256 amount, uint256 minOut): Hub v2 Rising Floor
    uint8 internal constant LAST_KIND = 31;
    uint8 public constant VETO_KIND = 0xFF;

    bytes32 public constant DOMAIN = bytes32("LATCH-PQVAULT-v2");
    uint64 public constant MAX_DEADLINE = 30 days;
    uint64 public constant EXECUTE_WINDOW = 7 days;
    uint32 public constant COMMIT_DELAY = 30 days;
    uint32 public constant ROTATE_MIN = 7 days;
    uint64 public constant T_ACK = 14 days;
    uint256 public constant MAX_FREEZE = 64;
    uint16 internal constant BPS = 10_000;
    uint160 internal constant MIN_SQRT = 4295128740;
    uint160 internal constant MAX_SQRT = 1461446703485210103287273052203988822378723970341;

    address public immutable FACTORY;
    LatchHSSVerifier public immutable VERIFIER;
    address public immutable CANARY;
    address public immutable LOCKS;
    address public immutable LEND;
    address public immutable HUB;
    address public immutable ALLIANCES;
    address public immutable WHYPE;
    address public immutable PAD_V4;
    address public immutable PAD_V5;
    address public immutable PAD_V6;
    bytes4 public immutable LAUNCH_SEL_V4;
    bytes4 public immutable LAUNCH_SEL_V5;
    bytes4 public immutable LAUNCH_SEL_V6;
    address public immutable V3_FACTORY;
    bytes32 public immutable V3_INIT_HASH;

    struct Key { uint8 alg; bytes16 I; bytes32 root; }
    struct Hot { uint8 alg; bytes16 I; bytes32 root; uint128 dailyHype; uint16 sellBps; }
    struct Pending { bytes32 actionHash; uint64 readyAt; uint64 epoch; uint8 kind; bool pq; }
    struct Claim { address payee; uint64 at; uint128 amount; uint8 state; } // state: 1 open, 2 paid, 3 disputed

    // 0 = not initialized (every function reverts), 1 = live, 2 = the implementation itself (disabled)
    uint8 private _state;
    bool public locked;          // false = GUARDED, true = LOCKED; never goes back
    bool public lockOnCanary;
    bool public committed;
    bool public frozen;
    uint8 private _entered;
    uint32 public delay;
    uint64 public queueEpoch;
    address public owner;
    Key public cold;
    Hot public hot;
    uint128 public bounty;
    uint128 public escrow;       // HYPE set aside for bounties
    uint128 public claimsOpen;   // HYPE owed in open claims
    uint32 public liveFreezes;
    mapping(bytes32 => uint8) public freezeState; // 1 live, 2 spent or removed (never live again)
    uint256 public nextId;
    mapping(uint256 => Pending) public pending;
    uint256 public nextClaim;
    mapping(uint256 => Claim) public claims;
    uint64 private _exitEpoch;
    uint32 private _exitCount;
    uint32 public hotDay;
    uint128 public hotSpent;     // HYPE and WHYPE spent by the hot key on hotDay
    mapping(uint32 => mapping(address => uint256)) public hotBase; // a token's balance at its first hot trade of the day
    mapping(uint32 => mapping(address => uint256)) public hotSold; // that token spent by the hot key that day
    address private _swapPool;
    address private _swapIn;

    event Received(address indexed from, uint256 amount);
    event Requested(uint256 indexed id, uint8 kind, bytes32 actionHash, uint64 readyAt, bool pq, bytes payload);
    event Executed(uint256 indexed id, uint8 kind, uint8 signer, uint32 index); // signer: 0 ECDSA, 1 cold, 2 hot
    event Vetoed(uint32 index);
    event Frozen(bytes32 indexed hash, address indexed payee, uint256 indexed claim, uint256 amount);
    event Unfrozen();
    event ClaimPaid(uint256 indexed claim, address indexed payee, uint256 amount);
    event ClaimDisputed(uint256 indexed claim);
    event BountyFunded(address indexed from, uint256 amount);
    event FreezeHash(bytes32 indexed hash, bool live);
    event Rotated(uint8 alg, bytes16 I, bytes32 root);
    event HotSet(uint8 alg, bytes16 I, bytes32 root, uint128 dailyHype, uint16 sellBps);
    event HotCleared();
    event Cancelled(uint256 indexed id);
    event Sealed();
    event Locked();
    event LeafBurned(bytes32 indexed key, uint32 index);

    error NotLive();
    error NotFactory();
    error NotOwner();
    error IsLocked();
    error IsFrozen();
    error Reentered();
    error BadDeadline();
    error BadSignature();
    error BadKind();
    error BadKey();
    error Listed();
    error NotPending();
    error NotReady();
    error Expired();
    error StaleEpoch();
    error BadPreimage();
    error SendFailed();
    error Reserved();
    error NoHot();
    error OverLimit();
    error NotPool();
    error Slippage();
    error BadClaim();
    error TooManyFreezes();
    error BadVersion();

    constructor(address factory, LatchHSSVerifier verifier, DepsV2 memory d) {
        FACTORY = factory;
        VERIFIER = verifier;
        CANARY = d.canary;
        LOCKS = d.locks;
        LEND = d.lend;
        HUB = d.hub;
        ALLIANCES = d.alliances;
        WHYPE = d.whype;
        PAD_V4 = d.padV4;
        PAD_V5 = d.padV5;
        PAD_V6 = d.padV6;
        LAUNCH_SEL_V4 = d.launchSelV4;
        LAUNCH_SEL_V5 = d.launchSelV5;
        LAUNCH_SEL_V6 = d.launchSelV6;
        V3_FACTORY = d.v3Factory;
        V3_INIT_HASH = d.v3InitHash;
        _state = 2;
    }

    modifier live() {
        if (_state != 1) revert NotLive();
        if (_entered != 0) revert Reentered();
        _entered = 1;
        _;
        _entered = 0;
    }

    /// The ECDSA owner while the vault is GUARDED. Reads the canary as well, so a fired canary closes the ECDSA path
    /// even before anyone calls syncCanary.
    function _ownerPath() private view {
        if (msg.sender != owner) revert NotOwner();
        if (locked || (lockOnCanary && ICanary(CANARY).fired())) revert IsLocked();
    }

    function init(PolicyV2 calldata P) external {
        if (msg.sender != FACTORY || _state != 0) revert NotFactory();
        _state = 1;
        cold = Key(P.alg, P.lmsI, P.lmsRoot);
        owner = P.owner;
        delay = P.delay;
        locked = P.startLocked;
        lockOnCanary = P.lockOnCanary;
        committed = P.committed;
        bounty = P.bounty;
        _addFreeze(P.freezeHashes);
        nextId = 1;
    }

    // ── views ────────────────────────────────────────────────────────────────
    /// @notice The notice every value-moving action waits: 30 days if COMMITTED, else 0.
    function exitDelay() external view returns (uint256) {
        return committed ? COMMIT_DELAY : 0;
    }

    /// @notice True while a value-moving request is queued and not yet run, cancelled or voided.
    function exitPending() external view returns (bool) {
        return _exitEpoch == queueEpoch && _exitCount > 0;
    }

    /// @notice HYPE the vault can spend: its balance less the bounty escrow and open claims.
    function freeHype() public view returns (uint256) {
        uint256 r = uint256(escrow) + claimsOpen;
        return address(this).balance > r ? address(this).balance - r : 0;
    }

    function keyId(uint8 alg, bytes16 I, bytes32 root) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(alg, I, root));
    }

    function messageFor(uint32 index, uint64 deadline, uint8 kind, bytes32 payloadHash) public view returns (bytes32) {
        return sha256(abi.encode(DOMAIN, block.chainid, address(this), index, deadline, kind, payloadHash));
    }

    // ── inbound: anyone, fixed targets, value only moves in ───────────────────
    function pullFees(uint8 version, address quote) external live {
        IPadFees(_pad(version)).claimCreatorFees(quote, address(this));
    }

    function claimLock(uint256 id) external live {
        (address seller,,,,) = ILocks(LOCKS).listings(id);
        if (seller != address(0)) revert Listed(); // claiming would unlist it
        ILocks(LOCKS).claim(id, address(this));
    }

    function pullCredit() external live {
        ILocks(LOCKS).withdrawCredit(address(this));
    }

    function fundBounty() external payable live {
        escrow += uint128(msg.value);
        emit BountyFunded(msg.sender, msg.value);
    }

    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        if (_state != 1) revert NotLive();
        return this.onERC721Received.selector;
    }

    receive() external payable {
        if (_state != 1) revert NotLive();
        emit Received(msg.sender, msg.value);
    }

    /// @notice Uniswap v3 pays out first and then asks for the input here. Only the pool this vault is swapping
    ///         against, during that swap, is paid.
    function uniswapV3SwapCallback(int256 d0, int256 d1, bytes calldata) external {
        address pool = _swapPool;
        if (pool == address(0) || msg.sender != pool) revert NotPool();
        uint256 owed = uint256(d0 > 0 ? d0 : d1);
        IERC20(_swapIn).safeTransfer(pool, owed);
    }

    // ── ECDSA owner, immediate, GUARDED only; none lowers what the vault holds ─
    function unlist(uint256 id) external live {
        _ownerPath();
        ILocks(LOCKS).unlist(id);
    }

    function cancel(uint256 id) external live {
        _ownerPath();
        Pending memory p = pending[id];
        if (p.readyAt == 0 || p.pq) revert NotPending(); // only its own requests: a cold-key request is voided only by freeze, veto or rotation
        delete pending[id];
        _exitClose(p);
        emit Cancelled(id);
    }

    function seal() external live {
        _ownerPath();
        _lock();
        emit Sealed();
    }

    function clearHot() external live {
        _ownerPath();
        _clearHot();
    }

    function ackFreeze(uint256 claim) external live {
        _ownerPath();
        _ack(claim);
    }

    // ── ECDSA owner, delayed ─────────────────────────────────────────────────
    function request(Action calldata a) external live returns (uint256 id) {
        _ownerPath();
        if (frozen) revert IsFrozen();
        if (a.kind > LAST_KIND || (a.kind >= ROTATE && a.kind <= DISPUTE_FREEZE)) revert BadKind();
        id = _queue(a, committed && delay < COMMIT_DELAY ? COMMIT_DELAY : delay, false);
    }

    /// @param a the action exactly as requested (only its hash is stored)
    function execute(uint256 id, Action calldata a) external live {
        _ownerPath();
        if (frozen) revert IsFrozen();
        _take(id, a, false);
        _perform(a);
        emit Executed(id, a.kind, 0, 0);
    }

    // ── cold key, any relayer ────────────────────────────────────────────────
    /// @notice Runs a cold-key action now, or queues it when it must wait (ROTATE always; every value-moving action
    ///         under COMMITTED). Returns the queue id, or 0 if it ran.
    function executePQ(Action calldata a, uint64 deadline, bytes calldata sig) external live returns (uint256 id) {
        if (a.kind > LAST_KIND) revert BadKind();
        uint32 index = _checkSig(cold.alg, cold.I, cold.root, deadline, a.kind, keccak256(abi.encode(a)), sig);
        if (a.kind == ROTATE) {
            uint32 wait = delay > ROTATE_MIN ? delay : ROTATE_MIN;
            if (committed && wait < COMMIT_DELAY) wait = COMMIT_DELAY;
            return _queue(a, wait, true);
        }
        if (committed && !_safety(a.kind)) return _queue(a, COMMIT_DELAY, true);
        _perform(a);
        emit Executed(0, a.kind, 1, index);
    }

    /// @notice Runs a queued cold-key action once its wait is over. Anyone may call it: the signature was checked
    ///         when it was queued.
    function executeQueued(uint256 id, Action calldata a) external live {
        _take(id, a, true);
        _perform(a);
        emit Executed(id, a.kind, 1, 0);
    }

    /// @notice Voids every queued request and moves the vault to LOCKED.
    function vetoAll(uint64 deadline, bytes calldata sig) external live {
        uint32 index = _checkSig(cold.alg, cold.I, cold.root, deadline, VETO_KIND, bytes32(0), sig);
        queueEpoch++;
        _lock();
        emit Vetoed(index);
    }

    // ── hot key: trades only, inside the daily limits, proceeds stay here ────
    function executeHot(Action calldata a, uint64 deadline, bytes calldata sig) external live {
        Hot memory h = hot;
        if (h.alg == 0) revert NoHot();
        if (committed) revert IsLocked(); // audits/23 M-2: a hot trade would skip the 30-day notice
        if (frozen) revert IsFrozen();
        uint8 k = a.kind;
        if (k != BUY_CURVE && k != SELL_CURVE && k != SWAP_V3) revert BadKind();
        uint32 index = _checkSig(h.alg, h.I, h.root, deadline, k, keccak256(abi.encode(a)), sig);

        address tin = _inputOf(a);
        bool hype = tin == address(0) || tin == WHYPE;
        uint32 day = uint32(block.timestamp / 1 days);
        if (day != hotDay) { hotDay = day; hotSpent = 0; }
        uint256 before = _held(tin, hype);
        if (!hype && hotBase[day][tin] == 0) hotBase[day][tin] = before;

        _perform(a);

        uint256 left = _held(tin, hype);
        uint256 spent = before > left ? before - left : 0;
        if (hype) {
            uint256 s = hotSpent + spent;
            if (s > h.dailyHype) revert OverLimit();
            hotSpent = uint128(s);
        } else {
            uint256 s = hotSold[day][tin] + spent;
            if (s * BPS > hotBase[day][tin] * h.sellBps) revert OverLimit();
            hotSold[day][tin] = s;
        }
        emit Executed(0, k, 2, index);
    }

    /// @notice Retires the index of a released signature (cold or hot key) once its deadline has passed. Only
    ///         expired signatures, so nobody can burn a live one ahead of its own transaction (audits/17).
    function burnLeaf(bool hotKey, uint8 kind, bytes32 payloadHash, uint64 deadline, bytes calldata sig) external live {
        if (deadline >= block.timestamp) revert BadDeadline();
        (uint8 alg, bytes16 I, bytes32 root) = hotKey ? (hot.alg, hot.I, hot.root) : (cold.alg, cold.I, cold.root);
        if (alg == 0) revert NoHot();
        (uint32 index, bytes32 child) = _verify(alg, I, root, deadline, kind, payloadHash, sig);
        bytes32 key = keyId(alg, I, root);
        IFactoryV2(FACTORY).consumeLeaf(key, index, child);
        emit LeafBurned(key, index);
    }

    // ── watchtowers ──────────────────────────────────────────────────────────
    /// @notice Anyone holding a live secret may freeze: every queued request is voided, ECDSA and hot-key actions
    ///         stop until the cold key unfreezes, and a bounty claim opens for the payee bound in the hash.
    function freeze(bytes32 secret, address payee) external live {
        bytes32 h = keccak256(abi.encode(secret, payee));
        if (freezeState[h] != 1) revert BadPreimage();
        freezeState[h] = 2;
        liveFreezes--;
        queueEpoch++;
        frozen = true;
        uint128 amt = bounty < escrow ? bounty : escrow;
        escrow -= amt;
        claimsOpen += amt;
        uint256 c = ++nextClaim;
        claims[c] = Claim(payee, uint64(block.timestamp), amt, 1);
        emit Frozen(h, payee, c, amt);
    }

    /// @notice Pays an open claim nobody disputed within 14 days.
    function releaseBounty(uint256 claim) external live {
        Claim memory c = claims[claim];
        if (c.state != 1 || block.timestamp < c.at + T_ACK) revert BadClaim();
        _payClaim(claim, c);
    }

    function syncCanary() external live {
        if (!locked && lockOnCanary && ICanary(CANARY).fired()) _lock();
    }

    // ── internals: signatures, queue ─────────────────────────────────────────
    function _verify(uint8 alg, bytes16 I, bytes32 root, uint64 deadline, uint8 kind, bytes32 ph, bytes calldata sig)
        private view returns (uint32 index, bytes32 child)
    {
        index = LatchHSS.indexOf(alg, sig);
        bool ok;
        (ok, child) = VERIFIER.verify(alg, I, root, messageFor(index, deadline, kind, ph), sig);
        if (!ok) revert BadSignature();
    }

    function _checkSig(uint8 alg, bytes16 I, bytes32 root, uint64 deadline, uint8 kind, bytes32 ph, bytes calldata sig)
        private returns (uint32 index)
    {
        if (deadline < block.timestamp || deadline > block.timestamp + MAX_DEADLINE) revert BadDeadline();
        bytes32 child;
        (index, child) = _verify(alg, I, root, deadline, kind, ph, sig);
        IFactoryV2(FACTORY).consumeLeaf(keyId(alg, I, root), index, child);
    }

    function _queue(Action calldata a, uint32 wait, bool pq) private returns (uint256 id) {
        id = nextId++;
        bytes32 h = keccak256(abi.encode(a));
        uint64 readyAt = uint64(block.timestamp) + wait;
        pending[id] = Pending(h, readyAt, queueEpoch, a.kind, pq);
        if (a.kind != ROTATE) {
            if (_exitEpoch != queueEpoch) { _exitEpoch = queueEpoch; _exitCount = 0; }
            _exitCount++;
        }
        emit Requested(id, a.kind, h, readyAt, pq, a.payload);
    }

    function _take(uint256 id, Action calldata a, bool pq) private returns (Pending memory p) {
        p = pending[id];
        if (p.readyAt == 0 || p.pq != pq || p.actionHash != keccak256(abi.encode(a))) revert NotPending();
        if (p.epoch != queueEpoch) revert StaleEpoch();
        if (block.timestamp < p.readyAt) revert NotReady();
        if (block.timestamp > p.readyAt + EXECUTE_WINDOW) revert Expired();
        delete pending[id];
        _exitClose(p);
    }

    function _exitClose(Pending memory p) private {
        if (p.kind != ROTATE && p.epoch == _exitEpoch && _exitCount > 0) _exitCount--;
    }

    /// Actions that never wait. Under COMMITTED, adding freeze hashes waits too: a stolen leaf could add its own hash,
    /// freeze, acknowledge and empty the escrow at once (audits/23 M-1).
    function _safety(uint8 k) private view returns (bool) {
        return k == CLEAR_HOT || k == UNFREEZE || k == ACK_FREEZE || k == DISPUTE_FREEZE || (k == ADD_FREEZE && !committed);
    }

    function _lock() private {
        if (!locked) {
            locked = true;
            emit Locked();
        }
    }

    // ── internals: watchtowers and keys ──────────────────────────────────────
    function _addFreeze(bytes32[] memory hs) private {
        uint32 n = liveFreezes;
        for (uint256 i; i < hs.length; ++i) {
            if (hs[i] != bytes32(0) && freezeState[hs[i]] == 0) {
                freezeState[hs[i]] = 1;
                n++;
                emit FreezeHash(hs[i], true);
            }
        }
        if (n > MAX_FREEZE) revert TooManyFreezes();
        liveFreezes = n;
    }

    function _ack(uint256 claim) private {
        Claim memory c = claims[claim];
        if (c.state != 1) revert BadClaim();
        _payClaim(claim, c);
    }

    function _payClaim(uint256 claim, Claim memory c) private {
        claims[claim].state = 2;
        claimsOpen -= c.amount;
        (bool ok,) = _egressNative(c.payee, c.amount, "");
        if (!ok) revert SendFailed();
        emit ClaimPaid(claim, c.payee, c.amount);
    }

    function _clearHot() private {
        delete hot;
        emit HotCleared();
    }

    function _newKey(uint8 alg, bytes16 I, bytes32 root) private pure {
        if (!LatchHSS.validAlg(alg) || I == bytes16(0) || root == bytes32(0)) revert BadKey();
    }

    // ── internals: trades ────────────────────────────────────────────────────
    function _pad(uint8 version) private view returns (address p) {
        p = version == 4 ? PAD_V4 : version == 5 ? PAD_V5 : version == 6 ? PAD_V6 : address(0);
        if (p == address(0) || p.code.length == 0) revert BadVersion();
    }

    function _held(address token, bool hype) private view returns (uint256) {
        if (hype) return address(this).balance + IERC20(WHYPE).balanceOf(address(this));
        return IERC20(token).balanceOf(address(this));
    }

    /// The token a trade spends (address 0 = HYPE).
    function _inputOf(Action calldata a) private pure returns (address) {
        if (a.kind == BUY_CURVE) {
            (, , address quote) = abi.decode(a.payload, (uint8, address, address));
            return quote;
        }
        if (a.kind == SELL_CURVE) {
            (, address token) = abi.decode(a.payload, (uint8, address));
            return token;
        }
        return abi.decode(a.payload, (address));
    }

    function _swapV3(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minOut, uint256 deadline) private {
        if (block.timestamp > deadline) revert Expired();
        address tin = tokenIn == address(0) ? WHYPE : tokenIn;
        address tout = tokenOut == address(0) ? WHYPE : tokenOut;
        if (tin == tout || amountIn == 0 || amountIn > uint256(type(int256).max)) revert BadKind();
        if (tokenIn == address(0)) {
            (bool ok, bytes memory ret) = _egressNative(WHYPE, amountIn, abi.encodeCall(IWHYPE.deposit, ()));
            if (!ok) _bubble(ret);
        }
        (address t0, address t1) = tin < tout ? (tin, tout) : (tout, tin);
        address pool = address(uint160(uint256(keccak256(abi.encodePacked(
            hex"ff", V3_FACTORY, keccak256(abi.encode(t0, t1, fee)), V3_INIT_HASH)))));
        if (pool.code.length == 0) revert NotPool();
        bool zeroForOne = tin == t0;
        _swapPool = pool;
        _swapIn = tin;
        (int256 a0, int256 a1) = IV3PoolSwap(pool).swap(address(this), zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT : MAX_SQRT, "");
        _swapPool = address(0);
        _swapIn = address(0);
        int256 outD = zeroForOne ? a1 : a0;
        uint256 out = outD < 0 ? uint256(-outD) : 0;
        if (out < minOut) revert Slippage();
        if (tokenOut == address(0)) IWHYPE(WHYPE).withdraw(out);
    }

    // ── the actions ──────────────────────────────────────────────────────────
    function _perform(Action calldata a) private {
        uint8 k = a.kind;
        bytes calldata d = a.payload;
        if (k == SEND_HYPE) {
            (address to, uint256 amt) = abi.decode(d, (address, uint256));
            _sendHype(to, amt);
        } else if (k == SEND_ERC20) {
            (address token, address to, uint256 amt) = abi.decode(d, (address, address, uint256));
            _egressToken(token, to, amt);
        } else if (k == SEND_NFT) {
            (address nft, uint256 id, address to) = abi.decode(d, (address, uint256, address));
            _egressNFT(nft, to, id);
        } else if (k == EXIT) {
            (address to, address[] memory tokens, uint256[] memory lockIds) = abi.decode(d, (address, address[], uint256[]));
            for (uint256 i; i < tokens.length; ++i) {
                uint256 b = IERC20(tokens[i]).balanceOf(address(this));
                if (b > 0) _egressToken(tokens[i], to, b);
            }
            for (uint256 i; i < lockIds.length; ++i) _egressNFT(LOCKS, to, lockIds[i]);
            uint256 f = freeHype();
            if (f > 0) _sendHype(to, f);
        } else if (k == LOCK_WITHDRAW) {
            (uint256 id, address to) = abi.decode(d, (uint256, address));
            ILocks(LOCKS).withdraw(id, to);
        } else if (k == LOCK) {
            (address token, uint256 amt, uint256 duration) = abi.decode(d, (address, uint256, uint256));
            IERC20(token).forceApprove(LOCKS, amt);
            ILocks(LOCKS).lock(token, amt, duration);
            IERC20(token).forceApprove(LOCKS, 0);
        } else if (k == LOCK_BORROW) {
            (uint256 id, uint256 fromFloor, uint256 fromLenders) = abi.decode(d, (uint256, uint256, uint256));
            ILocks(LOCKS).borrow(id, fromFloor, fromLenders);
        } else if (k == LOCK_LIST) {
            (uint256 id, uint256 startPrice, uint256 endPrice, uint64 duration) = abi.decode(d, (uint256, uint256, uint256, uint64));
            ILocks(LOCKS).list(id, startPrice, endPrice, duration);
        } else if (k == LEND_DEPOSIT) {
            (address token, uint256 amt) = abi.decode(d, (address, uint256));
            (bool ok, bytes memory ret) = _egressNative(LEND, amt, abi.encodeCall(ILend.deposit, (token)));
            if (!ok) _bubble(ret);
        } else if (k == LEND_WITHDRAW) {
            (address token, uint256 shares, uint256 minOut) = abi.decode(d, (address, uint256, uint256));
            ILend(LEND).withdraw(token, shares, minOut, address(this));
        } else if (k == CLAIM_FEES) {
            (address pad, address quote) = abi.decode(d, (address, address));
            IPadFees(pad).claimCreatorFees(quote, address(this));
        } else if (k == LAUNCH) {
            (uint8 v, uint256 value, bytes memory launchArgs) = abi.decode(d, (uint8, uint256, bytes));
            bytes4 sel = v == 4 ? LAUNCH_SEL_V4 : v == 5 ? LAUNCH_SEL_V5 : LAUNCH_SEL_V6;
            (bool ok, bytes memory ret) = _egressNative(_pad(v), value, abi.encodePacked(sel, launchArgs));
            if (!ok) _bubble(ret);
        } else if (k == HUB_SET_STEWARD) {
            (address token, address to) = abi.decode(d, (address, address));
            IHub(HUB).setSteward(token, to);
        } else if (k == HUB_MOVE_POOL_V3) {
            (address token, address pool) = abi.decode(d, (address, address));
            IHub(HUB).movePoolV3(token, pool);
        } else if (k == HUB_MOVE_POOL_V4) {
            (address token, uint24 fee, int24 spacing, address hooks) = abi.decode(d, (address, uint24, int24, address));
            IHub(HUB).movePoolV4(token, fee, spacing, hooks);
        } else if (k == ALLIANCE_PROPOSE) {
            (address[] memory members, uint16 burnBps) = abi.decode(d, (address[], uint16));
            IAlliances(ALLIANCES).propose(members, burnBps);
        } else if (k == ALLIANCE_SIGN) {
            (uint256 id, address token) = abi.decode(d, (uint256, address));
            IAlliances(ALLIANCES).sign(id, token);
        } else if (k == ALLIANCE_CANCEL) {
            IAlliances(ALLIANCES).cancel(abi.decode(d, (uint256)));
        } else if (k == ALLIANCE_LEAVE) {
            (uint256 id, address token) = abi.decode(d, (uint256, address));
            IAlliances(ALLIANCES).leave(id, token);
        } else if (k == BUY_CURVE) {
            (uint8 v, address token, address quote, uint256 tokensOut, uint256 maxIn, uint256 deadline) =
                abi.decode(d, (uint8, address, address, uint256, uint256, uint256));
            if (v < 5) revert BadVersion();
            address pad = _pad(v);
            if (quote == address(0)) {
                (bool ok, bytes memory ret) = _egressNative(pad, maxIn, abi.encodeCall(IPadTrade.buy, (token, tokensOut, maxIn, deadline)));
                if (!ok) _bubble(ret);
            } else {
                IERC20(quote).forceApprove(pad, maxIn);
                IPadTrade(pad).buy(token, tokensOut, maxIn, deadline);
                IERC20(quote).forceApprove(pad, 0);
            }
        } else if (k == SELL_CURVE) {
            (uint8 v, address token, uint256 tokensIn, uint256 minOut, uint256 deadline) =
                abi.decode(d, (uint8, address, uint256, uint256, uint256));
            if (v < 5) revert BadVersion();
            IPadTrade(_pad(v)).sell(token, tokensIn, minOut, address(this), deadline);
        } else if (k == SWAP_V3) {
            (address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minOut, uint256 deadline) =
                abi.decode(d, (address, address, uint24, uint256, uint256, uint256));
            _swapV3(tokenIn, tokenOut, fee, amountIn, minOut, deadline);
        } else if (k == ROTATE) {
            (uint8 alg, bytes16 I, bytes32 root) = abi.decode(d, (uint8, bytes16, bytes32));
            _newKey(alg, I, root);
            bytes32 id = keyId(alg, I, root);
            if (hot.alg != 0 && id == keyId(hot.alg, hot.I, hot.root)) revert BadKey();
            cold = Key(alg, I, root);
            queueEpoch++; // every request queued under the old key is void
            IFactoryV2(FACTORY).rotated(id);
            emit Rotated(alg, I, root);
        } else if (k == SET_HOT) {
            if (committed) revert IsLocked(); // a COMMITTED vault has no hot key (audits/23 M-2)
            (uint8 alg, bytes16 I, bytes32 root, uint128 dailyHype, uint16 sellBps) = abi.decode(d, (uint8, bytes16, bytes32, uint128, uint16));
            _newKey(alg, I, root);
            if (sellBps > BPS || keyId(alg, I, root) == keyId(cold.alg, cold.I, cold.root)) revert BadKey();
            hot = Hot(alg, I, root, dailyHype, sellBps);
            emit HotSet(alg, I, root, dailyHype, sellBps);
        } else if (k == CLEAR_HOT) {
            _clearHot();
        } else if (k == ADD_FREEZE) {
            _addFreeze(abi.decode(d, (bytes32[])));
        } else if (k == REMOVE_FREEZE) {
            bytes32[] memory hs = abi.decode(d, (bytes32[]));
            for (uint256 i; i < hs.length; ++i) {
                if (freezeState[hs[i]] == 1) {
                    freezeState[hs[i]] = 2;
                    liveFreezes--;
                    emit FreezeHash(hs[i], false);
                }
            }
        } else if (k == UNFREEZE) {
            frozen = false;
            emit Unfrozen();
        } else if (k == ACK_FREEZE) {
            _ack(abi.decode(d, (uint256)));
        } else if (k == DISPUTE_FREEZE) {
            uint256 claim = abi.decode(d, (uint256));
            Claim memory c = claims[claim];
            if (c.state != 1 || block.timestamp >= c.at + T_ACK) revert BadClaim();
            claims[claim].state = 3;
            claimsOpen -= c.amount;
            escrow += c.amount;
            emit ClaimDisputed(claim);
        } else if (k == BOUNTY_WITHDRAW) {
            (address to, uint256 amt) = abi.decode(d, (address, uint256));
            if (amt > escrow) revert Reserved();
            escrow -= uint128(amt);
            (bool ok,) = _egressNative(to, amt, "");
            if (!ok) revert SendFailed();
        } else if (k == HUB_REDEEM) {
            (address token, uint256 amt, uint256 minOut) = abi.decode(d, (address, uint256, uint256));
            IERC20(token).forceApprove(HUB, amt);
            IHubRedeem(HUB).redeem(token, amt, minOut); // the floor's HYPE comes back to this vault
            IERC20(token).forceApprove(HUB, 0);
        } else {
            revert BadKind();
        }
        // no action may spend the bounty escrow or open claims (I5)
        if (address(this).balance < uint256(escrow) + claimsOpen) revert Reserved();
    }

    function _sendHype(address to, uint256 amt) private {
        (bool ok,) = _egressNative(to, amt, "");
        if (!ok) revert SendFailed();
    }

    // ── egress ports: every direct transfer out of the vault is one of these three (as in v1) ──
    function _egressNative(address to, uint256 amt, bytes memory data) private returns (bool ok, bytes memory ret) {
        if (data.length != 0 && to.code.length == 0) revert SendFailed(); // a call to an address with no code does nothing
        (ok, ret) = to.call{value: amt}(data);
    }

    function _egressToken(address token, address to, uint256 amt) private {
        IERC20(token).safeTransfer(to, amt);
    }

    function _egressNFT(address nft, address to, uint256 id) private {
        IERC721Min(nft).transferFrom(address(this), to, id);
    }

    function _bubble(bytes memory ret) private pure {
        assembly ("memory-safe") { revert(add(ret, 32), mload(ret)) }
    }
}
