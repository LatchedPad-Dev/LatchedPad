// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Action} from "../contracts/LatchPQVaultTypes.sol";
import {vm, svm} from "./World.sol";
import {Base, IVault, all2, all3, all4, any2, imp} from "./Base.sol";

/// What a signature covers. The vault asks the verifier about exactly one thing: its own key, and the hash of the chain,
/// this vault, the leaf, the deadline, the kind and the whole action. Here the verifier says yes to everything else, and
/// every call must fail.
contract Signatures is Base {
    bytes sig; uint32 index; uint64 deadline;

    function _start(bool hss) private returns (S memory s) {
        _anyState();
        s = _read();
        vm.assume(_inv(s));
        deadline = uint64(svm.createUint(64, "deadline"));
        bytes memory g = svm.createBytes(hss ? 5076 : 2508, "sig");
        uint256 w0; uint256 w1;
        if (hss) { assembly { w0 := shr(224, mload(add(g, 36))) w1 := shr(224, mload(add(g, 2600))) } unchecked { index = uint32(w0 * 1024 + w1); } }
        else { assembly { w0 := shr(224, mload(add(g, 32))) } index = uint32(w0); }
        sig = g;
    }
    function _expect(bool hot, uint8 kind, bytes32 ph) private {
        uint8 alg; bytes16 I; bytes32 root;
        if (hot) (alg, I, root,,) = vault.hot(); else (alg, I, root) = vault.cold();
        bytes32 m = sha256(abi.encode(bytes32("LATCH-PQVAULT-v2"), block.chainid, address(vault), index, deadline, kind, ph));
        verifier.set(keccak256(abi.encode(alg, I, root, m)));
    }
    function _call(address who, bytes memory d) private returns (bool ok) {
        vm.assume(who != address(vault)); vm.prank(who);
        (ok,) = address(vault).call(d);
    }
    function _action(uint8 k) private view returns (Action memory) { return Action(k, svm.createBytes(192, "payload")); }

    function check_cold_lms(address who, uint8 k) public { _cold(who, k, false); }
    function check_cold_hss(address who, uint8 k) public { _cold(who, k, true); }
    function _cold(address who, uint8 k, bool hss) private {
        _start(hss); Action memory a = _action(k); _expect(false, k, keccak256(abi.encode(a)));
        assert(!_call(who, abi.encodeCall(IVault.executePQ, (a, deadline, sig))));
    }
    function check_hot_lms(address who, uint8 k) public { _hot(who, k, false); }
    function check_hot_hss(address who, uint8 k) public { _hot(who, k, true); }
    function _hot(address who, uint8 k, bool hss) private {
        _start(hss); Action memory a = _action(k); _expect(true, k, keccak256(abi.encode(a)));
        assert(!_call(who, abi.encodeCall(IVault.executeHot, (a, deadline, sig))));
    }
    function check_veto(address who, bool hss) public {
        _start(hss); _expect(false, 0xFF, 0);
        assert(!_call(who, abi.encodeCall(IVault.vetoAll, (deadline, sig))));
    }
    function check_burn(address who, bool hss, bool hot, uint8 k, bytes32 ph) public {
        _start(hss); _expect(hot, k, ph);
        assert(!_call(who, abi.encodeCall(IVault.burnLeaf, (hot, k, ph, deadline, sig))));
    }

    /// The leaf reported to the factory is the one in the signature, and the deadline is in its window: at most 30 days
    /// ahead, or for burnLeaf already past.
    function check_leaf_and_deadline_veto(address who, bool hss) public {
        S memory s = _start(hss);
        if (!_call(who, abi.encodeCall(IVault.vetoAll, (deadline, sig)))) return;
        assert(all4(leafIndex == index, leafChild == child, leafKey == s.coldKey, all2(deadline >= block.timestamp, deadline <= block.timestamp + 30 days)));
    }
    function check_leaf_and_deadline_burn(address who, bool hss, bool hot, uint8 k, bytes32 ph) public {
        S memory s = _start(hss);
        if (!_call(who, abi.encodeCall(IVault.burnLeaf, (hot, k, ph, deadline, sig)))) return;
        assert(all4(leafIndex == index, leafChild == child, leafKey == (hot ? s.hotKey : s.coldKey), deadline < block.timestamp));
    }
    /// The same window for cold-key and hot-key actions (UNFREEZE stands for the first: the check runs before the kind matters).
    function check_leaf_and_deadline_cold(address who, bool hss) public {
        S memory s = _start(hss);
        if (!_call(who, abi.encodeCall(IVault.executePQ, (_action(UNFREEZE), deadline, sig)))) return;
        assert(all4(leafIndex == index, leafChild == child, leafKey == s.coldKey, all2(deadline >= block.timestamp, deadline <= block.timestamp + 30 days)));
    }
}
