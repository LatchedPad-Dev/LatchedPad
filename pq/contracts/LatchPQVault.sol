// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {LatchLMS} from "./LatchLMS.sol";
import {Policy, Action} from "./LatchPQVaultTypes.sol";

interface IPadFees { function claimCreatorFees(address quote, address to) external; }
interface ILocks {
    function listings(uint256 id) external view returns (address seller, uint128 startPrice, uint128 endPrice, uint64 start, uint64 duration);
    function claim(uint256 id, address to) external returns (uint256);
    function withdrawCredit(address to) external;
    function unlist(uint256 id) external;
    function withdraw(uint256 id, address to) external;
    function lock(address token, uint256 amount, uint256 duration) external returns (uint256 id);
    function borrow(uint256 id, uint256 fromFloor, uint256 fromLenders) external;
    function list(uint256 id, uint256 startPrice, uint256 endPrice, uint64 duration) external;
    function transferFrom(address from, address to, uint256 id) external;
}
interface ILend {
    function deposit(address token) external payable returns (uint256 shares);
    function withdraw(address token, uint256 shares, uint256 minOut, address to) external returns (uint256 out);
}
interface IHub {
    function setSteward(address token, address to) external;
    function movePoolV3(address token, address pool) external;
    function movePoolV4(address token, uint24 fee, int24 tickSpacing, address hooks) external;
}
interface IAlliances {
    function propose(address[] calldata members, uint16 burnBps) external returns (uint256 id);
    function sign(uint256 id, address token) external;
    function cancel(uint256 id) external;
    function leave(uint256 id, address token) external;
}
interface IERC721Min { function transferFrom(address from, address to, uint256 id) external; }
interface ICanary { function fired() external view returns (bool); }
interface IFactory { function consumeLeaf(uint32 q) external; }

