// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Action} from "../contracts/LatchPQVaultTypes.sol";
import {vm, svm} from "./World.sol";
import {Base, IVault, IBal, all2, all3, all4, any2, any3, imp, pick} from "./Base.sol";

/// One call, by anyone, with any arguments, from any state that satisfies the invariant. Each check_ function covers one
/// way in; _after states what must be true whichever it was. Together with Birth this covers any number of calls.
contract Steps is Base {
    enum Fn { PULL, FUND, CALLBACK, UNLIST, CANCEL, SEAL, CLEAR_HOT_OWNER, ACK_OWNER, REQUEST, EXECUTE, EXECUTE_PQ, EXECUTE_QUEUED, VETO, HOT, BURN, FREEZE, RELEASE, SYNC, RECEIVE, INIT }

    Fn fn; uint256 kind = 999; bytes32 actionHash; address caller; uint256 value; uint256 argAmount; bytes32 freezeHash;
    address tin; bool hypeIn; uint256 heldBefore; uint256 heldAfter; uint256 baseBefore; uint256 soldBefore;
    bytes32 h0; bytes32 h1; // the hashes an ADD_FREEZE or REMOVE_FREEZE names
    bool cover; // reach_ functions ask for one successful call, to show the proofs aren't about nothing

    // ── the ways in ──────────────────────────────────────────────────────────
    function check_pulls(uint8 which, uint8 version, address quote, uint256 id) public {
        _begin(Fn.PULL);
        _go(which == 0 ? abi.encodeCall(IVault.pullFees, (version, quote)) : which == 1 ? abi.encodeCall(IVault.claimLock, (id)) : abi.encodeCall(IVault.pullCredit, ()));
    }
    function check_fundBounty() public { _begin(Fn.FUND); value = svm.createUint(88, "value"); _go(abi.encodeCall(IVault.fundBounty, ())); }
    function check_receive() public { _begin(Fn.RECEIVE); value = svm.createUint(88, "value"); _go(""); }
    function check_callback(int256 a, int256 b) public { _begin(Fn.CALLBACK); _go(abi.encodeCall(IVault.uniswapV3SwapCallback, (a, b, ""))); }
    function check_unlist(uint256 id) public { _begin(Fn.UNLIST); _go(abi.encodeCall(IVault.unlist, (id))); }
    function check_cancel() public { _begin(Fn.CANCEL); _go(abi.encodeCall(IVault.cancel, (callId))); }
    function check_seal() public { _begin(Fn.SEAL); _go(abi.encodeCall(IVault.seal, ())); }
    function check_clearHot() public { _begin(Fn.CLEAR_HOT_OWNER); _go(abi.encodeCall(IVault.clearHot, ())); }
    function check_ackFreeze() public { _begin(Fn.ACK_OWNER); _go(abi.encodeCall(IVault.ackFreeze, (callClaim))); }
    function check_releaseBounty() public { _begin(Fn.RELEASE); _go(abi.encodeCall(IVault.releaseBounty, (callClaim))); }
    function check_syncCanary() public { _begin(Fn.SYNC); _go(abi.encodeCall(IVault.syncCanary, ())); }
    function check_vetoAll(uint64 deadline) public { _begin(Fn.VETO); _go(abi.encodeCall(IVault.vetoAll, (deadline, _sig()))); }
    function check_burnLeaf(bool hotKey, uint8 k, bytes32 ph, uint64 deadline) public { _begin(Fn.BURN); _go(abi.encodeCall(IVault.burnLeaf, (hotKey, k, ph, deadline, _sig()))); }
    function check_freeze(bytes32 secret, address payee) public {
        _begin(Fn.FREEZE); freezeHash = keccak256(abi.encode(secret, payee));
        _go(abi.encodeCall(IVault.freeze, (secret, payee)));
    }
    /// Any kind, any 192-byte payload: request only stores the hash.
    function check_request(uint8 k) public {
        _begin(Fn.REQUEST);
        vm.assume(block.timestamp != 0); // with no delay a request is ready now, and readyAt 0 means "no request"
        Action memory a = Action(k, svm.createBytes(192, "payload")); _named(a);
        _go(abi.encodeCall(IVault.request, (a)));
    }

    // the three ways an action runs, by group of kinds
    function check_execute_send() public { _run(Fn.EXECUTE, _flat(0, 2)); }
    function check_execute_exit_one() public { _run(Fn.EXECUTE, _exit(1)); }
    function check_execute_exit_two() public { _run(Fn.EXECUTE, _exit(2)); }
    function check_execute_locks() public { _run(Fn.EXECUTE, _flat(4, 7)); }
    function check_execute_lend_fees() public { _run(Fn.EXECUTE, _flat(8, 10)); }
    function check_execute_launch() public { _run(Fn.EXECUTE, _launch()); }
    function check_execute_hub() public { _run(Fn.EXECUTE, _flat(12, 14)); }
    function check_execute_propose() public { _run(Fn.EXECUTE, _propose()); }
    function check_execute_alliance() public { _run(Fn.EXECUTE, _flat(16, 18)); }
    function check_execute_buy() public { _run(Fn.EXECUTE, _flat(19, 19)); }
    function check_execute_sell() public { _run(Fn.EXECUTE, _flat(20, 20)); }
    function check_execute_swap() public { _run(Fn.EXECUTE, _swapAction()); }
    function check_execute_keys() public { _run(Fn.EXECUTE, _flat(22, 24)); }
    function check_execute_freezes() public { _run(Fn.EXECUTE, _hashes()); }
    function check_execute_rest() public { _run(Fn.EXECUTE, _flat(27, 255)); }

    function check_executePQ_send() public { _run(Fn.EXECUTE_PQ, _flat(0, 2)); }
    function check_executePQ_exit_one() public { _run(Fn.EXECUTE_PQ, _exit(1)); }
    function check_executePQ_exit_two() public { _run(Fn.EXECUTE_PQ, _exit(2)); }
    function check_executePQ_locks() public { _run(Fn.EXECUTE_PQ, _flat(4, 7)); }
    function check_executePQ_lend_fees() public { _run(Fn.EXECUTE_PQ, _flat(8, 10)); }
    function check_executePQ_launch() public { _run(Fn.EXECUTE_PQ, _launch()); }
    function check_executePQ_hub() public { _run(Fn.EXECUTE_PQ, _flat(12, 14)); }
    function check_executePQ_propose() public { _run(Fn.EXECUTE_PQ, _propose()); }
    function check_executePQ_alliance() public { _run(Fn.EXECUTE_PQ, _flat(16, 18)); }
    function check_executePQ_buy() public { _run(Fn.EXECUTE_PQ, _flat(19, 19)); }
    function check_executePQ_sell() public { _run(Fn.EXECUTE_PQ, _flat(20, 20)); }
    function check_executePQ_swap() public { _run(Fn.EXECUTE_PQ, _swapAction()); }
    function check_executePQ_keys() public { _run(Fn.EXECUTE_PQ, _flat(22, 24)); }
    function check_executePQ_freezes() public { _run(Fn.EXECUTE_PQ, _hashes()); }
    function check_executePQ_rest() public { _run(Fn.EXECUTE_PQ, _flat(27, 255)); }

    function check_executeQueued_send() public { _run(Fn.EXECUTE_QUEUED, _flat(0, 2)); }
    function check_executeQueued_exit_one() public { _run(Fn.EXECUTE_QUEUED, _exit(1)); }
    function check_executeQueued_exit_two() public { _run(Fn.EXECUTE_QUEUED, _exit(2)); }
    function check_executeQueued_locks() public { _run(Fn.EXECUTE_QUEUED, _flat(4, 7)); }
    function check_executeQueued_lend_fees() public { _run(Fn.EXECUTE_QUEUED, _flat(8, 10)); }
    function check_executeQueued_launch() public { _run(Fn.EXECUTE_QUEUED, _launch()); }
    function check_executeQueued_hub() public { _run(Fn.EXECUTE_QUEUED, _flat(12, 14)); }
    function check_executeQueued_propose() public { _run(Fn.EXECUTE_QUEUED, _propose()); }
    function check_executeQueued_alliance() public { _run(Fn.EXECUTE_QUEUED, _flat(16, 18)); }
    function check_executeQueued_buy() public { _run(Fn.EXECUTE_QUEUED, _flat(19, 19)); }
    function check_executeQueued_sell() public { _run(Fn.EXECUTE_QUEUED, _flat(20, 20)); }
    function check_executeQueued_swap() public { _run(Fn.EXECUTE_QUEUED, _swapAction()); }
    function check_executeQueued_keys() public { _run(Fn.EXECUTE_QUEUED, _flat(22, 24)); }
    function check_executeQueued_freezes() public { _run(Fn.EXECUTE_QUEUED, _hashes()); }
    function check_executeQueued_rest() public { _run(Fn.EXECUTE_QUEUED, _flat(27, 255)); }

    function check_executeHot_buy_with_hype() public { _run(Fn.HOT, _buyWith(address(0))); }
    function check_executeHot_buy_with_whype() public { _run(Fn.HOT, _buyWith(address(whype))); }
    // by which contract the input token is; check_hot_input_not_a_token_* cover every address that is none of them
    function check_executeHot_buy_with_any() public { _run(Fn.HOT, _buyWith(address(any))); }
    function check_executeHot_buy_with_other() public { _run(Fn.HOT, _buyWith(address(other))); }
    function check_executeHot_buy_with_locks() public { _run(Fn.HOT, _buyWith(address(locks))); }
    function check_executeHot_buy_with_pad5() public { _run(Fn.HOT, _buyWith(address(pad5))); }
    function check_executeHot_buy_with_pad6() public { _run(Fn.HOT, _buyWith(address(pad6))); }
    /// The input is an address with no token behind it: nothing there, or the vault, its verifier or its factory. The hot
    /// proofs measure the input's balance themselves and so leave this case out; here the vault must refuse the trade.
    function check_hot_input_not_a_token_buy() public { _refused(_buyWith(_unlisted())); }
    function check_hot_input_not_a_token_sell() public {
        _refused(Action(SELL, abi.encode(uint8(svm.createUint(8, "version")), _unlisted(), svm.createUint256("amount"), svm.createUint256("minOut"), svm.createUint256("tradeDeadline"))));
    }
    function check_hot_input_not_a_token_swap() public {
        address q = _unlisted(); Action memory a = _swapFrom(q);
        vm.assume(q != poolAt); // the pool as the input token is in check_executeHot_swap_from_the_rest
        _refused(a);
    }
    function check_executeHot_sell() public { _run(Fn.HOT, _flat(20, 20)); }
    function check_executeHot_swap_from_hype() public { _run(Fn.HOT, _swapFrom(address(0))); }
    function check_executeHot_swap_from_whype() public { _run(Fn.HOT, _swapFrom(address(whype))); }
    function check_executeHot_swap_from_any() public { _run(Fn.HOT, _swapFrom(address(any))); }
    function check_executeHot_swap_from_other() public { _run(Fn.HOT, _swapFrom(address(other))); }
    function check_executeHot_swap_from_locks() public { _run(Fn.HOT, _swapFrom(address(locks))); }
    function check_executeHot_swap_from_pad5() public { _run(Fn.HOT, _swapFrom(address(pad5))); }
    function check_executeHot_swap_from_pad6() public { _run(Fn.HOT, _swapFrom(address(pad6))); }
    function check_executeHot_swap_from_the_rest() public { _run(Fn.HOT, _swapFrom(_unlisted())); }
    function check_executeHot_others(uint8 k) public {
        vm.assume(any2(k < 19, k > 21));
        _run(Fn.HOT, Action(k, svm.createBytes(192, "payload")));
    }

    // ── every kind of action can succeed: these must FAIL (a counterexample is one working call) ──
    function reach_kind_00() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(0, 0)); }
    function reach_kind_01() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(1, 1)); }
    function reach_kind_02() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(2, 2)); }
    function reach_kind_03() public { cover = true; _run(Fn.EXECUTE_PQ, _exit(1)); }
    function reach_kind_04() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(4, 4)); }
    function reach_kind_05() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(5, 5)); }
    function reach_kind_06() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(6, 6)); }
    function reach_kind_07() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(7, 7)); }
    function reach_kind_08() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(8, 8)); }
    function reach_kind_09() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(9, 9)); }
    function reach_kind_10() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(10, 10)); }
    function reach_kind_11() public { cover = true; _run(Fn.EXECUTE_PQ, _launch()); }
    function reach_kind_12() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(12, 12)); }
    function reach_kind_13() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(13, 13)); }
    function reach_kind_14() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(14, 14)); }
    function reach_kind_15() public { cover = true; _run(Fn.EXECUTE_PQ, _propose()); }
    function reach_kind_16() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(16, 16)); }
    function reach_kind_17() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(17, 17)); }
    function reach_kind_18() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(18, 18)); }
    function reach_kind_19() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(19, 19)); }
    function reach_kind_20() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(20, 20)); }
    function reach_kind_21() public { cover = true; _run(Fn.EXECUTE_PQ, _swapAction()); }
    function reach_kind_22() public { cover = true; _run(Fn.EXECUTE_QUEUED, _flat(22, 22)); }
    function reach_kind_23() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(23, 23)); }
    function reach_kind_24() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(24, 24)); }
    function reach_kind_25() public { cover = true; _run(Fn.EXECUTE_PQ, _hashesOf(ADD_FREEZE)); }
    function reach_kind_26() public { cover = true; _run(Fn.EXECUTE_PQ, _hashesOf(REMOVE_FREEZE)); }
    function reach_kind_27() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(27, 27)); }
    function reach_kind_28() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(28, 28)); }
    function reach_kind_29() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(29, 29)); }
    function reach_kind_30() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(30, 30)); }
    function reach_kind_31() public { cover = true; _run(Fn.EXECUTE_PQ, _flat(31, 31)); }
    // and so can every other way in
    function reach_owner_send() public { cover = true; _run(Fn.EXECUTE, _flat(0, 0)); }
    function reach_queued_send() public { cover = true; _run(Fn.EXECUTE_QUEUED, _flat(0, 0)); }
    function reach_hot_buy() public { cover = true; _run(Fn.HOT, _flat(19, 19)); }
    function reach_hot_buy_with_whype() public { cover = true; _run(Fn.HOT, _buyWith(address(whype))); }
    function reach_hot_buy_with_any() public { cover = true; _run(Fn.HOT, _buyWith(address(any))); }
    function reach_hot_buy_with_other() public { cover = true; _run(Fn.HOT, _buyWith(address(other))); }
    function reach_hot_buy_with_locks() public { cover = true; _run(Fn.HOT, _buyWith(address(locks))); }
    function reach_hot_buy_with_pad5() public { cover = true; _run(Fn.HOT, _buyWith(address(pad5))); }
    function reach_hot_buy_with_pad6() public { cover = true; _run(Fn.HOT, _buyWith(address(pad6))); }
    function reach_hot_swap_from_whype() public { cover = true; _run(Fn.HOT, _swapFrom(address(whype))); }
    function reach_hot_swap_from_any() public { cover = true; _run(Fn.HOT, _swapFrom(address(any))); }
    function reach_hot_swap_from_other() public { cover = true; _run(Fn.HOT, _swapFrom(address(other))); }
    function reach_hot_swap_from_locks() public { cover = true; _run(Fn.HOT, _swapFrom(address(locks))); }
    function reach_hot_swap_from_pad5() public { cover = true; _run(Fn.HOT, _swapFrom(address(pad5))); }
    function reach_hot_swap_from_pad6() public { cover = true; _run(Fn.HOT, _swapFrom(address(pad6))); }
    function reach_exit_two() public { cover = true; _run(Fn.EXECUTE_PQ, _exit(2)); }
    function reach_hot_sell() public { cover = true; _run(Fn.HOT, _flat(20, 20)); }
    function reach_hot_swap() public { cover = true; _run(Fn.HOT, _swapAction()); }
    function reach_request(uint8 k) public { cover = true; check_request(k); }
    function reach_cancel() public { cover = true; check_cancel(); }
    function reach_seal() public { cover = true; check_seal(); }
    function reach_unlist(uint256 id) public { cover = true; check_unlist(id); }
    function reach_clearHot() public { cover = true; check_clearHot(); }
    function reach_ackFreeze() public { cover = true; check_ackFreeze(); }
    function reach_release() public { cover = true; check_releaseBounty(); }
    function reach_freeze(bytes32 x, address y) public { cover = true; check_freeze(x, y); }
    function reach_fund() public { cover = true; check_fundBounty(); }
    function reach_pulls(uint8 w, uint8 v, address q, uint256 id) public { cover = true; check_pulls(w, v, q, id); }
    function reach_veto(uint64 d) public { cover = true; check_vetoAll(d); }
    function reach_burn(bool h, uint8 k, bytes32 p, uint64 d) public { cover = true; check_burnLeaf(h, k, p, d); }

    // ── actions ──────────────────────────────────────────────────────────────
    /// Kinds whose arguments are all plain words: any 192 bytes, which is at least as long as each of them reads.
    function _flat(uint8 from, uint8 to) internal returns (Action memory a) {
        uint8 k = from == to ? from : uint8(svm.createUint(8, "kind"));
        vm.assume(all4(k >= from, k <= to, k != ADD_FREEZE, k != REMOVE_FREEZE));
        a = Action(k, svm.createBytes(192, "payload"));
    }
    /// EXIT with one token at any address, or two known contracts' tokens (one of them the lock contract); and one lock.
    function _exit(uint256 n) internal view returns (Action memory) {
        address[] memory t = new address[](n);
        if (n == 1) t[0] = svm.createAddress("token"); else { t[0] = address(any); t[1] = address(locks); }
        uint256[] memory l = new uint256[](1);
        l[0] = svm.createUint256("lock");
        return Action(EXIT, abi.encode(svm.createAddress("to"), t, l));
    }
    function _buyWith(address quote) internal view returns (Action memory) {
        return Action(BUY, abi.encode(uint8(svm.createUint(8, "version")), svm.createAddress("coin"), quote, svm.createUint256("tokensOut"), svm.createUint256("maxIn"), svm.createUint256("tradeDeadline")));
    }
    /// A swap of any pair at any fee, with a pool in place at the address the vault works out for it.
    function _swapAction() internal returns (Action memory) { return _swapFrom(svm.createAddress("tokenIn")); }
    /// Any address other than HYPE, WHYPE and the five modelled contracts.
    function _unlisted() internal returns (address q) {
        q = svm.createAddress("unlisted");
        vm.assume(all4(q != address(0), q != address(whype), q != address(any), q != address(other)));
        vm.assume(all3(q != address(locks), q != address(pad5), q != address(pad6)));
    }
    address poolAt;
    function _swapFrom(address i) internal returns (Action memory) {
        address o = svm.createAddress("tokenOut"); uint24 fee = uint24(svm.createUint(24, "fee"));
        address x = i == address(0) ? address(whype) : i; address y = o == address(0) ? address(whype) : o;
        (address t0, address t1) = x < y ? (x, y) : (y, x);
        address pool = address(uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(0xF3), keccak256(abi.encode(t0, t1, fee)), keccak256("pool code"))))));
        vm.etch(pool, address(any).code); poolAt = pool;
        svm.enableSymbolicStorage(pool);
        return Action(SWAP, abi.encode(i, o, fee, svm.createUint256("amountIn"), svm.createUint256("minOut"), svm.createUint256("tradeDeadline")));
    }
    function _launch() internal view returns (Action memory) {
        return Action(LAUNCH, abi.encode(uint8(svm.createUint(8, "version")), svm.createUint256("launchValue"), svm.createBytes(64, "launchArgs")));
    }
    function _propose() internal view returns (Action memory) {
        address[] memory m = new address[](2);
        m[0] = svm.createAddress("m0"); m[1] = svm.createAddress("m1");
        return Action(PROPOSE, abi.encode(m, uint16(svm.createUint(16, "burnBps"))));
    }
    function _hashes() internal returns (Action memory) {
        bytes32[] memory h = new bytes32[](2);
        h0 = svm.createBytes32("h0"); h1 = svm.createBytes32("h1"); h[0] = h0; h[1] = h1;
        return Action(svm.createBool("add") ? ADD_FREEZE : REMOVE_FREEZE, abi.encode(h));
    }
    function _hashesOf(uint8 k) internal returns (Action memory a) { a = _hashes(); a.kind = k; }
    /// Signatures of both schemes, by their exact lengths; the content is free.
    function _sig() internal view returns (bytes memory) {
        return svm.createBool("hss") ? svm.createBytes(5076, "sig2") : svm.createBytes(2508, "sig1");
    }

    // ── the call ─────────────────────────────────────────────────────────────
    function _begin(Fn f) internal {
        fn = f; _anyState();
        caller = svm.createAddress("caller"); vm.assume(all2(caller != address(vault), caller != address(0)));
        gp = svm.createUint256("anyRequest"); gc = svm.createUint256("anyClaim"); gh = svm.createBytes32("anyHash");
        callId = svm.createUint256("id"); callClaim = svm.createUint256("claim");
    }
    function _named(Action memory a) internal { kind = a.kind; actionHash = keccak256(abi.encode(a)); }

    function _run(Fn f, Action memory a) internal {
        _begin(f); _named(a);
        bytes memory d = a.payload;
        if (kind == ACK || kind == DISPUTE) { uint256 c; assembly { c := mload(add(d, 32)) } callClaim = c; }
        if (kind == 0 || kind == BOUNTY_WITHDRAW) { uint256 m; assembly { m := mload(add(d, 64)) } argAmount = m; }
        if (f == Fn.EXECUTE) _go(abi.encodeCall(IVault.execute, (callId, a)));
        else if (f == Fn.EXECUTE_QUEUED) _go(abi.encodeCall(IVault.executeQueued, (callId, a)));
        else {
            uint64 deadline = uint64(svm.createUint(64, "deadline"));
            if (f == Fn.EXECUTE_PQ) _go(abi.encodeCall(IVault.executePQ, (a, deadline, _sig())));
            else { if (kind >= BUY && kind <= SWAP) _hotBefore(d); _go(abi.encodeCall(IVault.executeHot, (a, deadline, _sig()))); }
        }
    }
    function _refused(Action memory a) internal {
        _begin(Fn.HOT); _named(a);
        S memory s = _read();
        vm.assume(all2(_inv(s), _bounded(s)));
        bytes memory data = abi.encodeCall(IVault.executeHot, (a, uint64(svm.createUint(64, "deadline")), _sig()));
        vm.prank(caller);
        (bool ok,) = address(vault).call(data);
        assert(!ok);
    }
    function _hotBefore(bytes memory d) internal {
        uint256 w; uint256 at = kind == BUY ? 96 : kind == SELL ? 64 : 32;
        assembly { w := mload(add(d, at)) }
        tin = address(uint160(w));
        hypeIn = tin == address(0) || tin == address(whype);
        uint32 day = uint32(block.timestamp / 1 days);
        if (!hypeIn) { vm.assume(tin.code.length != 0); baseBefore = vault.hotBase(day, tin); soldBefore = vault.hotSold(day, tin); }
        heldBefore = _held();
    }
    function _held() internal view returns (uint256) {
        return hypeIn ? address(vault).balance + whype.bal() : IBal(tin).balanceOf(address(vault));
    }

    uint256 namedLive;
    function _namedLive() internal view returns (uint256 n) {
        bool x = vault.freezeState(h0) == 1; bool y = all2(vault.freezeState(h1) == 1, h1 != h0);
        assembly { n := add(x, y) }
    }

    function _go(bytes memory data) internal {
        S memory a = _read();
        vm.assume(all2(_inv(a), _bounded(a)));
        // a request's stored kind is the kind inside its hash: I1_request_as_asked proves it when the request is made, and
        // two different actions with one keccak256 hash are taken not to exist
        vm.assume(any3(a.q.readyAt == 0, a.q.hash != actionHash, a.q.kind == kind));
        bool hashes = kind == ADD_FREEZE || kind == REMOVE_FREEZE;
        if (hashes) namedLive = _namedLive();
        if (value != 0) vm.deal(caller, value);
        vm.prank(caller);
        (bool ok,) = address(vault).call{value: value}(data);
        if (cover) { assert(!ok); return; }
        if (!ok) return; // a reverted call changes nothing
        S memory b = _read();
        if (fn == Fn.HOT) heldAfter = _held();
        // liveFreezes counts the live hashes: it moves by exactly as many as the call turned on or off
        if (hashes) { unchecked { _must(b.liveFreezes + namedLive == a.liveFreezes + _namedLive(), "I3_live_count"); } }
        _after(a, b);
        assert(verdict);
    }

    // ── what must hold ───────────────────────────────────────────────────────
    // `kind` and `fn` are the call's; a is before, b is after
    function _is(uint8 k) internal view returns (bool) { return kind == k; }

    function _after(S memory a, S memory b) internal virtual {
        unchecked {
            _must(_inv(b), "INV_state");
            _policy(a, b);
            _authority(a);
            _egress(a, b);
            _requests(a, b);
            _keys(a, b);
            _freezes(a, b);
            _bounties(a, b);
            if (fn == Fn.HOT) _hotLimits(a, b);
        }
    }

    /// The policy a vault is born with never changes, and LOCKED never goes back.
    function _policy(S memory a, S memory b) internal {
        _must(all2(all4(a.committed == b.committed, a.lockOnCanary == b.lockOnCanary, a.delay == b.delay, a.owner == b.owner), a.bounty == b.bounty), "POLICY_fixed");
        _must(b.locked >= a.locked, "I2_locked_forever");
        _must(all3(b.epoch >= a.epoch, b.nextId >= a.nextId, b.nextClaim >= a.nextClaim), "COUNTERS_forward");
    }

    function _ownerFn() internal view returns (bool) {
        return fn == Fn.UNLIST || fn == Fn.CANCEL || fn == Fn.SEAL || fn == Fn.CLEAR_HOT_OWNER || fn == Fn.ACK_OWNER || fn == Fn.REQUEST || fn == Fn.EXECUTE;
    }
    function _signedFn() internal view returns (bool) { return fn == Fn.EXECUTE_PQ || fn == Fn.VETO || fn == Fn.HOT || fn == Fn.BURN; }

    /// I2: the ECDSA functions work only for the owner of a vault that isn't locked; the signed ones only with a valid
    /// signature whose leaf is spent; the swap callback never works from outside a swap.
    function _authority(S memory a) internal {
        if (_ownerFn()) _must(all3(caller == a.owner, a.locked == 0, !all2(a.lockOnCanary == 1, canaryFired)), "I2_owner_only_guarded");
        if (_signedFn()) _must(all2(sigOk, leafSpent), "I2_signature_and_leaf");
        if (fn == Fn.EXECUTE_PQ || fn == Fn.VETO) _must(leafKey == a.coldKey, "I2_cold_key_leaf");
        if (fn == Fn.HOT) _must(all2(leafKey == a.hotKey, a.hotAlg != 0), "I2_hot_key_leaf");
        if (fn == Fn.CALLBACK) _must(false, "I2_callback_from_outside");
        if (fn == Fn.EXECUTE || fn == Fn.REQUEST || fn == Fn.HOT) _must(a.frozen == 0, "I3_frozen_stops");
    }

    /// I1, I2: value leaves only through an action that waited as it had to, or as a bounty. I5: the reserve.
    function _egress(S memory a, S memory b) internal {
        unchecked {
            uint256 had = a.bal + value + paidIn;
            _must(all3(!badRecipient, !badSpender, openApproval == 0), "I2_recipient_and_approvals");
            if (fn == Fn.EXECUTE || fn == Fn.EXECUTE_QUEUED) {
                _must(all3(a.q.readyAt != 0, a.q.readyAt <= block.timestamp, block.timestamp <= a.q.readyAt + 7 days), "I1_waited");
                _must(all3(a.q.hash == actionHash, a.q.epoch == a.epoch, a.q.pq == (fn == Fn.EXECUTE_QUEUED)), "I1_same_request");
                _must(b.q.readyAt == 0, "I1_runs_once");
            } else if (fn == Fn.HOT) {
                _must(all3(a.committed == 0, kind >= BUY, kind <= SWAP), "I1_I2_hot_only_trades");
            } else if (fn == Fn.EXECUTE_PQ) {
                // the cold key may do anything at once, unless the vault is COMMITTED or the action is a rotation
                bool waits = any2(a.committed == 1, _is(ROTATE));
                _must(imp(waits, !touched), "I1_nothing_called");
                _must(imp(waits, any2(b.bal >= had, all2(_is(ACK), b.bal + a.d.amount >= had))), "I1_no_hype_out");
            } else {
                _must(!touched, "I1_nothing_called");
                if (fn == Fn.ACK_OWNER || fn == Fn.RELEASE) _must(b.bal + a.d.amount >= had, "I4_bounty_only");
                else _must(b.bal >= had, "I1_no_hype_out");
            }
            // I5: the reserve falls only by a bounty paid or by BOUNTY_WITHDRAW, by exactly that much
            uint256 ra = a.escrow + a.open; uint256 rb = b.escrow + b.open;
            bool acked = any3(fn == Fn.ACK_OWNER, fn == Fn.RELEASE, _is(ACK));
            _must(any3(rb >= ra, all3(acked, rb + a.d.amount == ra, b.d.state == 2), all2(_is(BOUNTY_WITHDRAW), rb + argAmount == ra)), "I5_reserve");
            if (fn == Fn.FUND) _must(b.escrow == a.escrow + value, "I5_funded");
        }
    }

    /// I1, I6: how requests are born, and that nothing edits them.
    function _requests(S memory a, S memory b) internal {
        unchecked {
            P memory p = a.p; P memory n = b.p;
            bool same = all2(all4(p.hash == n.hash, p.readyAt == n.readyAt, p.epoch == n.epoch, p.kind == n.kind), p.pq == n.pq);
            bool gone = all2(!same, n.readyAt == 0);
            bool born = all2(!same, n.readyAt != 0);
            _must(imp(gone, all2(fn == Fn.CANCEL || fn == Fn.EXECUTE || fn == Fn.EXECUTE_QUEUED, gp == callId)), "I1_only_named_request_removed");
            if (fn == Fn.CANCEL) _must(imp(gone, !p.pq), "I6_owner_cannot_cancel_cold");
            _must(imp(born, all2(gp == a.nextId, p.readyAt == 0)), "I1_new_id_only");
            _must(imp(born, all4(n.hash == actionHash, n.kind == kind, n.epoch == b.epoch, b.epoch == a.epoch)), "I1_request_as_asked");
            _must(imp(born, any2(all3(n.pq, fn == Fn.EXECUTE_PQ, sigOk), all2(!n.pq, fn == Fn.REQUEST))), "I1_who_asked");
            uint256 t = block.timestamp;
            _must(imp(born, any2(n.pq, n.readyAt >= t + a.delay)), "I1_owner_delay");
            _must(imp(all2(born, a.committed == 1), n.readyAt >= t + 30 days), "I1_thirty_days");
            _must(imp(all2(born, n.kind == ROTATE), all3(n.pq, n.readyAt >= t + 7 days, n.readyAt >= t + a.delay)), "I6_rotation_wait");
        }
    }

    /// I6: keys change only as the spec says.
    function _keys(S memory a, S memory b) internal {
        unchecked {
            bool rotated = any2(a.coldKey != b.coldKey, a.coldAlg != b.coldAlg);
            _must(imp(rotated, all4(fn == Fn.EXECUTE_QUEUED, _is(ROTATE), a.q.epoch == a.epoch, a.q.readyAt <= block.timestamp)), "I6_rotation_only_queued");
            _must(imp(rotated, all2(b.epoch == a.epoch + 1, rotatedKey == b.coldKey)), "I6_rotation_voids_queue");
            _must(imp(rotated, any2(b.hotAlg == 0, b.hotKey != b.coldKey)), "I6_keys_differ");
            bool hotSame = all4(a.hotKey == b.hotKey, a.hotAlg == b.hotAlg, a.dailyHype == b.dailyHype, a.sellBps == b.sellBps);
            bool cleared = all2(!hotSame, b.hotAlg == 0); bool set = all2(!hotSame, b.hotAlg != 0);
            _must(imp(cleared, any2(fn == Fn.CLEAR_HOT_OWNER, all2(fn == Fn.EXECUTE_PQ, _is(CLEAR_HOT)))), "HOT_who_clears");
            _must(imp(set, all2(all3(fn == Fn.EXECUTE_PQ, _is(SET_HOT), a.committed == 0), all2(b.sellBps <= 10_000, b.hotKey != b.coldKey))), "HOT_who_sets");
            if (fn == Fn.VETO) _must(all2(b.locked == 1, b.epoch == a.epoch + 1), "I6_veto_voids_queue");
        }
    }

    /// I3: freezing.
    function _freezes(S memory a, S memory b) internal {
        unchecked {
            _must(imp(all2(a.frozen == 0, b.frozen == 1), fn == Fn.FREEZE), "I3_who_freezes");
            _must(imp(all2(a.frozen == 1, b.frozen == 0), all2(fn == Fn.EXECUTE_PQ, _is(UNFREEZE))), "I3_who_unfreezes");
            _must(imp(a.freezeOf == 2, b.freezeOf == 2), "I3_secret_used_once");
            _must(imp(all2(a.freezeOf == 1, b.freezeOf != 1), all2(b.freezeOf == 2, any2(all2(fn == Fn.FREEZE, gh == freezeHash), _is(REMOVE_FREEZE)))), "I3_who_spends");
            _must(imp(all2(a.freezeOf == 0, b.freezeOf != 0), all4(_is(ADD_FREEZE), b.freezeOf == 1, gh != 0, any2(a.committed == 0, fn == Fn.EXECUTE_QUEUED))), "I3_who_adds");
            if (fn == Fn.FREEZE) _must(imp(gh == freezeHash, all2(a.freezeOf == 1, b.freezeOf == 2)), "I3_secret_spent");
            if (fn == Fn.FREEZE) _must(all3(b.frozen == 1, b.epoch == a.epoch + 1, b.liveFreezes + 1 == a.liveFreezes), "I3_freeze_voids_queue");
        }
    }

    /// I4: a claim's life.
    function _bounties(S memory a, S memory b) internal {
        unchecked {
            C memory c = a.c; C memory n = b.c;
            bool opened = all2(c.state == 0, n.state != 0);
            _must(imp(opened, all4(fn == Fn.FREEZE, n.state == 1, gc == a.nextClaim + 1, n.at == block.timestamp)), "I4_opened_by_freeze");
            _must(imp(opened, all2(n.amount == pick(a.bounty < a.escrow, a.bounty, a.escrow), b.open == a.open + n.amount)), "I4_opened_amount");
            _must(any2(c.state == 0, all3(n.payee == c.payee, n.amount == c.amount, n.at == c.at)), "I4_claim_fixed");
            bool settled = all2(c.state != 0, n.state != c.state);
            _must(imp(settled, all3(c.state == 1, gc == callClaim, any2(n.state == 2, n.state == 3))), "I4_settled_once");
            bool paid = all2(settled, n.state == 2); bool disputed = all2(settled, n.state == 3);
            _must(imp(paid, any3(fn == Fn.ACK_OWNER, all2(fn == Fn.EXECUTE_PQ, _is(ACK)), all2(fn == Fn.RELEASE, block.timestamp >= c.at + 14 days))), "I4_paid_when");
            _must(imp(paid, all2(b.open + c.amount == a.open, b.escrow == a.escrow)), "I4_paid_from_claims");
            _must(imp(paid, any2(c.payee == address(vault), b.bal + c.amount == a.bal + paidIn)), "I4_paid_exactly");
            _must(imp(disputed, all3(fn == Fn.EXECUTE_PQ, _is(DISPUTE), block.timestamp < c.at + 14 days)), "I4_disputed_when");
            _must(imp(disputed, all2(b.escrow == a.escrow + c.amount, b.open + c.amount == a.open)), "I4_disputed_to_escrow");
        }
    }

    /// The hot key's daily limits.
    function _hotLimits(S memory a, S memory b) internal {
        unchecked {
            uint256 day = uint32(block.timestamp / 1 days); // as the vault keeps it
            // plain branches here: the vault has taken the same ones, and masks make these sums hard for the solver
            uint256 spent = heldBefore > heldAfter ? heldBefore - heldAfter : 0;
            uint256 start = a.hotDay == day ? a.hotSpent : 0;
            _must(b.hotDay == day, "HOT_day");
            if (hypeIn) {
                // dailyHype is 128 bits, so a sum within it is the number stored: together, hotSpent == start + spent <= dailyHype
                uint256 sum = start + spent; bool tally = b.hotSpent == uint128(sum); bool within = sum <= a.dailyHype;
                if (naming) _must(all2(tally, within), "HOT_hype_limit"); else { assert(within); assert(tally); } // each on its own
            } else {
                uint256 base = baseBefore == 0 ? heldBefore : baseBefore;
                uint256 sold = vault.hotSold(uint32(day), tin);
                _must(b.hotSpent == start, "HOT_hype_tally");
                _must(sold == soldBefore + spent, "HOT_token_tally");
                bool within = (soldBefore + spent) * 10_000 <= base * a.sellBps;
                if (naming) _must(within, "HOT_token_limit"); else assert(within); // on its own: the multiplication is hard for the solver
                _must(all2(b.bal >= a.bal + paidIn, !whypeSpent), "HOT_other_trades_cost_no_hype");
            }
        }
    }
}

/// The same proofs, one property at a time. The runner uses it to name what broke after a proof fails.
contract StepsNamed is Steps { constructor() { naming = true; } }
