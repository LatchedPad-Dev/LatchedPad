// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Action} from "../contracts/LatchPQVaultTypes.sol";
import {vm, svm} from "./World.sol";
import {Base, IVault, all2, all3, all4, any2, imp} from "./Base.sol";

/// Calls that must never fail.
contract Freeze is Base {
    function _start() private returns (S memory s) {
        _anyState(); s = _read();
        vm.assume(all2(_inv(s), _bounded(s)));
    }
    /// I3: freeze with a live secret works in any state: locked, committed, frozen already, after the canary, whoever calls.
    /// (liveFreezes is at least 1 while a hash is live: I3_live_count and Birth.)
    function check_freeze_always_works(address who, bytes32 secret, address payee) public {
        gh = keccak256(abi.encode(secret, payee));
        S memory s = _start();
        vm.assume(all3(s.freezeOf == 1, s.liveFreezes >= 1, who != address(vault)));
        vm.prank(who);
        (bool ok,) = address(vault).call(abi.encodeCall(IVault.freeze, (secret, payee)));
        assert(ok);
    }
    function _sign(S memory s) private returns (bytes memory) {
        sigOk = true;
        vm.assume(any2(s.coldAlg == 1, s.coldAlg == 2));
        if (s.coldAlg == 1) return svm.createBytes(2508, "sig");
        bytes memory g = svm.createBytes(5076, "sig");
        uint256 a; uint256 b;
        assembly { a := shr(224, mload(add(g, 36))) b := shr(224, mload(add(g, 2600))) }
        vm.assume(all2(a < 1024, b < 1024));
        return g;
    }
    /// A freeze can't shut the owner out: the cold key can always unfreeze.
    function check_cold_key_can_unfreeze(address who, uint64 deadline) public {
        S memory s = _start();
        bytes memory g = _sign(s);
        vm.assume(all3(deadline >= block.timestamp, deadline <= block.timestamp + 30 days, who != address(vault)));
        vm.prank(who);
        (bool ok,) = address(vault).call(abi.encodeCall(IVault.executePQ, (Action(UNFREEZE, ""), deadline, g)));
        assert(ok);
    }
    /// The cold key of a vault that isn't COMMITTED can always send out any HYPE that isn't in the bounty reserve,
    /// frozen or locked or not.
    function check_cold_key_can_withdraw(address who, uint64 deadline, uint256 amount) public {
        S memory s = _start();
        bytes memory g = _sign(s);
        vm.assume(all4(deadline >= block.timestamp, deadline <= block.timestamp + 30 days, who != address(vault), s.committed == 0));
        unchecked { vm.assume(all2(amount <= s.bal, s.bal - amount >= s.escrow + s.open)); }
        vm.prank(who);
        (bool ok,) = address(vault).call(abi.encodeCall(IVault.executePQ, (Action(0, abi.encode(address(0xBEEF), amount)), deadline, g)));
        assert(ok);
    }
}
