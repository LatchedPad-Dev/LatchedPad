// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PolicyV2} from "../contracts/v2/LatchPQVaultV2Types.sol";
import {vm, svm} from "./World.sol";
import {all2, all3, all4, any2, imp} from "./Base.sol";
import {IFactory, realFactory} from "./Birth.sol";

/// The real factory: a key's counter only moves forward, so no leaf is ever accepted twice, and under one top leaf of an
/// HSS key only one child key is ever accepted. Any call, by anyone, from any storage.
contract Leaf {
    IFactory f;
    function setUp() public { f = realFactory(address(0xDEAD)); }

    struct G { uint256 next; bytes32 child; bool isVault; bytes32 keyOf; }
    bytes32 gk; uint32 gt; address gv; // any key, any top leaf, any vault
    function _g() private view returns (G memory) { return G(f.nextLeaf(gk), f.childOf(gk, gt), f.isVault(gv), f.keyOf(gv)); }
    function _start(address who) private returns (G memory) {
        svm.enableSymbolicStorage(address(f));
        gk = svm.createBytes32("anyKey"); gt = uint32(svm.createUint(32, "anyTop")); gv = svm.createAddress("anyVault");
        vm.assume(who != address(f));
        return _g();
    }
    function check_consumeLeaf(address who, bytes32 key, uint32 index, bytes32 child) public { _consume(who, key, index, child, false); }
    function reach_consumeLeaf(address who, bytes32 key, uint32 index, bytes32 child) public { _consume(who, key, index, child, true); }
    function _consume(address who, bytes32 key, uint32 index, bytes32 child, bool cover) private {
        G memory a = _start(who);
        bool vaultBefore = f.isVault(who); uint32 next = f.nextLeaf(key);
        vm.prank(who);
        (bool ok,) = address(f).call(abi.encodeCall(IFactory.consumeLeaf, (key, index, child)));
        if (cover) { assert(!ok); return; }
        if (!ok) return;
        G memory b = _g();
        assert(vaultBefore);                                      // only a vault this factory made
        assert(all2(index >= next, f.nextLeaf(key) == uint256(index) + 1)); // this leaf and every one before it are spent
        assert(b.next >= a.next);                                  // no key's counter ever goes back
        assert(imp(gk != key, b.next == a.next));                  // and only this key's moves
        assert(imp(a.child != 0, b.child == a.child));             // a top leaf's child is fixed for good
        assert(imp(child != 0, f.childOf(key, index >> 10) == child));
        assert(all2(b.isVault == a.isVault, b.keyOf == a.keyOf));
    }
    function check_rotated(address who, bytes32 key) public {
        G memory a = _start(who);
        bool vaultBefore = f.isVault(who);
        vm.prank(who);
        (bool ok,) = address(f).call(abi.encodeCall(IFactory.rotated, (key)));
        if (!ok) return;
        G memory b = _g();
        assert(vaultBefore);
        assert(all3(b.next == a.next, b.child == a.child, b.isVault == a.isVault));
        assert(b.keyOf == (gv == who ? key : a.keyOf));
    }
    function check_deploy(address who) public {
        G memory a = _start(who);
        PolicyV2 memory p = PolicyV2(uint8(svm.createUint(8, "alg")), bytes16(uint128(svm.createUint(128, "I"))), svm.createBytes32("root"), svm.createAddress("owner"),
            uint32(svm.createUint(32, "delay")), svm.createBool("startLocked"), svm.createBool("lockOnCanary"), svm.createBool("committed"),
            uint128(svm.createUint(128, "bounty")), new bytes32[](0));
        vm.prank(who);
        (bool ok, bytes memory r) = address(f).call(abi.encodeCall(IFactory.deploy, (p)));
        if (!ok) return;
        address v = abi.decode(r, (address));
        G memory b = _g();
        assert(all2(b.next == a.next, b.child == a.child));
        assert(imp(gv != v, all2(b.isVault == a.isVault, b.keyOf == a.keyOf)));
    }
}
