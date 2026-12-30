// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Action} from "../contracts/LatchPQVaultTypes.sol";
import {PolicyV2, DepsV2} from "../contracts/v2/LatchPQVaultV2Types.sol";
import {vm, svm, ILog, World, VerifierModel, FactoryModel} from "./World.sol";

interface IVault {
    function init(PolicyV2 calldata) external;
    function pullFees(uint8, address) external;
    function claimLock(uint256) external;
    function pullCredit() external;
    function fundBounty() external payable;
    function uniswapV3SwapCallback(int256, int256, bytes calldata) external;
    function unlist(uint256) external;
    function cancel(uint256) external;
    function seal() external;
    function clearHot() external;
    function ackFreeze(uint256) external;
    function request(Action calldata) external returns (uint256);
    function execute(uint256, Action calldata) external;
    function executePQ(Action calldata, uint64, bytes calldata) external returns (uint256);
    function executeQueued(uint256, Action calldata) external;
    function vetoAll(uint64, bytes calldata) external;
    function executeHot(Action calldata, uint64, bytes calldata) external;
    function burnLeaf(bool, uint8, bytes32, uint64, bytes calldata) external;
    function freeze(bytes32, address) external;
    function releaseBounty(uint256) external;
    function syncCanary() external;
    function cold() external view returns (uint8, bytes16, bytes32);
    function hot() external view returns (uint8, bytes16, bytes32, uint128, uint16);
    function freezeState(bytes32) external view returns (uint8);
    function pending(uint256) external view returns (bytes32, uint64, uint64, uint8, bool);
    function claims(uint256) external view returns (address, uint64, uint128, uint8);
    function hotBase(uint32, address) external view returns (uint256);
    function hotSold(uint32, address) external view returns (uint256);
    function messageFor(uint32, uint64, uint8, bytes32) external view returns (bytes32);
}
/// Logic without jumps: every && would make the prover explore both sides.
function all2(bool a, bool b) pure returns (bool r) { assembly { r := and(a, b) } }
function all3(bool a, bool b, bool c) pure returns (bool r) { assembly { r := and(and(a, b), c) } }
function all4(bool a, bool b, bool c, bool d) pure returns (bool r) { assembly { r := and(and(a, b), and(c, d)) } }
function any2(bool a, bool b) pure returns (bool r) { assembly { r := or(a, b) } }
function any3(bool a, bool b, bool c) pure returns (bool r) { assembly { r := or(or(a, b), c) } }
function imp(bool a, bool b) pure returns (bool r) { assembly { r := or(iszero(a), b) } }
function pick(bool c, uint256 a, uint256 b) pure returns (uint256 r) { assembly { r := xor(b, and(sub(0, c), xor(a, b))) } }

interface IBal { function balanceOf(address) external view returns (uint256); }

