// After deploy-hub.mjs: connects TEST (rules pad), TEST2 (pairing pad) and LATCH (Montra) to the Latch Hub from the
// deploy key, and proposes one alliance of all three (half of what it buys back burned, half held), signed for TEST
// and TEST2 (the deploy key is their steward). LATCH's steward, its creator 0x2bB8…f4e5, signs from the Connect page.
//   ssh ops-host node /srv/latch/scripts/connect-three.mjs           dry run: checks everything, sends nothing
//   ssh ops-host node /srv/latch/scripts/connect-three.mjs --send    sends
import fs from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, defineChain, decodeEventLog } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = "https://rpc.elysium.kinetiq.xyz";
const TEST = "0x77429a6c5aD74D8E768F0012F7f96314d06C1036", TEST_POOL = "0x0724945DF9A2CD87Af14C1234d86be0061fa0ABe";
const TEST2 = "0x97BC3602E7cC5962f5C1887fcAF87630F2B264F7", TEST2_POOL = "0xAE7dba60278f0163617E50B16b75f9C656bB76De";
const LATCH = "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4", FEE = 8388608, SPACING = 200, HOOK = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC";
const BURN_BPS = 5000;
const stop = (m) => { console.error(`STOP: ${m} Nothing sent.`); process.exit(1); };
const D = JSON.parse(fs.readFileSync(new URL("../deployments/99901-hub.json", import.meta.url), "utf8"));
const A = (n) => JSON.parse(fs.readFileSync(new URL(`../build/${n}.json`, import.meta.url))).abi;
const Hub = A("LatchHub"), All = A("LatchAlliances");
const chain = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 4 }) });
const account = privateKeyToAccount(fs.readFileSync(new URL("../keys/deployer-mainnet.key", import.meta.url), "utf8").trim());
const w = createWalletClient({ account, chain, transport: http(RPC) });
const R = (address, abi, fn, args = []) => pub.readContract({ address, abi, functionName: fn, args });
const SEND = process.argv.includes("--send");

if ((await pub.getChainId()) !== 99901) stop("not Elysium mainnet.");
if (((await pub.getCode({ address: D.hub })) || "0x") === "0x") stop(`no Hub at ${D.hub}.`);
const bal = await pub.getBalance({ address: account.address });
console.log(`hub      ${D.hub} · key ${account.address} · ${formatEther(bal)} HYPE`);

async function step(label, address, abi, fn, args) {
  try { await pub.simulateContract({ account, address, abi, functionName: fn, args }); }
  catch (e) { console.log(`${label.padEnd(34)} skip: ${e.shortMessage?.split("\n")[0] || e.message}`); return null; }
  if (!SEND) { console.log(`${label.padEnd(34)} ok (dry run)`); return null; }
  const hash = await w.writeContract({ address, abi, functionName: fn, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") stop(`${label} reverted (${hash}).`);
  console.log(`${label.padEnd(34)} done · ${hash}`);
  return r;
}

if (!(await R(D.hub, Hub, "isImported", [TEST]))) await step("connect TEST (Uniswap v3)", D.hub, Hub, "importV3", [TEST, TEST_POOL]);
else console.log("connect TEST                       already connected");
if (!(await R(D.hub, Hub, "isImported", [TEST2]))) await step("connect TEST2 (Uniswap v3)", D.hub, Hub, "importV3", [TEST2, TEST2_POOL]);
else console.log("connect TEST2                      already connected");
if (!(await R(D.hub, Hub, "isImported", [LATCH]))) await step("connect LATCH (Montra, Uniswap v4)", D.hub, Hub, "importV4", [LATCH, FEE, SPACING, HOOK]);
else console.log("connect LATCH                      already connected");
if (!SEND) { console.log("dry run: the alliance is proposed after the three are connected. Add --send to go."); process.exit(0); }

for (const t of [TEST, TEST2, LATCH]) if (!(await R(D.hub, Hub, "isImported", [t]))) stop(`${t} isn't connected.`);
if ((await R(D.alliances, All, "activeOf", [TEST])) !== 0n) { console.log("TEST is already in an alliance."); process.exit(0); }
const r = await step("propose alliance TEST + TEST2 + LATCH", D.alliances, All, "propose", [[TEST, TEST2, LATCH], BURN_BPS]);
let id;
for (const l of r.logs) { try { const d = decodeEventLog({ abi: All, ...l }); if (d.eventName === "Proposed") id = d.args.id; } catch {} }
await step(`sign alliance #${id} for TEST2`, D.alliances, All, "sign", [id, TEST2]);
console.log(`READY    alliance #${id}: TEST and TEST2 signed. LATCH's steward signs at https://latchedpad.com/connect.html?t=${LATCH}`);
