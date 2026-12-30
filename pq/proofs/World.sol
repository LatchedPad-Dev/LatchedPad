// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface Vm {
    function assume(bool) external;
    function prank(address) external;
    function deal(address, uint256) external;
    function warp(uint256) external;
    function store(address, bytes32, bytes32) external;
    function load(address, bytes32) external view returns (bytes32);
    function getCode(string calldata) external view returns (bytes memory);
    function etch(address, bytes calldata) external;
}
interface Svm {
    function createUint(uint256 bits, string calldata name) external view returns (uint256);
    function createUint256(string calldata name) external view returns (uint256);
    function createInt256(string calldata name) external view returns (int256);
    function createBytes(uint256 n, string calldata name) external view returns (bytes memory);
    function createBytes32(string calldata name) external view returns (bytes32);
    function createAddress(string calldata name) external view returns (address);
    function createBool(string calldata name) external view returns (bool);
    function enableSymbolicStorage(address) external;
}
Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
Svm constant svm = Svm(address(uint160(uint256(keccak256("svm cheat code")))));

/// What the outside world reports to the running proof.
interface ILog {
    function touch() external;
    function tradeTo(address to) external;
    function inbound(address to) external;
    function approved(address spender, uint256 amt) external;
    function moved(address to) external;
    function inflow() external;
    function leaf(bytes32 key, uint32 index, bytes32 child) external;
    function rotatedTo(bytes32 key) external;
    function sigOk() external view returns (bool);
    function child() external view returns (bytes32);
    function canaryFired() external view returns (bool);
    function seller() external view returns (address);
}
interface ISwapCallback { function uniswapV3SwapCallback(int256, int256, bytes calldata) external; }

/// Any outside contract: a token, a pad, the locks, the Hub, a pool, a payee. It answers whatever it likes, its balances
/// change however they like, and it may send HYPE to the vault during any call. It reports each call to the proof.
contract World {
    ILog immutable log;
    uint256 public bal; // what balanceOf says about the vault; changes freely on every call that isn't static

    constructor(ILog l) { log = l; }

    function _free() internal { bal = svm.createUint(200, "bal"); log.inflow(); }

    // reads
    function balanceOf(address) external view returns (uint256) { return bal; }
    function fired() external view returns (bool) { return log.canaryFired(); }
    function listings(uint256) external view returns (address, uint128, uint128, uint64, uint64) { return (log.seller(), 0, 0, 0, 0); }

    // pulls into the vault
    function claimCreatorFees(address, address to) external { log.inbound(to); _free(); }
    function claim(uint256, address to) external returns (uint256) { log.inbound(to); _free(); return svm.createUint256("claimed"); }
    function withdrawCredit(address to) external { log.inbound(to); _free(); }
    function unlist(uint256) external { _free(); }

    // trades
    function buy(address, uint256, uint256, uint256) external payable { log.touch(); _free(); }
    function sell(address, uint256, uint256, address to, uint256) external { log.touch(); log.tradeTo(to); _free(); }
    function swap(address to, bool, int256, uint160, bytes calldata) external returns (int256 a0, int256 a1) {
        log.touch(); log.tradeTo(to); _free();
        if (svm.createBool("callsBack")) ISwapCallback(msg.sender).uniswapV3SwapCallback(svm.createInt256("d0"), svm.createInt256("d1"), "");
        return (svm.createInt256("a0"), svm.createInt256("a1"));
    }
    function deposit() external payable { log.touch(); _free(); }
    function withdraw(uint256) external { log.touch(); _free(); }

    // tokens
    function approve(address spender, uint256 amt) external returns (bool ok) {
        log.touch(); ok = svm.createBool("approveOk");
        if (ok) log.approved(spender, amt);
        _free();
    }
    function transfer(address to, uint256) external returns (bool) { log.touch(); log.moved(to); _free(); return svm.createBool("transferOk"); }

    // anything else
    fallback() external payable {
        log.touch(); _free();
        bytes memory r = svm.createBytes(64, "ret");
        assembly { return(add(r, 32), 64) }
    }
    receive() external payable { log.inflow(); }
}

/// The signature check, as a yes or no the proof picks freely. In WRONG mode it says yes to everything except the one
/// message the vault should be asking about.
contract VerifierModel {
    ILog immutable log;
    bool public wrongOnly;
    bytes32 public expected;
    constructor(ILog l) { log = l; }
    function set(bytes32 e) external { wrongOnly = true; expected = e; }
    function verify(uint8 alg, bytes16 I, bytes32 root, bytes32 message, bytes calldata) external view returns (bool, bytes32) {
        if (wrongOnly) return (keccak256(abi.encode(alg, I, root, message)) != expected, log.child());
        return (log.sigOk(), log.child());
    }
}

/// The factory's side of a signature: it reports the leaf the vault spends. The real factory has its own proofs (Leaf.sol).
contract FactoryModel {
    ILog immutable log;
    constructor(ILog l) { log = l; }
    function consumeLeaf(bytes32 key, uint32 index, bytes32 child) external { log.leaf(key, index, child); }
    function rotated(bytes32 key) external { log.rotatedTo(key); }
}
