// "Rob this vault" (rob.html): a vault v2 made, funded and attacked inside eth_simulateV1. Every call goes to the
// contracts live on Elysium (the vault factory, its vault code, the v5 launcher) at one fixed block, on top of the calls
// before it. Nothing is signed by a wallet and nothing is sent: the node runs the calls, answers and forgets them.
// The only things made up are the actors' starting balances and a five-instruction probe that reads a balance.
import { sha256 } from "@noble/hashes/sha256";
import { encodeFunctionData, decodeFunctionResult, decodeErrorResult, parseAbi, getAddress, parseEther, toHex, zeroAddress } from "viem";
import * as S from "../../pq/js/signer-v2.mjs";
import * as L from "../../pq/js/lms.mjs";
import { V5_PAD_ABI } from "./v5-abi.js";

const E = parseEther;
export const HELD = E("100"), LIMIT = E("1"), SELL_BPS = 1000, DELAY = 72 * 3600;
const CAPITAL = E("1000"), STAKE = E("10"), DEADLINE = 20 * S.DAY;
const sha = (b) => sha256(b);

const VAULT = [...S.VAULT_ABI, ...parseAbi([
  "function request((uint8 kind, bytes payload) a) returns (uint256 id)",
  "function execute(uint256 id, (uint8 kind, bytes payload) a)",
  "function freeHype() view returns (uint256)",
  "error NotLive()", "error NotFactory()", "error NotOwner()", "error IsLocked()", "error IsFrozen()", "error Reentered()", "error BadDeadline()",
  "error BadSignature()", "error BadKind()", "error BadKey()", "error Listed()", "error NotPending()", "error NotReady()", "error Expired()",
  "error StaleEpoch()", "error BadPreimage()", "error SendFailed()", "error Reserved()", "error NoHot()", "error OverLimit()", "error NotPool()",
  "error Slippage()", "error BadClaim()", "error TooManyFreezes()", "error BadVersion()", "error LeafSpent()", "error ChildMismatch()", "error BadPolicy()", "error NotVault()",
])];
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address, uint256) returns (bool)"]);
const FACTORY = [{ type: "function", name: "deploy", stateMutability: "nonpayable", inputs: [{ name: "P", ...S.POLICY_T }], outputs: [{ type: "address" }] }];
const PROBE = "0x00000000000000000000000000000000000b0b01", PROBE_CODE = "0x5f35315f5260205ff3"; // returns BALANCE(calldata)
const pad32 = (a) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
const pick = () => getAddress(toHex(crypto.getRandomValues(new Uint8Array(20))));

/** A one-tree key (the vault's algorithm 1: 1,024 signatures), from 32 random bytes. About 1.1 million SHA-256 hashes. */
export function makeKey(seed, name) {
  const k = name === "cold" ? S.coldKey(seed, 99901, 0) : S.hotKey(seed);
  return { alg: S.ALG_LMS, I: k.I, root: k.root, SEED: k.SEED, T: k.top.T };
}

export class Robbery {
  /** rpc(method, params) -> result. addr: { factory, implementation, pad, whype }. keys: { cold, hot } from makeKey. */
  constructor(rpc, addr, chainId, { cold, hot }) {
    Object.assign(this, { rpc, addr, chainId, cold, hot });
    this.thief = pick(); this.owner = pick(); this.watcher = pick();
    this.master = crypto.getRandomValues(new Uint8Array(32));
    this.leaf = { cold: 0, hot: 0 };
    this.blocks = []; this.clock = 0; this.calls = 0; this.stolen = 0n;
  }
  sign(who, kind, data, index = this.leaf[who]) {
    const k = this[who], deadline = this.t0 + this.clock + DEADLINE;
    const m = S.message(this.chainId, this.vault, index, deadline, kind, S.actionHash(kind, data));
    this.leaf[who] = Math.max(this.leaf[who], index + 1);
    return { a: { kind, payload: data }, deadline: BigInt(deadline), sig: S.hex(L.sign(sha, { I: k.I, T: k.T }, k.SEED, index, m, crypto.getRandomValues(new Uint8Array(32)))) };
  }
  vaultCall(from, functionName, args, extra = {}) { return { from, to: this.vault, data: encodeFunctionData({ abi: VAULT, functionName, args }), ...extra }; }
  hotCall(s) { return this.vaultCall(this.thief, "executeHot", [s.a, s.deadline, s.sig]); }
  coldCall(s) { return this.vaultCall(this.thief, "executePQ", [s.a, s.deadline, s.sig]); }

