<p align="center"><a href="https://latchedpad.com"><img src="media/latch-header.png" alt="Latch: rules written into the coin" width="100%"></a></p>

# Latch

Latch is a token launchpad on Elysium (chain 99901, native HYPE). A creator writes a coin's rules into the coin at launch, and the coin's own contract checks them on every transfer. A transfer that breaks a rule fails on chain. No contract has an owner, an admin or an upgrade key: once deployed, nothing about a pad can be changed by anyone.

- Site: https://latchedpad.com
- LatchScan (every coin on Elysium, Solana, Ethereum and Robinhood Chain, with findings): https://latchedpad.com/scan

## Status

Updated 2026-12-29.

**Live on Elysium mainnet**
- Launchers v1 to v6. New coins launch on LatchPadV5: rules by stage, up to five payees, holder drops, and Latch vaults counted as wallets. Vaults-only coins launch on LatchPadV6; none has launched there yet.
- The Latch Hub and Hub v2: locks, a rising floor with floor loans, alliances. The first Hub also has a lock marketplace.
- LatchBuyback, LatchBuybackV2, LatchDrop, LatchZap and LatchScan, with an AI agent (Latcher) for each coin.
- Vault v2: HSS keys, key rotation and a trading key with a daily limit, used from https://latchedpad.com/wallet.html with an offline signer. `pq/proofs` holds its symbolic proofs, what they assume and what they don't cover.
- Move in (LatchVaultMover, 2026-12-24, open to everyone since 2026-12-29): makes a vault and moves HYPE and approved coins into it in one transaction.
- Latch Raise (2026-12-29): presales in USDC with a floor. The page lists only projects Latch has approved; none is listed yet.
- Coin worlds (2026-12-29): each coin's world in Wander Around, a preliminary version 1.
- Signed site releases: each release of latchedpad.com is signed with Ed25519 and ML-DSA-65 (`release/README.md` shows how to check the live site).

The contracts have had internal reviews (`audits/`) and no outside audit.

## What a launch can do

- **Rules by stage.** Up to four market-cap stages, each with its own rules: max per transfer, wallet cap (fixed or ramping), opening time, trading hours, trading days, holder lock-up, whole lots, wallets only, allowlist, and venue lock.
- **Payees.** Up to five wallets share the creator fee, plus referrals and a loyalty fee.
- **Holder drops.** Part of the supply can go to LATCH holders, fixed by a snapshot at launch and claimed against a Merkle root (LatchDrop). The launch page rebuilds the list from the chain before the creator signs.
- **The Latch Hub.** Locks, a marketplace for locks, a rising floor with floor loans, buybacks and alliances, for any token.
- **Borrowing.** The only borrowing is a floor loan, and it stays inside each coin. A holder who has locked a coin can borrow HYPE from that coin's own Rising Floor, up to half the floor value of the lock. Rewards repay it, it's never liquidated, and if some is still owed when the lock ends, just enough of the locked coins are redeemed into the floor. Latch doesn't lend its own money, hold the loans or take a fee from them: the 0.5% fee goes back into the coin's floor, and the terms are fixed in contracts with no owner. The first Hub's lender pool (LatchLend), where people could lend HYPE to other holders for interest, is phased out: it was never used, the site no longer offers it, and Hub v2 has none.
- **LatchBuyback.** Latch's public buyback wallet: buys LATCH every 15 minutes, burns 25% hourly and shares 25% with holders of 100k+ LATCH.

<p align="center"><img src="media/latch-collage.jpg" alt="Stills from the Latch films: stages, the fee split, holder drops, Snowball, the Hub, the vault, pairing, a stage unlocking, the tests" width="100%"></p>
<p align="center"><sub>From the films. Top: stages, the fee split, holder drops. Middle: Snowball, the Hub, a vault. Bottom: pairing, a stage unlocking, the tests.</sub></p>

## Live contracts (Elysium mainnet)

