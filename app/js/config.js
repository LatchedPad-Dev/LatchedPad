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
export const V5PAD = null;
// The v6 launcher (LatchPadV6, v5's ext reused): v5's features plus vaults-only coins (only Latch vaults, the coin's own
// curve and pool, and Latch's contracts can hold them), vault v2 fee seats for those coins, and a migration window the
// launcher picks (90 to 365 days). It has its own drop (LatchDropV6: swap into a vault, claim a holder drop into a vault).
// Pairs with the new LATCH (the pad's latchV6, which is vaults-only): vaults trade them directly, wallets through the v6
// zap (LatchZapV6: HYPE to LATCH to the coin, and back). null until evm/scripts/deploy-v6.mjs runs; ops/apply-v6.sh
// writes it from the deployment record. Launches with "Vaults only" or a LATCH pair go here; other launches stay on v5.
// Shape: { pad, zap, ext, impl, drop, block }.
export const V6PAD = null;
// The Latch Hub (Connect): imports any token for locks, the marketplace, the Rising Floor, loans, buybacks and alliances.
// Deployed by evm/scripts/deploy-hub.mjs; null until then.
export const HUB = { hub: "0x96ae84bF9f559260C11B6d00Fd1B85DC1c63C76b", locks: "0x55322952f89652732DcE7E11cb6146e36Fcb376c", lend: "0x41bf3438D408398bcAE9789F87fCC9df6e21B086", alliances: "0x22C40949c24175D955f2c3d99f5dd164BC144464", block: 15249593n };
// Hub v2 (with v6): connects coins of Latch's v4, v5 and v6 launchers with their own launch pool, or a vaults-only v6
// coin with its curve; hourly prices from the pool's 30-minute average; floor loans only. ops/apply-v6.sh writes it.
const HUB2_LIVE = null; // { hub, locks, alliances, block }
// Montra's Uniswap v4 pools (native HYPE / token): the PoolManager and the key Montra uses (LATCH's pool is one).
export const MONTRA = { manager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1", fee: 8388608, tickSpacing: 200, hooks: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" };
// Uniswap v3 on Elysium
export const UNI = { factory: "0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f", whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81", positions: "0xF025e0Fe9E331A0eF05c2ad3C4E9C64b625cda6f" };

// Local testing only: on localhost, ?rpc=…&chain=… (and optionally &pad=…&block=…) points the site at a fork.
function override() {
  try {
    if (!/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return null;
    const q = new URLSearchParams(location.search);
    if (q.get("rpc")) sessionStorage.setItem("latch.test", JSON.stringify({ rpc: q.get("rpc"), pad: q.get("pad") || PAD, snow: q.get("snow") || "", pair: q.get("pair") || "", whype: q.get("whype") || "", latch: q.get("latch") || "", bb: q.get("bb") || "", bbBlock: q.get("bbBlock") || "0", hub: q.get("hub") || "", hub2: q.get("hub2") || "", locks2: q.get("locks2") || "", all2: q.get("all2") || "", hub2Block: q.get("hub2Block") || "0", factory: q.get("factory") || "", v3: q.get("v3") || "", zap: q.get("zap") || "", v3old: q.get("v3old") || "", zapold: q.get("zapold") || "", v4: q.get("v4") || "", zap4: q.get("zap4") || "", drop4: q.get("drop4") || "", v5: q.get("v5") || "", zap5: q.get("zap5") || "", drop5: q.get("drop5") || "", block5: q.get("block5") || "0", v6: q.get("v6") || "", zap6: q.get("zap6") || "", drop6: q.get("drop6") || "", block6: q.get("block6") || "0", pqf2: q.get("pqf2") || "", pqi2: q.get("pqi2") || "", scan: q.get("scan") || "", lk: q.get("lk") || "", locks: q.get("locks") || "", lend: q.get("lend") || "", all: q.get("all") || "", pqf: q.get("pqf") || "", pqi: q.get("pqi") || "", hubBlock: q.get("hubBlock") || "0", block: q.get("block") || String(DEPLOY_BLOCK), chain: q.get("chain") || "31337" }));
    return JSON.parse(sessionStorage.getItem("latch.test") || "null");
  } catch { return null; }
}
const t = override();
export const TEST = !!t;
export const CHAIN = t ? { ...ELYSIUM, id: Number(t.chain), name: "Elysium (fork)", rpcUrls: { default: { http: [t.rpc] } } } : ELYSIUM;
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
const PQVAULT2_LIVE = null; // { factory, implementation, verifier, factoryHash, implHash, block }
export const PQVAULT2 = t ? (t.pqf2 ? { factory: t.pqf2, implementation: t.pqi2, factoryHash: null, implHash: null, block: 0n } : null) : PQVAULT2_LIVE;
export const SIGNER2 = null; // { file: "latch-vault-signer-v2.html", sha256 }, set with the mainnet build
export const PQVAULT = t ? (t.pqf ? { factory: t.pqf, implementation: t.pqi, factoryHash: null, implHash: null } : null) : PQVAULT_LIVE;
// The offline signer, pinned by hash (pq/dist/manifest.json)
export const SIGNER = { file: "latch-vault-signer.html", sha256: "eb02f8a66dfa50e0b0fbd6810472283b8eae4fb7fabbfdc4e2c9da362a15633b" };
export const SCAN_API = t && t.scan ? t.scan : "/api"; // LatchScan, same origin on latchedpad.com and scan.latchedpad.com
// Latcher report keys (scan/latcher.mjs keys): the same values as release/latcher-pubkeys.json. Null until the operator makes them;
// until then the coin page shows Latcher reports as not checked.
const LATCHER_KEYS_LIVE = null; // { domain: "latchedpad/latcher/v1", ed25519, mldsa65 }
export const LATCHER_KEYS = t ? (t.lk ? JSON.parse(t.lk) : null) : LATCHER_KEYS_LIVE;
