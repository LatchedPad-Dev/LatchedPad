# Where to find each thing an auditor asks for

All contracts are in `evm/contracts`, and every live address is source-verified on the Elysium explorer. A few contract files changed after an earlier pad went live. In those cases the explorer's verified source is the source for that address: `LatchPadV3.sol` here is the v3b build, and the earlier v3 pad `0x217C…E736` was built from the version before it.

## 1. Launch factory, bonding curve, token rules, fee split, buyback and burn

| What | Where |
|---|---|
| Launchers (one per release) | `LatchPad.sol` (v1), `LatchPadSnowball.sol`, `LatchPadPair.sol`, `LatchPadV3.sol` (v3 and v3b), `LatchPadV4.sol` + `LatchPadV4Base.sol` + `LatchPadV4Ext.sol` (v4) |
| Bonding curve | inside each pad: `buy`, `sell`, the quote functions and the curve struct, e.g. `LatchPadV4.sol` `buy` l.252, `sell` l.303 |
| Token and its 7 rules (v1) | `LatchToken.sol` l.18-24: `MAX_TX`, `WALLET_CAP`, `OPEN_AT`, `HOURS`, `WEEKDAYS`, `LOCKUP`, `LOTS`, checked on every transfer |
| Rule library (v3 and v4 coins) | `LatchRules.sol`: 12 modules (FomoBuys, SellCooldown, DailySellCap, AntiBundle, HolderGated, Blocklist, Allowlist, WalletsOnly, VenueLock, NoDust, RedLight, LatchOnly), used by `LatchTokenV3.sol` and `LatchTokenV4.sol` |
| Fee split | each pad's fee code. In v4: `Stage` (fee, creator, rewards and burn shares per market-cap stage) and `Payee` (up to 5 wallets), `LatchPadV4Base.sol` l.87-95 |
| Buyback and burn | per coin: `buyBurn` in the pads (`LatchPadV4Ext.sol` l.135). Per Hub token: `LatchHub.sol` `buyback` l.316. LATCH's own: `LatchBuyback.sol` |

## 2. Rising Floor treasury and redemption

`LatchHub.sol`: `fundFloor` l.290, `floorPrice`, `floorSupply`, `redeem` l.540, and the floor loans `floorLend`, `floorRepay`, `floorSettle`.

## 3. Lock NFTs, marketplace, loans

`LatchLocks.sol`:
- locks: `lock` l.145, `claim`, `withdraw`;
- marketplace: `list` l.459, `unlist`, `buy` l.489;
- loans: `borrow` l.298, `repay` l.329;
- liquidation: `liquidatable`, `liquidate`, `buyAuction` l.437.

`LatchLend.sol` holds the lender pools, one per token.

## 4. Alliances, signatures, shared treasury, pool moves

| What the bio calls it | What the code does | Where |
|---|---|---|
| Mergers | an alliance of 2-5 tokens with one shared HYPE treasury and joint hourly buybacks | `LatchAlliances.sol` |
| Votes | an alliance starts only when every member's steward signs; no token-holder voting exists | `LatchAlliances.sol` `propose` l.104, `sign` l.125 |
| Escrow | the alliance treasury is held by the contract; a member can leave after 30 days with its share | `LatchAlliances.sol` `fund`, `run`, `leave` l.217 |
| Migration | a coin's steward moves it to a deeper pool, at most once a week and within 5% of the median price | `LatchHub.sol` `movePoolV3` l.180, `movePoolV4` l.187 |

## 5. Platform-only buys and the import flow

- **FOMO buys:** `RuleFomoBuys` in `LatchRules.sol`.
- **Buys and sells only on the Latch curve:** `RuleLatchOnly` in `LatchRules.sol`. Pools, DEXes and routers are refused, while Snowball and the Hub still work.
- **Buying with HYPE through LATCH's Montra pool:** `LatchZap.sol`.
- **No Montra-only rule:** a rule that allows buys only on Montra is not possible, because LATCH's Montra pool is swapped through many routers.
- **Import flow for existing tokens:** `LatchHub.sol` `importV3` l.163 and `importV4` l.171. They are permissionless and accept only real factory pools.

## 6. Deployed addresses

- The table in `README.md`.
- Every deployment record (address, block, constructor settings) is in `evm/deployments/99901-*.json`.
- Records named `unused` are retired builds that hold nothing.
- `0x6940e319…8EF4` is LATCH. It was launched on Montra, not by Latch. Its code is an EIP-1167 clone of Montra's token implementation `0x10b0292f…f55f`, so its source is Montra's.

## 7. Tests