| Contract | Address |
|---|---|
| LatchPadV5 (current launcher) | `0x4854E3372aD21ABc0F8D7EEB7B674f42F8B4BaaF` |
| LatchPadV5Ext | `0x8E051eDE20C57D926b09B9a03AFeC1546c073133` |
| LatchDropV5 | `0x881cd8bD0e105FFdf95F4fb39Ee2d2A434204165` |
| LatchZap (v5) | `0xA29adfA77790455A2b736d616e34DE0f925ebE91` |
| LatchBuybackV2 | `0xeBF6ce9529466cBC9A857E3a6bE42fbBd95FA34D` |
| LatchPadV6 (vaults-only coins) | `0x03A15953DC5E20D19cc7c40d389fC7C15e96e4E3` |
| LatchDropV6 | `0x81Bbc9cddB7bb30E5D14fd65De3B5A03e267646B` |
| LatchZapV6 | `0x14d3EEa6B968Ee6e86edB1D23aE780fCd5D6E97b` |
| LatchHubV2 | `0x7abBbF5366cE2D3F24782033B8Fe62034C03cEeb` |
| LatchLocksV2 | `0x3F5dC44E1B024e72EE698E325cDd837bBB675904` |
| LatchAlliancesV2 | `0xfDbE7Cdc2DE7f2c18829fdCA256C37683BCe9420` |
| Vault v2 factory | `0x37167ebc315D13e760cc2B51B22dde76a7781ac5` |
| Vault v2 (implementation) | `0xcdc70BE7961255AD357700547aE3FF854c3De089` |
| LatchVaultMover (Move in) | `0x62A4a360c4ccb4fAC7584fEb0394e60601c5B924` |
| LatchRaise | `0x605E500D1f68FF16E3c5aF4ea2f1f61e640fd21C` |
| LatchPadV4 | `0x5b6eEDE9709c75aaD9472df0Be4c0D7252DC0513` |
| LatchPadV4Ext | `0x347D453fCBc24B8adA1763435e80bd4a0708158D` |
| LatchDrop | `0x1d49cc8757DF09D83f2Bfcc953E10F9E7290B2F8` |
| LatchZap (v4) | `0x7A3682eA8697eED4c4e0Ca02628146B5Ec1B55A5` |
| LatchPadV3 | `0x0595bB44C6f545AB371b475093303DB2377c2711` |
| LatchPadV3 (earlier, holds Latch Coin) | `0x217C04C8CfFEBd4621d62B882Bac2F2354F9e736` |
| LatchPadPair | `0x0670905cdeEbc82670b167115f9A2c5d0339BE67` |
| LatchPadSnowball | `0xe509b40f366593E8B94c1273BF5A496E5337f9AA` |
| LatchPad (v1) | `0x587Fdf18E66eC6249270217a8d887bd4c83D38F9` |
| LatchHub | `0x96ae84bF9f559260C11B6d00Fd1B85DC1c63C76b` |
| LatchLocks | `0x55322952f89652732DcE7E11cb6146e36Fcb376c` |
| LatchLend (lender pool, phased out: never used, not offered on the site) | `0x41bf3438D408398bcAE9789F87fCC9df6e21B086` |
| LatchAlliances | `0x22C40949c24175D955f2c3d99f5dd164BC144464` |
| LatchBuyback | `0x7DB4dd799Ee75764Ab19Cf6f7F3b360ad39740A0` |
| LATCH token | `0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4` |
| LatchPQVaultFactory | `0x945b894957C214617BB7335f9AFc13d1238F6a9a` |
| LatchPQVault (implementation) | `0x0Cbf66543c8015994842CEbB905B7150C09baF70` |
| LatchCanary | `0xc7CC390125b70955ae372BaA85a521D3E25B6240` |

## Layout

```
evm/contracts/   Solidity: pads, tokens, rule modules, Hub, locks, floor loans, alliances, buyback, drops, zap
evm/test/        unit tests and mainnet-fork tests
evm/scripts/     deploy, runner (keeps coins on schedule), keeper, shared safety checks (guard.mjs)
app/             the site (ES modules, bundled with esbuild; no runtime CDN scripts)
scan/            LatchScan: Latch index API, multichain market indexer, findings memory
release/         release manifest signing (Ed25519 + ML-DSA-65; public keys in pubkeys.json) and how to verify the live site
ops/             deploy-key watcher, integrity monitor, deploy steps
coins/           the settings, drawings and launch links of the Latch team's next four coins (not launched yet)
tools/           recompute and test a holder-drop list from the chain
build/           the site's lockfile (npm ci); two builds from one commit produce identical files
```

