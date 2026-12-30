// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Action} from "../contracts/LatchPQVaultTypes.sol";
import {PolicyV2, DepsV2} from "../contracts/v2/LatchPQVaultV2Types.sol";
import {vm, svm} from "./World.sol";
import {Base, IVault, all2, all3, all4, any2, any3, imp} from "./Base.sol";

interface IFactory {
    function deploy(PolicyV2 calldata) external returns (address);
    function isVault(address) external view returns (bool);
    function keyOf(address) external view returns (bytes32);
    function nextLeaf(bytes32) external view returns (uint32);
    function childOf(bytes32, uint32) external view returns (bytes32);
    function consumeLeaf(bytes32, uint32, bytes32) external;
    function rotated(bytes32) external;
}
function realFactory(address dep) returns (IFactory f) {
    DepsV2 memory d = DepsV2(dep, dep, dep, dep, dep, dep, dep, dep, dep, bytes4(0x11111111), bytes4(0x22222222), bytes4(0x33333333), address(0xF3), keccak256("pool code"));
    bytes memory code = bytes.concat(vm.getCode("LatchPQVaultFactoryV2.sol:LatchPQVaultFactoryV2"), abi.encode(d));
    address a;
    assembly { a := create(0, add(code, 32), mload(code)) }
    require(a != address(0));
    f = IFactory(a);
}

