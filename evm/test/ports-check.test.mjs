// The port checker (scripts/check-ports.mjs) against reviews 18 and 19's evasions (L-3): each way of moving value out
// that an earlier version missed must now be flagged, and approvals must be listed. Run: node --test test/ports-check.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const run = (...a) => spawnSync("node", ["scripts/check-ports.mjs", ...a], { cwd, encoding: "utf8" });

test("every evasion in the review's proof of concept is flagged", () => {
  const r = run("--ports=contracts/LatchPadV5Base.sol", "test/ports/PortEvasion.sol");
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const fails = r.stdout.split("\n").filter((l) => l.startsWith("FAIL "));
  const has = (fn, what) => assert.ok(fails.some((l) => l.includes(` ${fn} `) && l.includes(what)), `${fn}: ${what}\n${r.stdout}`);
  has("a_sendValue", ".sendValue");
  has("b_callWithValue", ".functionCallWithValue");
  has("c_pointer", "external function pointer");
  has("pay", "call with {value}"); // inside PayLib.sol, which was not given
  assert.ok(fails.some((l) => l.includes("test/ports/PayLib.sol")));
  has("e_callcode", "assembly callcode with value");
  has("f_create", "assembly create with value");
  has("g_delegate", "delegatecall");
  has("h_selfdestruct", "selfdestruct");
  has("j_1155", ".safeBatchTransferFrom");
  has("_egressToken", "port defined outside contracts/LatchPadV5Base.sol");
  has("_egressNative", "port is public");
  assert.ok(r.stdout.split("\n").some((l) => l.startsWith("approval") && l.includes(" i_approve ") && l.includes(".approve")), "approvals are listed");
});

test("without --ports, any function named like a port fails", () => {
  const r = run("test/ports/PortEvasion.sol");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /_egressToken {2}port defined, but no --ports/);
});

test("the v5 pad and token pass, with their approvals listed", () => {
  const r = spawnSync("npm", ["run", "--silent", "ports"], { cwd, encoding: "utf8", shell: true });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^OK: /m);
  assert.match(r.stdout, /^approval .*_addLiquidity/m);
  assert.match(r.stdout, /^delegate .*LatchPadV5\.sol:\d+ {2}fallback/m);
  assert.match(r.stdout, /^inflow .*LatchPadV5Ext\.sol:\d+ {2}unlockCallback {2}\.take/m); // review 19: take and collect are listed
  assert.match(r.stdout, /^inflow .*LatchPadV5Ext\.sol:\d+ {2}_addLiquidity {2}\.collect/m);
  assert.match(r.stdout, /^ledger .*LatchTokenV5\.sol:\d+ {2}padPull {2}token ledger move _transfer/m);
});

test("a delegatecall is allowed only in the one function named with --delegate", () => {
  const r = run("--ports=contracts/LatchPadV5Base.sol", "--delegate=test/ports/PortEvasion.sol:fallback", "test/ports/PortEvasion.sol");
  assert.match(r.stdout, /^FAIL .* g_delegate {2}delegatecall/m);
});

test("review 19: every evasion in its proof of concept is flagged, inherited OpenZeppelin code included", () => {
  const r = run("--ports=contracts/LatchPadV5Base.sol", "test/ports/PortEvasion2.sol");
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const fails = r.stdout.split("\n").filter((l) => l.startsWith("FAIL "));
  const has = (fn, what) => assert.ok(fails.some((l) => l.includes(` ${fn} `) && l.includes(what)), `${fn}: ${what}\n${r.stdout}`);
  has("a_asmZeroValue", "assembly call");
  has("b_functionCall", ".functionCall");
  has("c_functionDelegateCall", ".functionDelegateCall");
  has("d_transferAndCall", ".transferAndCallRelaxed");
  has("e_take", ".take");
  has("f_collect", ".collect");
  has("g_poolCollectAndWithdrawTo", ".collect");
  has("g_poolCollectAndWithdrawTo", ".withdrawTo");
  has("release", ".sendValue"); // VestingWallet's, inherited from an @openzeppelin file
  has("release", ".safeTransfer");
  assert.ok(fails.some((l) => l.includes("@openzeppelin/contracts/finance/VestingWallet.sol")));
  has("k_take", "token ledger move _transfer");
});

test("an outside call that can change state fails unless allowed, and an allowed one must pay only this contract", () => {
  let r = run("test/ports/PayeeCheck.sol");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAIL .* m_mintToSelf {2}external call \.mint is not on the --allow list/m);
  r = run("--allow=mint,swap", "test/ports/PayeeCheck.sol");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAIL .* m_mintToOther {2}\.mint pays p\.recipient, not this contract/m);
  assert.match(r.stdout, /^FAIL .* s_swapToOther {2}\.swap pays recipient, not this contract/m);
  assert.match(r.stdout, /^call .* m_mintToSelf {2}\.mint/m);
  assert.match(r.stdout, /^call .* s_swapToSelf {2}\.swap/m);
  r = run("--allow=mint,swap", "--exit=IPoolP.swap", "test/ports/PayeeCheck.sol");
  assert.match(r.stdout, /^exit .* s_swapToOther {2}IPoolP\.swap pays recipient/m);
});