## Operational security

- The deploy key is fixed as treasury on the pads and LatchLocks and as LatchBuyback's distributor. It is stored encrypted, and the key that unlocks it is kept off that host. The runner pays gas from its own key and uses the deploy key only for those two roles while it is unlocked. A watcher alerts on any deploy-key transaction the runner did not log first.
- The runner cross-checks hub price snapshots and liquidations across RPCs before acting, and the keeper checks a pool's slot0 against the expected price before adding liquidity or swapping.
- The launch page re-checks every holder-drop list (sum, order, Merkle root and every share against LATCH held at the snapshot block) before the wallet prompt opens. `node tools/recompute-drop.mjs <root>` runs the same check on your machine.
- Releases of the site are built to be listed file by file and signed with Ed25519 and ML-DSA-65 (`release/`). The signing keys were made on 2026-12-04 on a host other than the web host. `release/pubkeys.json` holds the public keys, and `release/README.md` shows how to check the live site against them, using the signed manifest at `/release/manifest.json`.
- An integrity monitor on a second host records TLS, certificate, headers, open ports and every served file every 15 minutes.

## For auditors

`AUDIT.md` maps each part of Latch to its source file and line, lists the tests, and explains the fixed roles. The internal security reviews are in `audits/`. `node tools/check-no-admin.mjs` checks the source and every deployed address for owner, admin, upgrade, `selfdestruct` and `delegatecall` patterns.

## Run the tests

```
cd evm && npm ci && node scripts/compile.mjs && node --test test/*.test.mjs
cd ../pq && npm ci && npm test
```

`pq/` is the post-quantum vault (RFC 8554 LMS verifier, vault factory, vault, canary). Each test file starts its own private chain; nothing touches mainnet.

## Post-quantum protection

Status: the vault factory, vault implementation and canary are on mainnet (addresses above). v5, which lets coins treat vaults as wallets, is the next step (see Status). Each part had two internal reviews before going live, and every finding is fixed (the vault and signer: `audits/15` to `audits/17`; v5 and the ports: `audits/18` and `audits/19`, an attack review with working exploits in `audits/poc/`). The reviews are run by an AI reviewer separate from the code's author; none is an outside audit firm.

What it is:
- A vault for creator fees (`pq/`). Moving anything out needs a signature under LMS (RFC 8554), using `LMS_SHA256_M32_H10`, a parameter set listed in NIST SP 800-208. A vault's key is 1,024 one-time keys; the vault records each one used and refuses it again.
- Sealed vaults: nothing leaves without that signature. Guarded vaults: a withdrawal requested with the owner's normal wallet waits at least 48 hours, and one LMS signature cancels it and seals the vault. If nobody acts within the delay, it goes through.
- v5 coins (`evm/contracts/LatchTokenV5.sol`) count these vaults as wallets, so a vault can hold a coin, earn holder payouts and receive drops. v5 goes live in the steps under Status.

What it does not cover:
- Ordinary wallets still sign with ECDSA. A large enough quantum computer could forge those signatures. Only what sits in a vault is behind LMS.
- Every transaction on Elysium is still sent and paid for by an ECDSA account; any funded account can relay a vault's signature and gains no power over the vault by doing so.
- The offline signer (`pq/signer`) is software. SP 800-208 also requires key and signature generation in a hardware module that does not export secret keys; this signer does not meet that requirement.

Why it matters: LMS rests on SHA-256 alone, with no elliptic curves and no lattices. On an EVM chain, every account that has sent a transaction has published its public key, which is what a quantum attacker would start from. NIST IR 8547 plans to deprecate elliptic-curve signatures after 2030 and disallow them after 2035. pqc101.com (https://pqc101.com) is a good plain-language primer on these topics.

The full design, its limits and what is still being worked on are in `WRITEUP.md` section 4.