/// @title LatchPQVault
/// @notice Holds fees, HYPE, tokens and lock NFTs for one LMS key. Value only leaves through a closed set of exits,
///         each needing either an RFC 8554 LMS signature (`executePQ`, any relayer) or, in GUARDED mode only, an
///         ECDSA request by the owner that waits `delay` (`request` then `execute`). LOCKED mode has no ECDSA path.
///         Used through EIP-1167 clones made by LatchPQVaultFactory; this contract's own storage is disabled.
///         No SELFDESTRUCT, no DELEGATECALL, no owner change, no upgrade.
contract LatchPQVault {
    using SafeERC20 for IERC20;

    // ── action kinds (payload = abi.encode of the arguments shown) ─────────────
    uint8 public constant SEND_HYPE = 0;          // (address to, uint256 amount)
    uint8 public constant SEND_ERC20 = 1;         // (address token, address to, uint256 amount)
    uint8 public constant SEND_NFT = 2;           // (address nft, uint256 id, address to)
    uint8 public constant EXIT = 3;               // (address to, address[] tokens, uint256[] lockIds)
    uint8 public constant LOCK_WITHDRAW = 4;      // (uint256 id, address to)
    uint8 public constant LOCK = 5;               // (address token, uint256 amount, uint256 duration)
    uint8 public constant LOCK_BORROW = 6;        // (uint256 id, uint256 fromFloor, uint256 fromLenders)
    uint8 public constant LOCK_LIST = 7;          // (uint256 id, uint256 startPrice, uint256 endPrice, uint64 duration)
    uint8 public constant LEND_DEPOSIT = 8;       // (address token, uint256 amount)
    uint8 public constant LEND_WITHDRAW = 9;      // (address token, uint256 shares, uint256 minOut)
    uint8 public constant CLAIM_FEES = 10;        // (address pad, address quote), pad != PAD_V4
    uint8 public constant LAUNCH_V4 = 11;         // (uint256 value, bytes launchArgs): PAD_V4.launch(Launch) args
    uint8 public constant HUB_SET_STEWARD = 12;   // (address token, address to)
    uint8 public constant HUB_MOVE_POOL_V3 = 13;  // (address token, address pool)
    uint8 public constant HUB_MOVE_POOL_V4 = 14;  // (address token, uint24 fee, int24 tickSpacing, address hooks)
    uint8 public constant ALLIANCE_PROPOSE = 15;  // (address[] members, uint16 burnBps)
    uint8 public constant ALLIANCE_SIGN = 16;     // (uint256 id, address token)
    uint8 public constant ALLIANCE_CANCEL = 17;   // (uint256 id)
    uint8 public constant ALLIANCE_LEAVE = 18;    // (uint256 id, address token)
    uint8 internal constant LAST_KIND = 18;
    uint8 public constant VETO_KIND = 0xFF;

    /// LatchPadV4.launch(Launch) selector, from the compiled V4 ABI (checked in the tests). The vault builds the call
    /// with this fixed selector, so no caller-chosen selector reaches the pad (and its delegatecall to the Ext).
    bytes4 public constant LAUNCH_V4_SELECTOR = 0x96401e4b;
    bytes32 public constant DOMAIN = bytes32("LATCH-PQVAULT-v1");
    uint64 public constant MAX_DEADLINE = 30 days;
    uint64 public constant EXECUTE_WINDOW = 7 days;

    address public immutable FACTORY;
    address public immutable CANARY;
    address public immutable PAD_V4;
    address public immutable LOCKS;
    address public immutable LEND;
    address public immutable HUB;
    address public immutable ALLIANCES;
    address public immutable WHYPE;

    struct Pending { bytes32 actionHash; uint64 readyAt; uint64 epoch; uint8 kind; }

    // 0 = not initialized (every function reverts), 1 = live, 2 = the implementation itself (disabled)
    uint8 private _state;
    bool public locked;          // false = GUARDED, true = LOCKED; never goes back
    bool public lockOnCanary;
    uint8 private _entered;
    uint32 public delay;
    uint64 public queueEpoch;
    address public owner;
    bytes16 public lmsI;
    bytes32 public lmsRoot;
    bytes32 public freezeHead;
    uint256 public nextId;
    mapping(uint256 => Pending) public pending;

    event Received(address indexed from, uint256 amount);
    event Requested(uint256 indexed id, uint8 kind, bytes32 actionHash, uint64 readyAt, bytes payload);
    event Executed(uint256 indexed id, uint8 kind, bool pq, uint32 q);
    event Vetoed(uint32 q);
    event Frozen(bytes32 preimage);
    event Sealed();
    event Cancelled(uint256 indexed id);
    event Locked();
    event LeafBurned(uint32 q);

    error NotLive();
    error NotFactory();
    error NotOwner();
    error IsLocked();
    error Reentered();
    error BadDeadline();
    error BadSignature();
    error BadKind();
    error Listed();
    error NotPending();
    error NotReady();
    error Expired();
    error StaleEpoch();
    error BadPreimage();
    error SendFailed();
    error OwnPad();

    constructor(address factory, address canary, address padV4, address locks, address lend, address hub, address alliances, address whype) {
        FACTORY = factory;
        CANARY = canary;
        PAD_V4 = padV4;
        LOCKS = locks;
        LEND = lend;
        HUB = hub;
        ALLIANCES = alliances;
        WHYPE = whype;
        _state = 2;
    }

    modifier live() {
        if (_state != 1) revert NotLive();
        if (_entered != 0) revert Reentered();
        _entered = 1;
        _;
        _entered = 0;
    }

    /// GUARDED owner only. Reads the canary as well, so a fired canary closes the ECDSA path even before anyone
    /// calls syncCanary.
    modifier guardedOwner() {
        if (msg.sender != owner) revert NotOwner();
        if (locked || (lockOnCanary && ICanary(CANARY).fired())) revert IsLocked();
        _;
    }

    function init(Policy calldata P) external {
        if (msg.sender != FACTORY || _state != 0) revert NotFactory();
        _state = 1;
        lmsI = P.lmsI;
        lmsRoot = P.lmsRoot;
        owner = P.owner;
        delay = P.delay;
        freezeHead = P.freezeHead;
        locked = P.startLocked;
        lockOnCanary = P.lockOnCanary;
        nextId = 1;
    }

    // ── inbound: anyone, fixed targets, value only moves in ───────────────────
    function pullFees(address quote) external live {
        IPadFees(PAD_V4).claimCreatorFees(quote, address(this));
    }

    function claimLock(uint256 id) external live {
        (address seller,,,,) = ILocks(LOCKS).listings(id);
        if (seller != address(0)) revert Listed(); // claiming would unlist it
        ILocks(LOCKS).claim(id, address(this));
    }

    function pullCredit() external live {
        ILocks(LOCKS).withdrawCredit(address(this));
    }

    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        if (_state != 1) revert NotLive();
        return this.onERC721Received.selector;
    }

    receive() external payable {
        if (_state != 1) revert NotLive();
        emit Received(msg.sender, msg.value);
    }

    // ── ECDSA owner, immediate, GUARDED only; none lowers what the vault holds ─
    function unlist(uint256 id) external live guardedOwner {
        ILocks(LOCKS).unlist(id);
    }

    function cancel(uint256 id) external live guardedOwner {
        if (pending[id].readyAt == 0) revert NotPending();
        delete pending[id];
        emit Cancelled(id);
    }

    function seal() external live guardedOwner {
        _lock();
        emit Sealed();
    }

    function request(Action calldata a) external live guardedOwner returns (uint256 id) {
        if (a.kind > LAST_KIND) revert BadKind();
        id = nextId++;
        bytes32 h = keccak256(abi.encode(a));
        uint64 readyAt = uint64(block.timestamp) + delay;
        pending[id] = Pending(h, readyAt, queueEpoch, a.kind);
        emit Requested(id, a.kind, h, readyAt, a.payload);
    }

    // ── ECDSA owner, delayed ─────────────────────────────────────────────────
    /// @param a the action exactly as requested (only its hash is stored)
    function execute(uint256 id, Action calldata a) external live guardedOwner {
        Pending memory p = pending[id];
        if (p.readyAt == 0 || p.actionHash != keccak256(abi.encode(a))) revert NotPending();
        if (p.epoch != queueEpoch) revert StaleEpoch();
        if (block.timestamp < p.readyAt) revert NotReady();
        if (block.timestamp > p.readyAt + EXECUTE_WINDOW) revert Expired();
        delete pending[id];
        _perform(a);
        emit Executed(id, a.kind, false, 0);
    }

    // ── post-quantum, any relayer ────────────────────────────────────────────
    function messageFor(uint32 q, uint64 deadline, uint8 kind, bytes32 payloadHash) public view returns (bytes32) {
        return sha256(abi.encode(DOMAIN, block.chainid, address(this), q, deadline, kind, payloadHash));
    }

    function executePQ(Action calldata a, uint64 deadline, uint32 q, bytes calldata lmsSig) external live {
        if (a.kind > LAST_KIND) revert BadKind();
        _checkPQ(q, deadline, a.kind, keccak256(abi.encode(a)), lmsSig);
        _perform(a);
        emit Executed(0, a.kind, true, q);
    }

    /// @notice Voids every pending ECDSA request and moves the vault to LOCKED.
    function vetoAll(uint64 deadline, uint32 q, bytes calldata lmsSig) external live {
        _checkPQ(q, deadline, VETO_KIND, bytes32(0), lmsSig);
        queueEpoch++;
        _lock();
        emit Vetoed(q);
    }

    /// @notice Retires the leaf of a released signature once its deadline has passed (it expired, its action
    ///         reverted, or it was withheld). Anyone holding the signature may call it; nothing else happens, but the
    ///         key's leaf counter moves past q, so no second signature on that leaf can ever be accepted.
    ///         Only expired signatures: executePQ and vetoAll need deadline >= block.timestamp and this needs
    ///         deadline < block.timestamp, so whoever copies a signature from the mempool cannot burn it ahead of
    ///         its own transaction (audits/17, finding 1).
    ///         `payloadHash` is keccak256(abi.encode(action)) for an action, or zero for a veto.
    function burnLeaf(uint8 kind, bytes32 payloadHash, uint64 deadline, uint32 q, bytes calldata lmsSig) external live {
        if (deadline >= block.timestamp) revert BadDeadline();
        _verifyPQ(q, deadline, kind, payloadHash, lmsSig);
        IFactory(FACTORY).consumeLeaf(q);
        emit LeafBurned(q);
    }

    function _checkPQ(uint32 q, uint64 deadline, uint8 kind, bytes32 payloadHash, bytes calldata sig) private {
        if (deadline < block.timestamp || deadline > block.timestamp + MAX_DEADLINE) revert BadDeadline();
        _verifyPQ(q, deadline, kind, payloadHash, sig);
        IFactory(FACTORY).consumeLeaf(q);
    }

    function _verifyPQ(uint32 q, uint64 deadline, uint8 kind, bytes32 payloadHash, bytes calldata sig) private view {
        // exact length, q inside the signature == q, q < 1024; both typecodes are checked inside verify
        if (LatchLMS.leafOf(sig) != q || q >= LatchLMS.LEAVES) revert BadSignature();
        if (!LatchLMS.verify(lmsI, lmsRoot, messageFor(q, deadline, kind, payloadHash), sig)) revert BadSignature();
    }

    // ── watchtower: cancel only ──────────────────────────────────────────────
    function freeze(bytes32 preimage) external live {
        bytes32 head = freezeHead;
        if (head == bytes32(0) || keccak256(abi.encodePacked(preimage)) != head) revert BadPreimage();
        freezeHead = preimage;
        queueEpoch++;
        emit Frozen(preimage);
    }

    function syncCanary() external live {
        if (!locked && lockOnCanary && ICanary(CANARY).fired()) _lock();
    }

    function _lock() private {
        if (!locked) {
            locked = true;
            emit Locked();
        }
    }

    // ── the exits ────────────────────────────────────────────────────────────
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
            if (address(this).balance > 0) _sendHype(to, address(this).balance);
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
            if (pad == PAD_V4) revert OwnPad(); // pullFees covers it
            IPadFees(pad).claimCreatorFees(quote, address(this));
        } else if (k == LAUNCH_V4) {
            (uint256 value, bytes memory launchArgs) = abi.decode(d, (uint256, bytes));
            (bool ok, bytes memory ret) = _egressNative(PAD_V4, value, abi.encodePacked(LAUNCH_V4_SELECTOR, launchArgs));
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
        } else {
            revert BadKind();
        }
    }

    function _sendHype(address to, uint256 amt) private {
        (bool ok,) = _egressNative(to, amt, "");
        if (!ok) revert SendFailed();
    }

    // ── egress ports (plan INV-10): every direct transfer out of the vault (HYPE sent, a token or an NFT transferred)
    //    is one of these three. Value also leaves indirectly, through calls that make another contract move it: LOCK
    //    approves LatchLocks, which pulls the tokens; LOCK_WITHDRAW has LatchLocks pay a chosen address; LOCK_LIST
    //    sells the lock; HUB_SET_STEWARD redirects a coin's Hub fees; CLAIM_FEES calls the pad it is given and asks
    //    it to pay this vault. Each of these runs only under the vault's PQ signature, like the ports.
    //    pq/scripts/check-ports.mjs fails on any value-moving call outside a port and on any outside call that is not
    //    on its allowlist or pays anyone but the vault; LOCK_WITHDRAW and HUB_SET_STEWARD are named there as exits.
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
