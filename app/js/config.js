// Network and deployment. Latch runs on Elysium mainnet.
//
// The site never needs editing at deploy time. The deploy key
// (0xA37a48C9e395760ffA1d142576d927A4949Acf1f) is fresh, so its first two
// transactions create contracts at fixed addresses: nonce 0 = the token
// implementation, nonce 1 = LatchPad. evm/scripts/deploy.mjs refuses to run
// unless it will produce exactly these. On every load the site checks for the
// pad's code and settings (chain.js detect()): before the deploy it shows
// pre-launch, after it goes live by itself.
export const ELYSIUM = {
  id: 99901,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium explorer", url: "https://elysium.kinetiq.xyz" } },
  // Multicall3 (canonical address, deployed on Elysium): lets parallel reads go out as one eth_call
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
};
export const DEPLOYER = "0xA37a48C9e395760ffA1d142576d927A4949Acf1f";
export const PAD = "0x587Fdf18E66eC6249270217a8d887bd4c83D38F9";
export const IMPL = "0x19B37c8d078a0553b7794c221CF3Cf8939998f83";
export const DEPLOY_BLOCK = 14138940n; // a lower bound: the deploy can only land after this block
export const EXPECT = { feeBps: 100, maxCreatorShareBps: 5000 };
// Latch Snowball (v2 step 1): a second pad beside v1, deployed by evm/scripts/deploy-snowball.mjs.
// Its coins' fees roll into their own locked Uniswap v3 pool. null until it is deployed; new launches go here once set.
export const SNOWBALL = { pad: "0xe509b40f366593E8B94c1273BF5A496E5337f9AA", impl: "0x8b05D4F5c7D00906FD0673dC85C8C548d0741bCf", block: 14975108n };
// Latch pairing (v2 step 2): coins paired with HYPE, LATCH or a Latch coin, holder rewards every 30 minutes.
// null until it is deployed (evm/scripts/deploy-pair.mjs); new launches go here once set.
export const PAIRPAD = { pad: "0x0670905cdeEbc82670b167115f9A2c5d0339BE67", impl: "0x1cF4b386C92Eb30642D17Efb53425A2EF9ff45Ca", block: 15102505n };
export const LATCH = "0x6940e31950470d61731a79bd0c9aa556b4aa8ef4";
// Latch's public buyback wallet (LatchBuyback): buys LATCH with 15% of its HYPE every 15 minutes, hourly burns 25% and shares 25% with 100k+ holders. No owner.
export const BUYBACK = { address: "0x7DB4dd799Ee75764Ab19Cf6f7F3b360ad39740A0", block: 15095223n };
// The v3 launcher (LatchPadV3): rule modules + sniper fee, and its zap (LatchZap: buy LATCH-paired coins with plain HYPE).
// null until evm/scripts/deploy-v3.mjs runs; new launches go here once set. Shape: { pad, impl, zap, block }.
export const V3PAD = { pad: "0x0595bB44C6f545AB371b475093303DB2377c2711", impl: "0x13d2825158d9F6eCDf7864276B7cB780a6De7421", zap: "0xa98996C1948872f42a44A8e792D01e0af3046645", block: 15788727n };
// Earlier v3 launchers: their coins keep trading there (each with its own zap); new launches go to V3PAD.
// The first one holds Latch Coin ($LATCHED). Its LATCH-paired launches opened their pool on the first trade; V3PAD
// opens every coin's pool inside the launch itself.
export const V3PADS_EARLIER = [{ pad: "0x217C04C8CfFEBd4621d62B882Bac2F2354F9e736", impl: "0x13d2825158d9F6eCDf7864276B7cB780a6De7421", zap: "0x53733E5C92Fed2a92A77f0484733217057d6b3eB", block: 15753854n }];
// The v4 launcher (LatchPadV4 + LatchPadV4Ext): market-cap stages, rules by stage, up to five payees, referrals, the
// loyalty fee and holder drops (LatchDrop). null until evm/scripts/deploy-v4.mjs runs; new launches go here once set.
// Shape: { pad, ext, impl, zap, drop, block }.
export const V4PAD = { pad: "0x5b6eEDE9709c75aaD9472df0Be4c0D7252DC0513", ext: "0x347D453fCBc24B8adA1763435e80bd4a0708158D", impl: "0x27178cd890CBC85198e7Bd312e257951d82d7ea8", zap: "0x7A3682eA8697eED4c4e0Ca02628146B5Ec1B55A5", drop: "0x1d49cc8757DF09D83f2Bfcc953E10F9E7290B2F8", block: 15897731n }; // live 2026-12-03, all five verified
// The v5 launcher (LatchPadV5 + LatchPadV5Ext): v4's stages, payees, referrals, loyalty fee and holder drops, with a
// Latch post-quantum vault counted as a wallet (it can hold and trade v5 coins and is in v5 holder drops), Latch's
// 0.1% paid to Latch's own vault, and an optional post-quantum commitment at launch. It has its own zap and drop.
// null until evm/scripts/deploy-v5.mjs runs; ops/apply-v5.sh writes it from the deployment record. New launches go
// here once set. Shape: { pad, ext, impl, zap, drop, buyback, block }.
export const V5PAD = { pad: "0x4854E3372aD21ABc0F8D7EEB7B674f42F8B4BaaF", ext: "0x8E051eDE20C57D926b09B9a03AFeC1546c073133", impl: "0x6B7Fbe3B61fe7d8a60345E3C0d2fdb07074E284B", zap: "0xA29adfA77790455A2b736d616e34DE0f925ebE91", drop: "0x881cd8bD0e105FFdf95F4fb39Ee2d2A434204165", buyback: "0xeBF6ce9529466cBC9A857E3a6bE42fbBd95FA34D", block: 23015175n }; // from deployments/99901-v5.json; pad, ext, zap, drop and implementation checked on chain
// The v6 launcher (LatchPadV6, v5's ext reused): v5's features plus vaults-only coins (only Latch vaults, the coin's own
// curve and pool, and Latch's contracts can hold them), vault v2 fee seats for those coins, and a migration window the
// launcher picks (90 to 365 days). It has its own drop (LatchDropV6: swap into a vault, claim a holder drop into a vault).
// Pairs with the new LATCH (the pad's latchV6, which is vaults-only): vaults trade them directly, wallets through the v6
// zap (LatchZapV6: HYPE to LATCH to the coin, and back). null until evm/scripts/deploy-v6.mjs runs; ops/apply-v6.sh
// writes it from the deployment record. Launches with "Vaults only" or a LATCH pair go here; other launches stay on v5.
// Shape: { pad, zap, ext, impl, drop, block }.
export const V6PAD = { pad: "0x03A15953DC5E20D19cc7c40d389fC7C15e96e4E3", ext: "0x44c471c0D3F0DBa168A4b5b37A02BfA80037f0AA", impl: "0xE67B6A5a284Fa5AaE1BADBa7C1f7f99C0E0f63d7", zap: "0x14d3EEa6B968Ee6e86edB1D23aE780fCd5D6E97b", drop: "0x81Bbc9cddB7bb30E5D14fd65De3B5A03e267646B", block: 23025975n }; // from deployments/99901-v6.json; pad, ext, zap, drop and implementation checked on chain
// The Latch Hub (Connect): imports any token for locks, the marketplace, the Rising Floor, loans, buybacks and alliances.
// Deployed by evm/scripts/deploy-hub.mjs; null until then.
export const HUB = { hub: "0x96ae84bF9f559260C11B6d00Fd1B85DC1c63C76b", locks: "0x55322952f89652732DcE7E11cb6146e36Fcb376c", lend: "0x41bf3438D408398bcAE9789F87fCC9df6e21B086", alliances: "0x22C40949c24175D955f2c3d99f5dd164BC144464", block: 15249593n };
// Hub v2 (with v6): connects coins of Latch's v4, v5 and v6 launchers with their own launch pool, or a vaults-only v6
// coin with its curve; hourly prices from the pool's 30-minute average; floor loans only. ops/apply-v6.sh writes it.
const HUB2_LIVE = { hub: "0x7abBbF5366cE2D3F24782033B8Fe62034C03cEeb", locks: "0x3F5dC44E1B024e72EE698E325cDd837bBB675904", alliances: "0xfDbE7Cdc2DE7f2c18829fdCA256C37683BCe9420", block: 23025714n }; // from deployments/99901-v6.json; checked on chain
// Montra's Uniswap v4 pools (native HYPE / token): the PoolManager and the key Montra uses (LATCH's pool is one).
export const MONTRA = { manager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", fee: 8388608, tickSpacing: 200, hooks: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" };
// Uniswap v3 on Elysium
export const UNI = { factory: "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81", positions: "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f" };