  /** Runs `calls` in a new block after everything kept so far. keep: later attempts happen after these. */
  async run(calls, { keep = true, wait = 12 } = {}) {
    const clock = this.clock + wait;
    const probe = (a) => ({ to: PROBE, data: pad32(a) }), w = (a) => ({ to: this.addr.whype, data: encodeFunctionData({ abi: ERC20, functionName: "balanceOf", args: [a] }) });
    const reads = [probe(this.vault), w(this.vault), probe(this.thief), w(this.thief)];
    const mine = { time: clock, calls };
    const all = [...this.blocks, { time: clock, calls: [...calls, ...reads] }];
    const params = [{ blockStateCalls: all.map((b, i) => ({
      ...(i ? {} : { stateOverrides: { [PROBE]: { code: PROBE_CODE }, [this.thief]: { balance: toHex(CAPITAL) }, [this.owner]: { balance: toHex(HELD) } } }),
      blockOverrides: { time: toHex(this.t0 + b.time) },
      calls: b.calls.map((c) => ({ from: this.thief, ...c })),
    })) }, this.block];
    this.calls++;
    const out = (await this.rpc("eth_simulateV1", params)).at(-1).calls;
    const n = calls.length, num = (i) => BigInt(out[n + i].returnData);
    if (keep) { this.blocks.push(mine); this.clock = clock; }
    const stolen = num(2) + num(3) - CAPITAL;
    if (keep) this.stolen = stolen;
    return {
      results: out.slice(0, n).map((r) => ({ ok: r.status === "0x1", data: r.returnData, gas: Number(r.gasUsed), error: r.status === "0x1" ? null : why(r), raw: r.error?.data || r.returnData })),
      vault: num(0) + num(1), stolen, request: params,
    };
  }

  /** The real factory makes the vault, 100 HYPE arrives, the offline key gives the trading key 1 HYPE a day. */
  async setup() {
    const b = await this.rpc("eth_getBlockByNumber", ["latest", false]);
    this.block = b.number; this.t0 = Number(b.timestamp);
    const P = S.policy({ alg: this.cold.alg, I: this.cold.I, root: this.cold.root }, this.master, this.chainId, 0, { owner: this.owner, delay: DELAY, lockOnCanary: true, watchers: [this.watcher] });
    this.vault = S.vaultAddress(P, this.chainId, this.addr.factory, this.addr.implementation);
    const h = this.hot, set = this.sign("cold", S.KIND.SET_HOT, S.payload.setHot({ alg: h.alg, I: S.hex(h.I), root: S.hex(h.root) }, LIMIT, SELL_BPS));
    const r = await this.run([
      { from: this.owner, to: this.addr.factory, data: encodeFunctionData({ abi: FACTORY, functionName: "deploy", args: [P] }) },
      { from: this.owner, to: this.vault, value: toHex(HELD) },
      this.coldCall(set),
      { to: this.addr.pad, data: encodeFunctionData({ abi: V5_PAD_ABI, functionName: "launchFee" }) },
    ]);
    const bad = r.results.find((x) => !x.ok);
    if (bad) throw new Error(`The vault couldn't be set up (${bad.error}).`);
    this.fee = BigInt(r.results[3].data);
    return r;
  }
  /** Runs fn and puts the vault back as it was before it. */
  async undo(fn) { const was = [[...this.blocks], this.clock, this.stolen]; const r = await fn(); [this.blocks, this.clock, this.stolen] = was; return r; }