/// A vault made by the real factory, from any policy it accepts, starts in the state Steps assumes.
contract Birth is Base {
    function _policy() private view returns (PolicyV2 memory p) {
        bytes32[] memory h = new bytes32[](2);
        h[0] = svm.createBytes32("h0"); h[1] = svm.createBytes32("h1");
        p = PolicyV2(uint8(svm.createUint(8, "alg")), bytes16(uint128(svm.createUint(128, "I"))), svm.createBytes32("root"), svm.createAddress("owner"),
            uint32(svm.createUint(32, "delay")), svm.createBool("startLocked"), svm.createBool("lockOnCanary"), svm.createBool("committed"),
            uint128(svm.createUint(128, "bounty")), h);
    }
    function check_birth() public {
        IFactory f = realFactory(address(other));
        PolicyV2 memory p = _policy();
        address v = f.deploy(p); // reverts for a policy that isn't valid: those paths end here
        vault = IVault(v);
        gp = svm.createUint256("anyRequest"); gc = svm.createUint256("anyClaim"); gh = svm.createBytes32("anyHash");
        S memory s = _read();
        assert(_inv(s));
        assert(all4(s.p.readyAt == 0, s.c.state == 0, s.epoch == 0, s.frozen == 0));
        assert(all4(s.coldKey == _keyId(p.alg, p.lmsI, p.lmsRoot), s.owner == p.owner, s.delay == p.delay, s.bounty == p.bounty));
        assert(all4((s.locked == 1) == p.startLocked, (s.lockOnCanary == 1) == p.lockOnCanary, (s.committed == 1) == p.committed, s.hotAlg == 0));
        assert(any2(all2(p.startLocked, p.owner == address(0)), all4(!p.startLocked, p.owner != address(0), p.delay >= 48 hours, p.delay <= 30 days)));
        // the freeze hashes given are live, no other is, and the count is right
        bytes32 a = p.freezeHashes[0]; bytes32 b = p.freezeHashes[1];
        assert((s.freezeOf == 1) == all2(gh != 0, any2(gh == a, gh == b)));
        uint256 n; bool two = all2(b != 0, a != b); bool one = a != 0;
        assembly { n := add(one, two) }
        assert(s.liveFreezes == n);
        assert(all3(f.isVault(v), f.keyOf(v) == s.coldKey, s.escrow + s.open == 0));
    }
    /// init works once, and only for the factory.
    function check_init_once(address who) public {
        _anyState();
        (uint8 st) = uint8(uint256(vm.load(address(vault), 0)));
        PolicyV2 memory p = _policy();
        vm.assume(who != address(vault));
        vm.prank(who);
        (bool ok,) = address(vault).call(abi.encodeCall(IVault.init, (p)));
        assert(imp(ok, all2(who == address(factory), st == 0)));
    }
    /// Every guarded function, with any arguments, refuses while another call is running (so nothing an outside contract
    /// does mid-call can re-enter), and on anything but a live vault: the implementation itself, or a clone before init.
    function check_no_reentry_1(uint8 which, address who) public { vm.assume(which < 7); _refuses(which, who); }
    function check_no_reentry_2(uint8 which, address who) public { vm.assume(all2(which >= 7, which < 14)); _refuses(which, who); }
    function check_no_reentry_3(uint8 which, address who) public { vm.assume(all2(which >= 14, which < 20)); _refuses(which, who); }
    function _refuses(uint8 which, address who) private {
        _anyState();
        uint256 w = uint256(vm.load(address(vault), 0));
        vm.assume(any2(uint8(w) != 1, uint8(w >> 40) != 0));
        vm.assume(who != address(vault));
        bytes memory d = _guarded(which);
        vm.prank(who);
        (bool ok,) = address(vault).call(d);
        assert(!ok);
    }
    function _guarded(uint8 i) private view returns (bytes memory) {
        uint256 x = svm.createUint256("x"); address y = svm.createAddress("y"); bytes32 z = svm.createBytes32("z");
        uint64 t = uint64(svm.createUint(64, "t")); uint8 k = uint8(svm.createUint(8, "k"));
        Action memory a = Action(k, svm.createBytes(192, "payload")); bytes memory g = svm.createBytes(2508, "sig");
        if (i == 0) return abi.encodeCall(IVault.pullFees, (k, y));
        if (i == 1) return abi.encodeCall(IVault.claimLock, (x));
        if (i == 2) return abi.encodeCall(IVault.pullCredit, ());
        if (i == 3) return abi.encodeCall(IVault.fundBounty, ());
        if (i == 4) return abi.encodeCall(IVault.unlist, (x));
        if (i == 5) return abi.encodeCall(IVault.cancel, (x));
        if (i == 6) return abi.encodeCall(IVault.seal, ());
        if (i == 7) return abi.encodeCall(IVault.clearHot, ());
        if (i == 8) return abi.encodeCall(IVault.ackFreeze, (x));
        if (i == 9) return abi.encodeCall(IVault.request, (a));
        if (i == 10) return abi.encodeCall(IVault.execute, (x, a));
        if (i == 11) return abi.encodeCall(IVault.executePQ, (a, t, g));
        if (i == 12) return abi.encodeCall(IVault.executeQueued, (x, a));
        if (i == 13) return abi.encodeCall(IVault.vetoAll, (t, g));
        if (i == 14) return abi.encodeCall(IVault.executeHot, (a, t, g));
        if (i == 15) return abi.encodeCall(IVault.burnLeaf, (k == 1, k, z, t, g));
        if (i == 16) return abi.encodeCall(IVault.freeze, (z, y));
        if (i == 17) return abi.encodeCall(IVault.releaseBounty, (x));
        if (i == 18) return abi.encodeCall(IVault.syncCanary, ());
        return abi.encodeCall(IVault.request, (Action(k, "")));
    }
    /// Even in the middle of a swap, only the pool being swapped against can ask for the input.
    function check_callback_only_from_the_pool(address who, int256 a, int256 b) public {
        _anyState();
        address pool = address(uint160(uint256(vm.load(address(vault), bytes32(uint256(17))))));
        vm.assume(who != address(vault));
        vm.prank(who);
        (bool ok,) = address(vault).call(abi.encodeCall(IVault.uniswapV3SwapCallback, (a, b, "")));
        assert(imp(ok, all2(who == pool, pool != address(0))));
    }
    /// Nothing sends HYPE to an implementation or an unborn clone.
    function check_receive_only_live(address who) public {
        _anyState();
        vm.assume(all2(uint8(uint256(vm.load(address(vault), 0))) != 1, who != address(vault)));
        vm.prank(who);
        (bool ok,) = address(vault).call("");
        assert(!ok);
    }
}