// Local testing only: on localhost, ?rpc=…&chain=… (and optionally &pad=…&block=…) points the site at a fork.
function override() {
  try {
    if (!/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return null;
    const q = new URLSearchParams(location.search);
    if (q.get("rpc")) sessionStorage.setItem("latch.test", JSON.stringify({ rpc: q.get("rpc"), raise: q.get("raise") || "", mover: q.get("mover") || "", moverHash: q.get("moverHash") || "", usdc: q.get("usdc") || "", raiseList: q.get("raiseList") || "", pad: q.get("pad") || PAD, snow: q.get("snow") || "", pair: q.get("pair") || "", whype: q.get("whype") || "", latch: q.get("latch") || "", bb: q.get("bb") || "", bbBlock: q.get("bbBlock") || "0", hub: q.get("hub") || "", hub2: q.get("hub2") || "", locks2: q.get("locks2") || "", all2: q.get("all2") || "", hub2Block: q.get("hub2Block") || "0", factory: q.get("factory") || "", v3: q.get("v3") || "", zap: q.get("zap") || "", v3old: q.get("v3old") || "", zapold: q.get("zapold") || "", v4: q.get("v4") || "", zap4: q.get("zap4") || "", drop4: q.get("drop4") || "", v5: q.get("v5") || "", zap5: q.get("zap5") || "", drop5: q.get("drop5") || "", block5: q.get("block5") || "0", v6: q.get("v6") || "", zap6: q.get("zap6") || "", drop6: q.get("drop6") || "", block6: q.get("block6") || "0", pqf2: q.get("pqf2") || "", pqi2: q.get("pqi2") || "", scan: q.get("scan") || "", lk: q.get("lk") || "", locks: q.get("locks") || "", lend: q.get("lend") || "", all: q.get("all") || "", pqf: q.get("pqf") || "", pqi: q.get("pqi") || "", hubBlock: q.get("hubBlock") || "0", block: q.get("block") || String(DEPLOY_BLOCK), chain: q.get("chain") || "31337" }));
    return JSON.parse(sessionStorage.getItem("latch.test") || "null");
  } catch { return null; }
}
const t = override();
export const TEST = !!t;
// ── where pages read the chain from (PLAN-PRIVACY P1) ──
// Elysium's public RPC sees the visitor's IP beside every address a page looks up. The wallet page reads through
// latchedpad.com/rpc instead (ops/privacy-nginx.sh: a pass-through with no log), so the RPC provider sees Latch's server.
// Only the wallet page: the public RPC refuses one address somewhere between 10 and 18 requests a second (measured
// 2026-12-24), the route's visitors and LatchScan share that, and the home page alone makes 21 in its busiest second
// (the wallet page 2). On the wallet page a visitor can also name their own RPC (kept in this browser only; the page
// checks its chain id first). Wallets are still offered the public RPC when they add Elysium.
export const PUBLIC_RPC = ELYSIUM.rpcUrls.default.http[0];
const RPC_ROUTE_LIVE = true;
const WALLET_PAGE = /\/wallet(\.html)?$/.test(location.pathname);
/** True where the wallet page reads through Latch's route (privacy.html says so from any page). */
export const WALLET_ROUTE = !t && RPC_ROUTE_LIVE && /^(www\.)?latchedpad\.com$/.test(location.hostname);
// What latchedpad.com's server side does today. pq-tls.sh and privacy-nginx.sh ran on 2026-12-23. errLogs: whether a
// failed request leaves a line with its IP in the error log; false since ops/nginx-fix1.sh ran on 2026-12-24.
export const PRIVACY = { pqTls: true, noLogs: true, errLogs: false };
export const OWN_RPC_KEY = "latch.wallet.rpc";
export const ownRpcOk = (u) => /^https:\/\/[^\s/]+(\/\S*)?$/.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?$/.test(u);
function pickRpc() {
  try {
    const own = WALLET_PAGE ? localStorage.getItem(OWN_RPC_KEY) : null;
    if (own && ownRpcOk(own)) return { url: own, kind: "own" };
  } catch {}
  if (WALLET_ROUTE && WALLET_PAGE) return { url: `${location.origin}/rpc`, kind: "latch" };
  return t ? { url: t.rpc, kind: "test" } : { url: PUBLIC_RPC, kind: "public" };
}
export const RPC = pickRpc();
/** The RPC a browser wallet is offered when it adds the chain (never a visitor's own or Latch's route). */
export const ADD_RPC = t ? t.rpc : PUBLIC_RPC;
export const CHAIN = t ? { ...ELYSIUM, id: Number(t.chain), name: "Elysium (fork)", rpcUrls: { default: { http: [RPC.url] } } } : { ...ELYSIUM, rpcUrls: { default: { http: [RPC.url] } } };
export const PAD_ADDRESS = t ? t.pad : PAD;
export const FROM_BLOCK = t ? BigInt(t.block) : DEPLOY_BLOCK;
export const SNOW_PAD = t ? (t.snow || null) : SNOWBALL?.pad || null;
export const PAIR_PAD = t ? (t.pair || null) : PAIRPAD?.pad || null;
export const WHYPE_ADDR = t && t.whype ? t.whype : "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
export const LATCH_ADDR = t && t.latch ? t.latch : LATCH;
export const BUYBACK_ADDR = t ? (t.bb || null) : BUYBACK?.address || null;
export const BUYBACK_BLOCK = t ? BigInt(t.bbBlock || "0") : BUYBACK?.block || 0n;
export const V3_PAD = t ? (t.v3 || null) : V3PAD?.pad || null;
export const V3_ZAP = t ? (t.zap || null) : V3PAD?.zap || null;
export const V3_EARLIER = t ? (t.v3old ? [{ pad: t.v3old, zap: t.zapold || null }] : []) : V3PADS_EARLIER;
export const V4_PAD = t ? (t.v4 || null) : V4PAD?.pad || null;
export const V4_ZAP = t ? (t.zap4 || null) : V4PAD?.zap || null;
export const V4_DROP = t ? (t.drop4 || null) : V4PAD?.drop || null;
export const V4_BLOCK = t ? BigInt(t.block || "0") : V4PAD?.block || 0n;
export const V5_PAD = t ? (t.v5 || null) : V5PAD?.pad || null;
export const V5_ZAP = t ? (t.zap5 || null) : V5PAD?.zap || null;
export const V5_DROP = t ? (t.drop5 || null) : V5PAD?.drop || null;
export const V5_BLOCK = t ? BigInt(t.block5 || "0") : V5PAD?.block || 0n;
export const V6_PAD = t ? (t.v6 || null) : V6PAD?.pad || null;
export const V6_ZAP = t ? (t.zap6 || null) : V6PAD?.zap || null;
export const V6_DROP = t ? (t.drop6 || null) : V6PAD?.drop || null;
export const V6_BLOCK = t ? BigInt(t.block6 || "0") : V6PAD?.block || 0n;
export const UNI_ADDR = t && t.factory ? { ...UNI, factory: t.factory } : UNI;
export const HUB_ADDR = t ? (t.hub ? { hub: t.hub, locks: t.locks, lend: t.lend, alliances: t.all, block: BigInt(t.hubBlock || "0") } : null) : HUB;
export const HUB2_ADDR = t ? (t.hub2 ? { hub: t.hub2, locks: t.locks2, alliances: t.all2, block: BigInt(t.hub2Block || "0"), v2: true } : null) : HUB2_LIVE && { ...HUB2_LIVE, v2: true };
export const explorer = (kind, id) => `${ELYSIUM.blockExplorers.default.url}/${kind}/${id}`;
// LatchScan (scan.latchedpad.com): the indexer's API. The launch page asks it for holder-drop snapshots and the coin
// page for drop lists (each list is public, so anyone can recompute its Merkle root).
// Post-quantum vault factory (plan Phase 1). null until it is deployed and its code hashes are in the signed release
// manifest; the launch page's "fee seat protection" step stays hidden until then.
const PQVAULT_LIVE = { factory: "0x945b894957C214617BB7335f9AFc13d1238F6a9a", implementation: "0x0Cbf66543c8015994842CEbB905B7150C09baF70", factoryHash: "0x5460f1982dd6ad005044dc2d10f90cc7fe9ddfa0769b625fda6a9d62cc9bb531", implHash: "0xaf1dfcb03085a040833cbc96580e2e6194cd5e8f7aa0b91e327c5230ce30e8ac" };
// Vault v2 (pq/VAULT-V2.md): HSS keys, rotation, COMMITTED, a hot key for trades, watchtowers. Deployed with v6 by
// deploy-v6.mjs; ops/apply-v6.sh writes it. The signer v2 page is pinned by hash like the first signer.
const PQVAULT2_LIVE = { factory: "0x37167ebc315D13e760cc2B51B22dde76a7781ac5", implementation: "0xcdc70BE7961255AD357700547aE3FF854c3De089", verifier: "0xAD376e60E4c4C12dCf69C08fe7a42E14dA2dC593", factoryHash: "0x8fcf7d2a16b87f26889690b52bfb86de8ea0ff4d807f25babdfab56bfacbc63b", implHash: "0xba141d625a52c3bf10080dc9bc308db2b7f967ddf0a2791ccba3ecf3d806e020", block: 23025714n }; // from deployments/99901-v6.json; checked on chain
export const PQVAULT2 = t ? (t.pqf2 ? { factory: t.pqf2, implementation: t.pqi2, factoryHash: null, implHash: null, block: 0n } : null) : PQVAULT2_LIVE;
// LatchVaultMover on Elysium mainnet: { address, codehash } from deployments/99901-mover.json once the operator has run
// ops/golive/m1-mover.sh --send. The wallet shows Move in only if the code at the address has this hash (review 29 L-4).
const MOVER_LIVE = { address: "0x62A4a360c4ccb4fAC7584fEb0394e60601c5B924", codehash: "0x4d9018437de78be3c6e71f970b57aba03ba4c222f03d4a91f4efd9d806fe2175" }; // block 30423486; the code on chain is the reviewed build
/** LatchVaultMover (wallet phase 4): makes a vault v2 and moves HYPE and coins into it in one transaction. */
export const MOVER = t ? (t.mover ? { address: t.mover, codehash: t.moverHash || null } : null) : MOVER_LIVE;
export const SIGNER2 = { file: "latch-vault-signer-v2.html", sha256: "b80bf647cb9a863a233526c509a07c617f42c8d518c62ce7e83c11399e086f89" }; // pq/dist/manifest.json, built by ops/apply-signer-v2.sh
export const PQVAULT = t ? (t.pqf ? { factory: t.pqf, implementation: t.pqi, factoryHash: null, implHash: null } : null) : PQVAULT_LIVE;
// The offline signer, pinned by hash (pq/dist/manifest.json)
export const SIGNER = { file: "latch-vault-signer.html", sha256: "eb02f8a66dfa50e0b0fbd6810472283b8eae4fb7fabbfdc4e2c9da362a15633b" };
// LatchScan's signing keys (Ed25519 hex, ML-DSA-65 base64) for drop lists and findings (js/scansig.js). Null until
// the keys are made; pinned here, in the signed release, never fetched from LatchScan.
export const LATCHSCAN_KEYS = null;
export const COIN_WORLDS = { open: true }; // open since 2026-12-29: wanderaround.io has the /api/coin-worlds/ route (ops/w2-worlds-route.sh)
export const SCAN_API = t && t.scan ? t.scan : "/api"; // LatchScan, same origin on latchedpad.com and scan.latchedpad.com
// The site Latcher (js/sitelatcher.js): same origin on latchedpad.com; on localhost a test address can be given once with ?ask=
export const ASK_API = (() => { try { if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) { const a = new URLSearchParams(location.search).get("ask"); if (a) sessionStorage.setItem("latch.ask", a); return sessionStorage.getItem("latch.ask") || "/api/ask"; } } catch { /* no storage */ } return "/api/ask"; })();
// Latcher report keys (scan/latcher.mjs keys): the same values as release/latcher-pubkeys.json. Null until the keys are made;
// until then the coin page shows Latcher reports as not checked.
const LATCHER_KEYS_LIVE = {"domain":"latchedpad/latcher/v1","ed25519":"7d1fe038430ec0a1f95e31b5eea50f68beeee210c0b697afbf89ff3f0594a23f","mldsa65":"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"}; // the published keys: same as release/latcher-pubkeys.json
export const LATCHER_KEYS = t ? (t.lk ? JSON.parse(t.lk) : null) : LATCHER_KEYS_LIVE;
// Latch Raise (PLAN-RAISE.md): LatchRaise and Elysium's bridged USDC. null until r1-raise.sh --send has
// deployed it; it is then set from deployments/99901-raise.json after checking the code on chain.
// Until then the Raise page shows how it works and lists nothing.
const RAISE_LIVE = { raise: "0x605E500D1f68FF16E3c5aF4ea2f1f61e640fd21C", usdc: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", list: "" }; // block 33433602; the code on chain is the reviewed build
export const RAISE = t ? (t.raise ? { raise: t.raise, usdc: t.usdc, list: t.raiseList || "" } : null) : RAISE_LIVE;
