// Port check (plan INV-10): lists every call in the given contracts that can move value or change another contract,
// and fails on any that moves value outside an egress port (_egressNative, _egressToken, _egressNFT). It reads the
// compiler's AST, so a call split over several lines is still found. What it walks: the files given, every contract
// they inherit (OpenZeppelin's included) and every library in a local file they import. Calls into OpenZeppelin's
// libraries are judged by name at the call site (below). Other contracts are separate deployments and are not checked
// here: the Zap, BuybackV2, LendV2 and the drop need their own review.
//
// The default is to fail. A site FAILS outside a port when it is:
//   - a call with {value: …}, a low-level .call(…) or .delegatecall(…);
//   - an inline-assembly call or callcode (whatever its value: calldata alone can move tokens), a create or create2
//     with value, any delegatecall, or a selfdestruct (Solidity or assembly);
//   - a call named transfer, transferFrom, safeTransfer, safeTransferFrom, safeBatchTransferFrom, send, sendValue,
//     functionCall, functionCallWithValue, functionDelegateCall, transferAndCall(Relaxed), transferFromAndCall(Relaxed),
//     take, collect or withdrawTo, unless it pays this contract (an inflow, below);
//   - a call through an external function pointer (it can name any of the above);
//   - any other external call that can change state (not view or pure, not to this contract itself) whose function
//     name is not on the --allow=<name,…> list, or that names who it pays (a parameter or struct field called to,
//     recipient, receiver or beneficiary) with anything but this contract: each allowed one is listed as "call".
//     --not-payee=<name,…> names allowed calls whose `to` is a party they judge, not someone they pay (a rule's
//     check(from, to, …)): reviewed by hand, and listed as "call" like the rest. --exit=<Interface.name,…> names
//     allowed calls that do pay a chosen address (an indirect exit such as ILocks.withdraw(id, to)): listed as "exit";
//   - in a local file, a token ledger move (_transfer, _update, _mint or _burn, also through super) outside the
//     functions named with --ledger=<file>:<function>.
// Ports themselves must be internal or private, defined once, and only in the file named by --ports=<file>.
// --delegate=<file>:<function> allows a delegatecall in that one function, listed as "delegate": use it only when the
// code it runs is among the files checked (LatchPadV5's fallback runs LatchPadV5Ext, which this check walks too).
// Inflows, allowed anywhere: transferFrom(x, address(this), …), take(c, address(this), …), and collect paying
// address(this) (a pool's collect(address(this), …) or a position manager's CollectParams with recipient address(this)).
// Approvals (approve, forceApprove, safeIncreaseAllowance, increaseAllowance, permit, setApprovalForAll,
// approveAndCall(Relaxed)) let another contract pull value out; they are listed as "approval" and do not fail.
//   node scripts/check-ports.mjs --ports=contracts/LatchPadV5Base.sol --allow=mint,… contracts/LatchPadV5Base.sol …
//   (exit 1 on a failure)
import fs from "node:fs";
import path from "node:path";
import solc from "solc";

const PORTS = new Set(["_egressNative", "_egressToken", "_egressNFT"]);
const MOVERS = new Set(["transfer", "transferFrom", "safeTransfer", "safeTransferFrom", "safeBatchTransferFrom", "send", "sendValue",
  "functionCall", "functionCallWithValue", "functionDelegateCall", "transferAndCall", "transferAndCallRelaxed", "transferFromAndCall",
  "transferFromAndCallRelaxed", "take", "collect", "withdrawTo"]);
const APPROVALS = new Set(["approve", "forceApprove", "safeIncreaseAllowance", "increaseAllowance", "permit", "setApprovalForAll", "approveAndCall", "approveAndCallRelaxed"]);
const LEDGER = new Set(["_transfer", "_update", "_mint", "_burn"]);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const nm = process.env.NODE_MODULES || path.join(root, "node_modules");
const rel = (f) => path.relative(root, path.resolve(f)).split(path.sep).join("/");
const args = process.argv.slice(2);
const opt = (k) => args.filter((a) => a.startsWith(`--${k}=`)).map((a) => a.slice(k.length + 3));
const home = opt("ports")[0];
const portHome = home ? rel(home) : null;
const fnSet = (k) => new Set(opt(k).map((a) => { const [f, fn] = a.split(":"); return `${rel(f)}:${fn}`; }));
const delegates = fnSet("delegate"), ledgerOk = fnSet("ledger");
const list = (k) => new Set(opt(k).flatMap((a) => a.split(",")).filter(Boolean));
const allowed = list("allow"), notPayee = list("not-payee"), exits = list("exit");
const targets = args.filter((a) => !a.startsWith("--")).map(rel);
if (!targets.length) { console.error("give the contract files to check"); process.exit(2); }
const sources = {};
const fileOf = (p) => (p.startsWith("@") ? path.join(nm, p) : path.join(root, p));
const findImports = (p) => (fs.existsSync(fileOf(p)) ? { contents: fs.readFileSync(fileOf(p), "utf8") } : { error: `not found: ${p}` });
for (const t of targets) sources[t] = { content: fs.readFileSync(path.join(root, t), "utf8") };
const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources, settings: { outputSelection: { "*": { "": ["ast"] } } } }), { import: findImports }));
const errs = (out.errors || []).filter((e) => e.severity === "error");
if (errs.length) { for (const e of errs) console.error(e.formattedMessage); process.exit(2); }