/// Sets up the live vault code with arbitrary storage, and holds the state invariant and the reading of state.
abstract contract Base is ILog {
    // kinds, as in LatchPQVaultV2
    uint8 constant EXIT = 3; uint8 constant LAUNCH = 11; uint8 constant PROPOSE = 15;
    uint8 constant BUY = 19; uint8 constant SELL = 20; uint8 constant SWAP = 21;
    uint8 constant ROTATE = 22; uint8 constant SET_HOT = 23; uint8 constant CLEAR_HOT = 24; uint8 constant ADD_FREEZE = 25;
    uint8 constant REMOVE_FREEZE = 26; uint8 constant UNFREEZE = 27; uint8 constant ACK = 28; uint8 constant DISPUTE = 29;
    uint8 constant BOUNTY_WITHDRAW = 30;

    IVault vault;
    World whype; World pad5; World pad6; World locks; World other; World any;
    VerifierModel verifier; FactoryModel factory;

    // ── what happened during the call ──
    bool public touched;            // some outside contract was called to do something other than pay into the vault
    bool public badRecipient;       // a trade or a pull named someone other than the vault
    bool public badSpender;         // an approval went to an address outside the fixed list
    uint256 public openApproval;    // the last approval's amount
    bool public whypeSpent;         // WHYPE was transferred or approved by the vault
    uint256 public paidIn;          // HYPE the outside world sent to the vault during the call
    bool public leafSpent; bytes32 public leafKey; uint32 public leafIndex; bytes32 public leafChild;
    bytes32 public rotatedKey;
    bool public sigOk; bytes32 public child; bool public canaryFired; address public seller;

    function touch() external { touched = true; }
    function tradeTo(address to) external { badRecipient = any2(badRecipient, to != address(vault)); }
    function inbound(address to) external { badRecipient = any2(badRecipient, to != address(vault)); }
    function approved(address spender, uint256 amt) external {
        openApproval = amt;
        badSpender = any2(badSpender, !any2(any2(spender == address(locks), spender == address(other)), any2(spender == address(pad5), spender == address(pad6))));
        if (msg.sender == address(whype)) whypeSpent = any2(whypeSpent, amt != 0);
    }
    function moved(address) external { if (msg.sender == address(whype)) whypeSpent = true; }
    function inflow() external {
        uint256 x = svm.createUint(88, "inflow");
        unchecked { paidIn += x; vm.deal(address(vault), address(vault).balance + x); }
    }
    function leaf(bytes32 k, uint32 i, bytes32 c) external { leafSpent = true; leafKey = k; leafIndex = i; leafChild = c; }
    function rotatedTo(bytes32 k) external { rotatedKey = k; }

    function setUp() public {
        whype = new World(this); pad5 = new World(this); pad6 = new World(this); locks = new World(this);
        other = new World(this);  // the lender pool, the Hub, the alliances, the v4 pad, the canary
        any = new World(this);    // any other contract: tokens, payees, NFTs, pools
        verifier = new VerifierModel(this); factory = new FactoryModel(this);
        DepsV2 memory d = DepsV2(address(other), address(locks), address(other), address(other), address(other), address(whype),
            address(other), address(pad5), address(pad6), bytes4(0x11111111), bytes4(0x22222222), bytes4(0x33333333), address(0xF3), keccak256("pool code"));
        bytes memory code = bytes.concat(vm.getCode("LatchPQVaultV2.sol:LatchPQVaultV2"), abi.encode(address(factory), address(verifier), d));
        address v;
        assembly { v := create(0, add(code, 32), mload(code)) }
        require(v != address(0));
        vault = IVault(v);
    }

    /// Every storage slot, balance, time, canary, signature verdict and outside answer is free.
    function _anyState() internal {
        svm.enableSymbolicStorage(address(vault));
        vm.store(address(vault), 0, svm.createBytes32("slot0")); // the constructor wrote this one
        svm.enableSymbolicStorage(address(whype)); svm.enableSymbolicStorage(address(pad5)); svm.enableSymbolicStorage(address(pad6));
        svm.enableSymbolicStorage(address(locks)); svm.enableSymbolicStorage(address(other)); svm.enableSymbolicStorage(address(any));
        _freeWorld();
    }
    function _freeWorld() internal {
        vm.warp(svm.createUint(40, "now"));
        vm.deal(address(vault), svm.createUint(88, "vaultHype")); // 2^88 wei is 309 million HYPE
        sigOk = svm.createBool("sigOk"); child = svm.createBytes32("child");
        canaryFired = svm.createBool("canary"); seller = svm.createAddress("seller");
    }

    // ── reading the vault ──
    struct P { bytes32 hash; uint256 readyAt; uint256 epoch; uint256 kind; bool pq; }
    struct C { address payee; uint256 at; uint256 amount; uint256 state; }
    struct S {
        uint256 state; uint256 locked; uint256 lockOnCanary; uint256 committed; uint256 frozen; uint256 entered; uint256 delay; uint256 epoch;
        address owner; uint256 bounty; uint256 escrow; uint256 open; uint256 liveFreezes; uint256 nextId; uint256 nextClaim;
        uint256 exitEpoch; uint256 exitCount; uint256 hotDay; uint256 hotSpent; uint256 swapPool; uint256 swapIn;
        uint256 coldAlg; bytes32 coldKey; uint256 hotAlg; bytes32 hotKey; uint256 dailyHype; uint256 sellBps;
        uint256 bal; uint256 freezeOf; P p; C c; P q; C d;
    }
    function _w(uint256 slot) internal view returns (uint256) { return uint256(vm.load(address(vault), bytes32(slot))); }
    function _keyId(uint8 alg, bytes16 I, bytes32 root) internal pure returns (bytes32) { return keccak256(abi.encodePacked(alg, I, root)); }
    function _pending(uint256 id) internal view returns (P memory p) {
        (bytes32 h, uint64 r, uint64 e, uint8 k, bool q) = vault.pending(id);
        p = P(h, r, e, k, q);
    }
    function _claim(uint256 id) internal view returns (C memory c) {
        (address a, uint64 t, uint128 m, uint8 s) = vault.claims(id);
        c = C(a, t, m, s);
    }
    // the ones watched: any request, any claim, any freeze hash; and the request and claim the call itself names
    uint256 gp; uint256 gc; bytes32 gh; uint256 callId; uint256 callClaim;

    function _read() internal view returns (S memory s) {
        uint256 w = _w(0);
        s.state = uint8(w); s.locked = uint8(w >> 8); s.lockOnCanary = uint8(w >> 16); s.committed = uint8(w >> 24); s.frozen = uint8(w >> 32);
        s.entered = uint8(w >> 40); s.delay = uint32(w >> 48); s.epoch = uint64(w >> 80);
        s.owner = address(uint160(_w(1)));
        w = _w(7); s.bounty = uint128(w); s.escrow = w >> 128;
        w = _w(8); s.open = uint128(w); s.liveFreezes = uint32(w >> 128);
        s.nextId = _w(10); s.nextClaim = _w(12);
        w = _w(14); s.exitEpoch = uint64(w); s.exitCount = uint32(w >> 64); s.hotDay = uint32(w >> 96); s.hotSpent = w >> 128;
        s.swapPool = uint160(_w(17)); s.swapIn = uint160(_w(18));
        { (uint8 a, bytes16 I, bytes32 r) = vault.cold(); s.coldAlg = a; s.coldKey = _keyId(a, I, r); }
        { (uint8 a, bytes16 I, bytes32 r, uint128 dh, uint16 sb) = vault.hot(); s.hotAlg = a; s.hotKey = _keyId(a, I, r); s.dailyHype = dh; s.sellBps = sb; }
        s.bal = address(vault).balance;
        s.freezeOf = vault.freezeState(gh);
        s.p = _pending(gp); s.c = _claim(gc); s.q = _pending(callId); s.d = _claim(callClaim);
    }

    /// Kinds the ECDSA owner may ask for.
    function _ownerKind(uint256 k) internal pure returns (bool) { return all2(k <= 31, any2(k < ROTATE, k > DISPUTE)); }

    /// The state invariant: true of a new vault (Birth) and kept by every call (Steps). It holds for any request, claim and hash.
    function _inv(S memory s) internal view returns (bool ok) {
        unchecked {
            ok = all4(s.state == 1, s.entered == 0, s.locked <= 1, s.lockOnCanary <= 1);
            ok = all4(ok, s.committed <= 1, s.frozen <= 1, s.freezeOf <= 2);
            ok = all4(ok, s.swapPool == 0, s.swapIn == 0, s.nextId >= 1);
            ok = all4(ok, s.bal >= s.escrow + s.open, any2(s.committed == 0, s.hotAlg == 0), s.exitEpoch <= s.epoch); // I5; a COMMITTED vault has no hot key
            ok = all3(ok, _invP(s, s.p, gp), _invP(s, s.q, callId));
            ok = all3(ok, _invC(s, s.c, gc), _invC(s, s.d, callClaim));
        }
    }
    function _invP(S memory s, P memory p, uint256 id) private pure returns (bool) {
        // the cold key's requests: ROTATE, and under COMMITTED every kind but the four that never wait
        bool never = any2(any2(p.kind == CLEAR_HOT, p.kind == UNFREEZE), any2(p.kind == ACK, p.kind == DISPUTE));
        bool cold = any2(p.kind == ROTATE, all3(s.committed == 1, p.kind <= 31, !never));
        return any2(p.readyAt == 0, all4(id >= 1, id < s.nextId, p.epoch <= s.epoch, any2(all2(p.pq, cold), all2(!p.pq, _ownerKind(p.kind)))));
    }
    function _invC(S memory s, C memory c, uint256 id) private pure returns (bool) {
        return all2(c.state <= 3, imp(any2(id == 0, id > s.nextClaim), c.state == 0));
    }
    /// Counters that would need more transactions than the chain can hold to reach their limits.
    function _bounded(S memory s) internal pure returns (bool) {
        return all3(s.epoch < 2 ** 60, s.nextId < 2 ** 200, s.nextClaim < 2 ** 200);
    }

    /// Adds a property to the verdict; in naming mode, fails at once with the property's name in the counterexample.
    bool verdict = true; bool naming;
    function _must(bool ok, string memory name) internal {
        if (!naming) { verdict = all2(verdict, ok); return; }
        if (!ok) { vm.assume(svm.createUint(8, name) == 1); assert(false); }
    }
}