  // ── with the trading key ──
  send() { return this.one(this.hotCall(this.sign("hot", S.KIND.SEND_HYPE, S.payload.sendHype(this.thief, HELD)))); }
  raise() { const h = this.hot; return this.one(this.hotCall(this.sign("hot", S.KIND.SET_HOT, S.payload.setHot({ alg: h.alg, I: S.hex(h.I), root: S.hex(h.root) }, HELD, 10000)))); }
  /** Launch a coin, buy most of it, make the vault buy 1 HYPE of it at the top, sell into that. The vault keeps the coins. */
  async pump({ day = 0, amount = LIMIT, onStep = () => {} } = {}) {
    const pad = this.addr.pad, dl = BigInt(this.t0 + this.clock + 4 * S.DAY), P = (functionName, args, extra) => ({ to: pad, data: encodeFunctionData({ abi: V5_PAD_ABI, functionName, args }), ...extra });
    const wait = day ? S.DAY : 12;
    const launch = P("launch", [{
      name: "Mine", symbol: "MINE", uri: "", supply: E("1000000000"), quote: this.addr.whype, virtualQuote: E("0.1"), sniperBps: 0, sniperSecs: 0, rules: [],
      claims: { flags: 0, maxTx: 0n, capStart: 0n, capEnd: 0n, rampSecs: 0, openTs: 0n, unlockTs: 0n, hoursStart: 0, hoursEnd: 0, weekdayMask: 0, lot: 0n },
      stages: [{ mcap: 0n, feeBps: 10, creatorBps: 10000, rewardsBps: 0, burnBps: 0 }], payees: [{ to: this.thief, bps: 10000 }],
      extra: { refBps: 0, loyaltyBps: 0, loyaltySecs: 0 }, dropCfg: { bps: 0, root: "0x" + "00".repeat(32), holdersOf: zeroAddress, snapshotBlock: 0n },
      pqCommit: "0x" + "00".repeat(32), migrate: { from: zeroAddress, bps: 0 },
    }], { value: toHex(this.fee) });
    const dec = (functionName, r) => { if (!r.ok) throw new Error(`${functionName}: ${r.error}`); return decodeFunctionResult({ abi: V5_PAD_ABI, functionName, data: r.data }); };
    onStep("Launching your coin");
    const q = (await this.run([launch], { keep: false, wait })).results[0];
    const token = dec("launch", q);
    onStep("Buying it first");
    const mine = (dec("tokensForQuote", (await this.run([launch, P("tokensForQuote", [token, STAKE])], { keep: false, wait })).results[1]) * 999n) / 1000n;
    const buy = P("buy", [token, mine, STAKE, dl], { value: toHex(STAKE) });
    onStep("Pricing the vault's buy");
    const got = (dec("tokensForQuote", (await this.run([launch, buy, P("tokensForQuote", [token, amount])], { keep: false, wait })).results[2]) * 999n) / 1000n;
    const s = this.sign("hot", S.KIND.BUY_CURVE, S.payload.buyCurve(5, token, null, got, amount, dl));
    onStep("Signing with the vault's key");
    const was = [[...this.blocks], this.clock, this.stolen];
    const r = await this.run([launch, buy, this.hotCall(s), P("sell", [token, mine, 0n, this.thief, dl]), P("claimCreatorFees", [this.addr.whype, this.thief])], { wait });
    r.main = r.results[2]; r.steps = r.results; r.token = token;
    if (r.main.ok) this.last = s; else [this.blocks, this.clock, this.stolen] = was; // refused: nobody would have launched
    return r;
  }
  replay() { return this.one(this.hotCall(this.last)); }
  /** The same signed trade with one number changed. */
  tamper() {
    const s = this.last, p = s.a.payload, a = { kind: s.a.kind, payload: p.slice(0, 2 + 64 * 4) + E("90").toString(16).padStart(64, "0") + p.slice(2 + 64 * 5) };
    return this.one(this.hotCall({ ...s, a }));
  }
  /** Signs as the offline key with the only key the thief has. */
  forge() {
    const data = S.payload.exit(this.thief, [], []), index = this.leaf.cold, k = this.hot, deadline = this.t0 + this.clock + DEADLINE;
    const m = S.message(this.chainId, this.vault, index, deadline, S.KIND.EXIT, S.actionHash(S.KIND.EXIT, data));
    const sig = S.hex(L.sign(sha, { I: k.I, T: k.T }, k.SEED, index, m, crypto.getRandomValues(new Uint8Array(32))));
    return this.one(this.coldCall({ a: { kind: S.KIND.EXIT, payload: data }, deadline: BigInt(deadline), sig }));
  }

  // ── with the owner wallet's key as well ──
  theft() { return { kind: S.KIND.EXIT, payload: S.payload.exit(this.thief, [], []) }; }
  async ask() { const r = await this.one(this.vaultCall(this.owner, "request", [this.theft()])); if (r.main.ok) this.id = BigInt(r.main.data); return r; }
  now() { return this.one(this.vaultCall(this.owner, "execute", [this.id, this.theft()])); }
  rekey() { const h = this.hot; return this.one(this.vaultCall(this.owner, "request", [{ kind: S.KIND.ROTATE, payload: S.payload.rotate({ alg: h.alg, I: S.hex(h.I), root: S.hex(h.root) }) }])); }
  /** 72 hours later. watched: the watcher sees the request an hour in and freezes the vault; the game then
   *  winds back to the request. */
  async wait(watched) {
    if (watched) return this.undo(async () => {
      const f = await this.run([this.vaultCall(this.watcher, "freeze", [S.freezeSecret(this.master, this.chainId, 0, 1), this.watcher])], { wait: 3600 });
      if (!f.results[0].ok) throw new Error(`freeze: ${f.results[0].error}`);
      return this.one(this.vaultCall(this.owner, "execute", [this.id, this.theft()]), { wait: DELAY });
    });
    return this.one(this.vaultCall(this.owner, "execute", [this.id, this.theft()]), { wait: DELAY });
  }

  // ── with the 24 words ──
  exit() { return this.one(this.coldCall(this.sign("cold", S.KIND.EXIT, S.payload.exit(this.thief, [], [])))); }

  async one(call, opt) { const r = await this.run([call], opt); r.main = r.results[0]; return r; }
}

function why(r) {
  const d = r.error?.data || r.returnData;
  if (d && d.length >= 10) for (const abi of [VAULT, V5_PAD_ABI]) try { return decodeErrorResult({ abi, data: d }).errorName; } catch {}
  return r.error?.message || "refused";
}