| File | Tests | Covers |
|---|---|---|
| `evm/test/pad.test.mjs` | 21 | v1 launcher and the 7 token rules |
| `evm/test/snowball.test.mjs` | 15 | Snowball |
| `evm/test/pair.test.mjs` | 12 | pairing |
| `evm/test/hub.test.mjs` | 18 | Hub, locks, loans, alliances |
| `evm/test/v3.test.mjs` | 15 | rule library and v3 |
| `evm/test/v4.test.mjs` | 16 | v4: stages, payees, referrals, holder drop |
| `evm/test/v5.test.mjs` | 25 | v5 (not deployed): the V4 suite plus the vault wallet test, pqCommit, the Zap address exception, LatchLendV2 (a vault's shares come out to the vault), stage holds under closed hours and red light, pairing limits, and the vault/wallet parity fuzz |
| `evm/test/*.fork.mjs` | 23 | against a copy of mainnet (needs the public RPC), including LatchBuybackV2's reference window, the review 18 and 19 sandwiches and a pool that refuses every swap |
| `evm/test/ports-check.test.mjs` | 6 | the port checker catches every evasion in reviews 18 and 19's proofs of concept |
| `pq/test/*.test.mjs` | 26 | post-quantum vault, signer core and LatchScan's vault indexer (its vault pages are not live yet), including regression tests for the review A, B and C findings and the vault's no-code check |
| `pq/test/*.e2e.mjs` | 9 | the built offline signer page (one tab and two tabs) and LatchScan's vault page in headless Chromium against a local chain (needs Playwright) |
| `evm/scripts/e2e-v5.mjs` | 17 checks | the v5 launch and coin pages in headless Chromium on the v5 rehearsal fork: a launch with a holder drop and an ML-DSA-65 key, a list made for v4 refused before the wallet opens, `PQCommit` and the drop on chain, the claim from the coin page (needs Playwright and esbuild) |
| `pq/test/runner-vault.test.mjs` | 4 | the runner forwarding Latch's receipts to Latch's vault, run as the real script (needs `evm` built), and its treasury duties waiting while the deploy key is locked |
| `ops/test-deploy-key-lock.sh` | 18 checks | the deploy key's encryption and unlock on throwaway keys (`NODE_DIR=evm bash ops/test-deploy-key-lock.sh`) |
| `pq/test/phase2.fork.mjs` | 2 | a vault as a V4 payee before it exists, and a stolen owner wallet vetoed, on a mainnet fork |
| `scan/dropwallets.fork.mjs` | 2 | which holders a drop pays: vaults count for v5 lists only; a failed vault check fails the list |

Two checks run beside the tests:
- `npm run ports` in `evm/` and `pq/` (also in CI, `.github/workflows/ports.yml`) fails if any direct transfer out sits outside the egress ports, and lists every approval. The v5 rehearsal's smoke run also drives a real factory vault holding a v5 coin.
- `evm/scripts/gas-v4-v5.mjs` on the fork fails if v5's launch, buy or sell costs more than 2% over v4. Today the worst is +0.16%.

Run:

```
cd evm && npm ci && node scripts/compile.mjs && node --test test/*.test.mjs
cd ../pq && npm ci && npm test
npm run build:signer && PLAYWRIGHT=/path/to/node_modules/playwright npm run e2e
npm run runner
```

`npm run build:signer` rebuilds `pq/dist/latch-vault-signer.html` and prints its sha256, which must match `pq/dist/manifest.json`.

Each test file starts its own private Hardhat chain. Nothing touches mainnet.

## 8. The internal security reviews

`audits/`: 19 reports, with an index in `audits/README.md`. The full account of the backend, this checklist with its gaps, and the post-quantum work is in `WRITEUP.md`. All were run by an AI reviewer separate from the code's author. None is an outside audit firm.

## 9. No owner, no admin keys, no upgrades

```
cd evm && npm ci && cd .. && node tools/check-no-admin.mjs
```

It runs three checks:

1. **Source.** It scans the source for owner, role, setter, upgrade, pause, `selfdestruct` and `delegatecall` patterns and prints every hit.
2. **Compiler.** It compiles the contracts with the repository's settings and searches the compiler's optimized Yul for `delegatecall(` and `selfdestruct(`. That is what the deployed code can execute. A raw bytecode scan gives false alarms, because embedded data such as the metadata hash and the creation code a pad carries contains those byte values.
3. **Chain.** For every deployed address it reports:
   - whether it is an EIP-1167 clone, and of what;
   - its EIP-1967 proxy slots;
   - its fixed role addresses;
   - its code hash.

Expected results:

| Hit | Why it is there |
|---|---|
| `delegatecall` in `LatchPadV4.sol` | v4 runs part of its code in `LatchPadV4Ext`, whose address is an immutable set in the constructor and checked there |
| `setSteward` in `LatchHub.sol` | only the coin's current steward can hand stewardship on |
| Token clones (EIP-1167) | each points at one fixed implementation |

**Fixed roles.** These roles are set at deploy time and can never change:
- `treasury` on the pads and LatchLocks;
- `distributor` on LatchBuyback.

**Outside dependencies.** Latch calls contracts it did not write: Uniswap v3 and v4, Montra's hook and LATCH, and WHYPE. The checker marks them as external. WHYPE on Elysium (`0xbA87…5E81`) is an upgradeable proxy controlled by its own admin, outside Latch.

Both fixed roles are held by the deploy key `0xA37a…Acf1f`. The treasury role receives Latch's fee share. The distributor role submits the holder list for the buyback's share. Neither can change code, settings or anyone's balance.

## 10. Backend that moves funds

`evm/scripts/runner.mjs` runs LATCH buybacks, burns and the holder share, Snowball rolls, pair payouts, stage advances and the daily sweep.

It is supported by two other scripts:
- `evm/scripts/guard.mjs` holds the signing key handling, the transaction log, the cross-RPC agreement check and the price guard;
- `evm/scripts/keeper.mjs` opens v1 pools.

**Key handling:**
- The runner in this repository signs with a gas-only keeper key. It refuses the deploy key and logs every transaction before sending.
- Treasury duties need a separately supplied key file.
- The live runner has signed with the keeper key since 2026-12-04. It uses the deploy key only for the treasury and distributor duties, while the key is unlocked.
- `ops/watch-deployer.mjs` alerts on any deploy-key transaction the runner did not log first.
- Once Latch's post-quantum vault exists, `LATCH_VAULT` and `PQ_FACTORY` make the runner forward the treasury's swept quote tokens to it daily, and its HYPE above `VAULT_HYPE_KEEP` only when that is set. It first asks the factory's `isVault`, then requires the vault's LMS key to equal `LATCH_VAULT_KEY`, and forwards only what the sweeps brought in.

`scan/` is LatchScan, a read-only indexer. It holds no keys. `scan/vaults.mjs` adds the vault pages and alert feeds, off until `PQ_FACTORY` is set.