// every node by id (to resolve what a call refers to), and which contracts to walk
const byId = new Map();
const index = (n) => { if (!n || typeof n !== "object") return; if (typeof n.id === "number" && n.nodeType) byId.set(n.id, n); for (const k of Object.keys(n)) { const c = n[k]; if (Array.isArray(c)) c.forEach(index); else if (c && typeof c === "object") index(c); } };
for (const s of Object.values(out.sources)) index(s.ast);
const contractsOf = (s) => out.sources[s].ast.nodes.filter((n) => n.nodeType === "ContractDefinition");
const walkIds = new Set();
for (const s of Object.keys(out.sources)) for (const c of contractsOf(s)) {
  if (c.contractKind === "interface") continue;
  if (targets.includes(s)) for (const b of c.linearizedBaseContracts || [c.id]) walkIds.add(b); // inherited code, wherever it lives
  if (c.contractKind === "library" && !s.startsWith("@")) walkIds.add(c.id);
}
for (const id of [...walkIds]) { const c = byId.get(id); if (!c || c.contractKind === "interface") walkIds.delete(id); }
const walked = Object.keys(out.sources).filter((s) => contractsOf(s).some((c) => walkIds.has(c.id)));

const rows = [];
const portDefs = new Map();
let bad = 0;
for (const s of walked) {
  const text = Buffer.from(fs.existsSync(fileOf(s)) ? fs.readFileSync(fileOf(s)) : "");
  const lineOf = (src) => text.subarray(0, Number(src.split(":")[0])).toString("utf8").split("\n").length; // the compiler counts bytes
  const add = (fn, src, what, kind = "site") => {
    const ok = kind !== "site" || PORTS.has(fn);
    if (!ok) bad++;
    rows.push(`${ok ? (kind === "site" ? "port    " : kind.padEnd(8)) : "FAIL    "}  ${s}:${lineOf(src)}  ${fn}  ${what}`);
  };
  const fail = (fn, src, what) => { bad++; rows.push(`FAIL      ${s}:${lineOf(src)}  ${fn}  ${what}`); };
  // `this`, address(this), or this contract cast to an interface (IPad(address(this)))
  const isThis = (n) => (n?.nodeType === "Identifier" && n.name === "this") || (n?.nodeType === "FunctionCall" && n.kind === "typeConversion" && isThis(n.arguments?.[0]));
  const PAYEE = /^(to|recipient|receiver|beneficiary)$/;
  // an allowed call that names who it pays (a parameter, or a struct field, called to / recipient / receiver /
  // beneficiary) must name this contract; returns what it pays otherwise
  const paysOther = (m, a = []) => {
    const params = byId.get(m.referencedDeclaration)?.parameters?.parameters || [];
    for (let i = 0; i < params.length; i++) {
      const p = params[i], ts = p.typeDescriptions?.typeString || "";
      if (PAYEE.test(p.name) && /^address( payable)?$/.test(ts) && !isThis(a[i])) return p.name;
      const def = ts.startsWith("struct ") ? byId.get(p.typeName?.referencedDeclaration ?? p.typeName?.pathNode?.referencedDeclaration) : null;
      const f = (def?.members || []).findIndex((x) => PAYEE.test(x.name) && /^address/.test(x.typeDescriptions?.typeString || ""));
      if (f < 0) continue;
      const arg = a[i];
      if (arg?.nodeType !== "FunctionCall" || arg.kind !== "structConstructorCall") return `${p.name} (a struct it can't see into)`;
      const j = arg.names?.length ? arg.names.indexOf(def.members[f].name) : f;
      if (!isThis(arg.arguments?.[j])) return `${p.name}.${def.members[f].name}`;
    }
    return null;
  };
  const lit0 = (v) => v?.nodeType === "YulLiteral" && String(v.value) === "0";
  // does this mover pay this contract? transferFrom(_, this, _), take(_, this, _), collect(this, …) or collect(Params{recipient: this})
  const paysThis = (name, a = []) => {
    if (name === "transferFrom" || name === "take") return isThis(a[1]);
    if (name !== "collect") return false;
    if (isThis(a[0])) return true;
    const p = a[0];
    if (p?.nodeType !== "FunctionCall" || p.kind !== "structConstructorCall") return false;
    const def = byId.get(p.expression?.referencedDeclaration);
    const i = p.names?.length ? p.names.indexOf("recipient") : (def?.members || []).findIndex((m) => m.name === "recipient");
    return i >= 0 && isThis(p.arguments?.[i]);
  };
  const yul = (n, fn, src) => {
    if (!n || typeof n !== "object") return;
    if (n.nodeType === "YulFunctionCall") {
      const f = n.functionName?.name, a = n.arguments || [];
      if (f === "call" || f === "callcode") add(fn, n.src || src, lit0(a[2]) ? `assembly ${f}` : `assembly ${f} with value`);
      if ((f === "create" || f === "create2") && !lit0(a[0])) add(fn, n.src || src, `assembly ${f} with value`);
      if (f === "delegatecall") add(fn, n.src || src, "assembly delegatecall", delegates.has(`${s}:${fn}`) ? "delegate" : "site");
      if (f === "selfdestruct") add(fn, n.src || src, "assembly selfdestruct");
    }
    for (const k of Object.keys(n)) { const c = n[k]; if (Array.isArray(c)) c.forEach((x) => yul(x, fn, src)); else if (c && typeof c === "object") yul(c, fn, src); }
  };
  const walk = (n, fn) => {
    if (!n || typeof n !== "object") return;
    if (n.nodeType === "ContractDefinition" && !walkIds.has(n.id)) return;
    if (n.nodeType === "FunctionDefinition" || n.nodeType === "ModifierDefinition") {
      fn = n.name || n.kind;
      if (n.nodeType === "FunctionDefinition" && PORTS.has(n.name)) {
        portDefs.set(n.name, (portDefs.get(n.name) || 0) + 1);
        if (!portHome) fail(fn, n.src, "port defined, but no --ports=<file> names where ports may live");
        else if (s !== portHome) fail(fn, n.src, `port defined outside ${portHome}`);
        if (n.visibility === "public" || n.visibility === "external") fail(fn, n.src, `port is ${n.visibility}`);
        if (portDefs.get(n.name) > 1) fail(fn, n.src, "port defined more than once");
      }
    }
    if (n.nodeType === "InlineAssembly") { yul(n.AST, fn, n.src); return; }
    if (n.nodeType === "FunctionCall" && n.kind === "functionCall") {
      const e = n.expression;
      const withValue = e?.nodeType === "FunctionCallOptions" && (e.names || []).includes("value");
      if (withValue) add(fn, n.src, "call with {value}");
      const m = e?.nodeType === "FunctionCallOptions" ? e.expression : e;
      const name = m?.nodeType === "MemberAccess" ? m.memberName : m?.nodeType === "Identifier" ? m.name : null;
      const t = m?.typeDescriptions?.typeIdentifier || "";
      if (name === "selfdestruct" || name === "suicide") add(fn, n.src, "selfdestruct");
      const ledger = LEDGER.has(name) && !s.startsWith("@") && (m.nodeType === "Identifier" || (m.expression?.nodeType === "Identifier" && m.expression.name === "super"));
      if (ledger) add(fn, n.src, `token ledger move ${name}`, ledgerOk.has(`${s}:${fn}`) ? "ledger" : "site");
      else if (m?.nodeType === "MemberAccess") {
        if (name === "call" && !withValue) add(fn, n.src, "low-level call");
        else if (name === "delegatecall") add(fn, n.src, "delegatecall", delegates.has(`${s}:${fn}`) ? "delegate" : "site");
        else if (MOVERS.has(name)) add(fn, n.src, `.${name}`, paysThis(name, n.arguments) ? "inflow" : name === "functionDelegateCall" && delegates.has(`${s}:${fn}`) ? "delegate" : "site");
        else if (APPROVALS.has(name)) add(fn, n.src, `.${name}`, "approval");
        else if (t.startsWith("t_function_external") && !/^t_function_external_(view|pure)/.test(t) && !isThis(m.expression) && !withValue) {
          const decl = byId.get(m.referencedDeclaration), owner = byId.get(decl?.scope)?.name;
          const other = notPayee.has(name) ? null : paysOther(m, n.arguments);
          if (!allowed.has(name)) fail(fn, n.src, `external call .${name} is not on the --allow list`);
          else if (other && exits.has(`${owner}.${name}`)) add(fn, n.src, `${owner}.${name} pays ${other}`, "exit");
          else if (other) fail(fn, n.src, `.${name} pays ${other}, not this contract`);
          else add(fn, n.src, `.${name}`, "call");
        }
      }
      // a call through a variable of external function type can name any function of any contract
      if (t.startsWith("t_function_external")) {
        const ref = m.nodeType === "Identifier" || m.nodeType === "MemberAccess" ? byId.get(m.referencedDeclaration) : null;
        if (!ref || (ref.nodeType === "VariableDeclaration" && ref.typeName?.nodeType === "FunctionTypeName")) add(fn, n.src, "call through an external function pointer");
      }
    }
    for (const k of Object.keys(n)) { const c = n[k]; if (Array.isArray(c)) c.forEach((x) => walk(x, fn)); else if (c && typeof c === "object" && k !== "AST") walk(c, fn); }
  };
  walk(out.sources[s].ast, null);
}
for (const r of rows) console.log(r);
const count = (k) => rows.filter((r) => r.startsWith(k)).length;
console.log(bad ? `FAIL: ${bad} problem(s) above.` : `OK: ${rows.length} site(s): every value-moving call is in a port or pays this contract; ${count("approval")} approval(s), ${count("exit")} exit(s), ${count("call")} allowed call(s) and ${count("ledger")} ledger move(s) listed for review.`);
process.exit(bad ? 1 : 0);
