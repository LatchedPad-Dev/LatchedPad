"""Plants one bug at a time in a copy of the contracts and checks that the proofs catch it, by name.
   python planted.py <work dir> build [--only regex]    compile the broken copies, one at a time
   python planted.py <work dir> run [--only regex]      run the proof each one must break
Run the real proofs first (run.py): the proof contracts are taken from there."""
import os, re, shutil, subprocess, sys, time
W = os.path.abspath(sys.argv[1]).replace("\\", "/"); step = sys.argv[2]
only = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else ""
HERE = os.path.dirname(os.path.abspath(__file__)); PQ = os.path.dirname(HERE)
V, F = "contracts/v2/LatchPQVaultV2.sol", "contracts/v2/LatchPQVaultFactoryV2.sol"
# name, file, the live line, the broken line, the proof that must fail, the property it must name
BUGS = [
 ("no-wait", V, "if (block.timestamp < p.readyAt) revert NotReady();", "", "Steps.check_execute_send", "I1_waited"),
 ("committed-owner-delay", V, "committed && delay < COMMIT_DELAY ? COMMIT_DELAY : delay", "delay", "Steps.check_request", "I1_thirty_days"),
 ("committed-cold-at-once", V, "if (committed && !_safety(a.kind)) return _queue(a, COMMIT_DELAY, true);", "", "Steps.check_executePQ_send", "I1_"),
 ("runs-twice", V, "        delete pending[id];\n        _exitClose(p);\n    }", "        _exitClose(p);\n    }", "Steps.check_executeQueued_send", "I1_runs_once"),
 ("leaf-not-spent", V, "IFactoryV2(FACTORY).consumeLeaf(keyId(alg, I, root), index, child);", "child;", "Steps.check_vetoAll", "I2_signature_and_leaf"),
 ("signature-ignored", V, "if (!ok) revert BadSignature();", "", "Steps.check_vetoAll", "I2_signature_and_leaf"),
 ("message-without-kind", V, "index, deadline, kind, payloadHash));", "index, deadline, uint8(0), payloadHash));", "Signatures.check_cold_lms", ""),
 ("message-without-vault", V, "block.chainid, address(this), index", "block.chainid, address(0), index", "Signatures.check_veto", ""),
 ("canary-ignored", V, "if (locked || (lockOnCanary && ICanary(CANARY).fired())) revert IsLocked();", "if (locked) revert IsLocked();", "Steps.check_seal", "I2_owner_only_guarded"),
 ("sale-pays-the-caller", V, "sell(token, tokensIn, minOut, address(this), deadline)", "sell(token, tokensIn, minOut, msg.sender, deadline)", "Steps.check_executeHot_sell", "I2_recipient_and_approvals"),
 ("approval-left-open", V, "                IERC20(quote).forceApprove(pad, 0);\n", "", "Steps.check_executeHot_buy_with_any", "I2_recipient_and_approvals"),
 ("frozen-hot-trades", V, "        if (frozen) revert IsFrozen();\n        uint8 k = a.kind;", "        uint8 k = a.kind;", "Steps.check_executeHot_sell", "I3_frozen_stops"),
 ("freeze-keeps-queue", V, "        liveFreezes--;\n        queueEpoch++;\n        frozen = true;", "        liveFreezes--;\n        frozen = true;", "Steps.check_freeze", "I3_freeze_voids_queue"),
 ("freeze-only-once", V, "        if (freezeState[h] != 1) revert BadPreimage();", "        if (freezeState[h] != 1 || frozen) revert BadPreimage();", "Freeze.check_freeze_always_works", ""),
 ("secret-reused", V, "        freezeState[h] = 2;\n        liveFreezes--;", "        liveFreezes--;", "Steps.check_freeze", "I3_secret_spent"),
 ("bounty-paid-twice", V, "        claims[claim].state = 2;\n", "", "Steps.check_releaseBounty", ""),
 ("bounty-without-14-days", V, "if (c.state != 1 || block.timestamp < c.at + T_ACK) revert BadClaim();", "if (c.state != 1) revert BadClaim();", "Steps.check_releaseBounty", "I4_paid_when"),
 ("reserve-can-be-spent", V, "        if (address(this).balance < uint256(escrow) + claimsOpen) revert Reserved();\n", "", "Steps.check_executePQ_send", "INV_state"),
 ("rotation-keeps-queue", V, "            queueEpoch++; // every request queued under the old key is void\n", "", "Steps.check_executeQueued_keys", "I6_rotation_voids_queue"),
 ("rotation-in-a-day", V, "uint32 public constant ROTATE_MIN = 7 days;", "uint32 public constant ROTATE_MIN = 1 days;", "Steps.check_executePQ_keys", "I6_rotation_wait"),
 ("owner-cancels-cold", V, "if (p.readyAt == 0 || p.pq) revert NotPending();", "if (p.readyAt == 0) revert NotPending();", "Steps.check_cancel", "I6_owner_cannot_cancel_cold"),
 ("hot-limit-per-trade", V, "uint256 s = hotSpent + spent;", "uint256 s = spent;", "Steps.check_executeHot_buy_with_hype", "HOT_hype_limit"),
 ("review-23-M1", V, "(k == ADD_FREEZE && !committed)", "k == ADD_FREEZE", "Steps.check_executePQ_freezes", "I3_who_adds"),
 ("review-23-M2", V, "            if (committed) revert IsLocked(); // a COMMITTED vault has no hot key (audits/23 M-2)\n", "", "Steps.check_executeQueued_keys", "INV_state"),
 ("anyone-calls-back", V, "if (pool == address(0) || msg.sender != pool) revert NotPool();", "if (pool == address(0)) revert NotPool();", "Birth.check_callback_only_from_the_pool", ""),
 ("swap-pays-the-caller", V, "IV3PoolSwap(pool).swap(address(this), zeroForOne", "IV3PoolSwap(pool).swap(msg.sender, zeroForOne", "Steps.check_executeHot_swap_from_any", "I2_recipient_and_approvals"),
 ("exit-count-drifts", V, "        if (p.kind != ROTATE && p.epoch == _exitEpoch && _exitCount > 0) _exitCount--;", "", "Count.check_cancel", ""),
 ("leaf-reused", F, "nextLeaf[key] = index + 1;", "nextLeaf[key] = index;", "Leaf.check_consumeLeaf", ""),
 ("two-children", F, "else if (c != child) revert ChildMismatch();", "", "Leaf.check_consumeLeaf", ""),
 ("counter-goes-back", F, "if (index < nextLeaf[key]) revert LeafSpent();", "", "Leaf.check_consumeLeaf", ""),
]
bad = 0
for name, file, live, broken, proof, prop in BUGS:
    if not re.search(only, name): continue
    d = f"{W}/planted/{name}"; t0 = time.time()
    if step == "build":
        shutil.rmtree(d, ignore_errors=True); shutil.copytree(f"{PQ}/contracts", f"{d}/pq/contracts")
        p = f"{d}/pq/{file}"; s = open(p, encoding="utf-8", newline="").read().replace("\r\n", "\n")
        assert s.count(live) == 1, f"{name}: the live line appears {s.count(live)} times"
        open(p, "w", encoding="utf-8", newline="\n").write(s.replace(live, broken))
        r = subprocess.run(["node", f"{HERE}/build.mjs", "vault", f"{W}/node_modules", d], capture_output=True, text=True, env=dict(os.environ, PQ_DIR=f"{d}/pq", ONLY=file))
        ok = r.returncode == 0; print(f"{'ok ' if ok else 'BAD'} built {name} {time.time() - t0:.0f} s {'' if ok else r.stderr[-400:]}", flush=True); bad += not ok
    else:
        for f in ("Steps", "Birth", "Signatures", "Leaf", "Freeze", "Count", "World", "Base"):
            shutil.copytree(f"{W}/out/{f}.sol", f"{d}/out/{f}.sol", dirs_exist_ok=True)
        r = subprocess.run([sys.executable, f"{HERE}/run.py", d, "--only", "^" + re.escape(proof) + r"\(", "--jobs", "1", "--timeout", "1500"], capture_output=True, text=True, encoding="utf-8", env=dict(os.environ, HALMOS_VENV=f"{W}/venv"))
        line = next((l for l in r.stdout.splitlines() if l.startswith(("ok ", "BAD"))), "no result " + r.stderr[-300:])
        caught = " FAIL " in line and (prop in line); bad += not caught
        print(f"{'caught' if caught else 'MISSED'} {name:26} by {proof} {time.time() - t0:.0f} s  {line[60:].strip() if ' FAIL ' in line else line}", flush=True)
sys.exit(1 if bad else 0)
