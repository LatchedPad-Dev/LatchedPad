# Review 20: the migration option in v5 (author's review)

> **Superseded in part by review 21** (the separate review, same day). Its H-1 showed that M-1's fix below wasn't enough: the Hub accepts a pool with no HYPE in it. The migration now has a gate (7 days on the Hub, six snapshots, 5 HYPE of depth, Hub steward only, one at a time) and releases swapped coins over 30 days. See `21-migration-separate-review.md`.

Date: 2026-12-06 (UTC). Reviewer: the code's author (Claude), in the same session that wrote it. This is not a separate review like 18 and 19: the reviewer knows what the code is meant to do and may share its blind spots.

**Scope**
- `evm/contracts/LatchDropV5.sol` (new): `LatchDrop` plus `openMigration`, `migrate`, `sweepMigration`, `isCreatorOf`, `quoteMigrate`, `migrationLeft`.
- `evm/contracts/LatchPadV5.sol`: `MigrateCfg` in `Launch`, `MAX_MIGRATE_BPS`, the check in `_checkSettings`, the curve's `tokenReserve`, `_openMigration`.
- `evm/scripts/deploy-v5.mjs` (deploys `LatchDropV5` with the Hub, reads `hub()` back), `evm/package.json` (`openMigration` added to the ports allow list).
- Site: `app/js/chain.js` (`oldCoinInfo`, `migrationQuote`, `migrateIn`, the migration in a coin's extras), `app/js/pages/launch.js`, `app/js/pages/coin.js`, `app/js/preflight.js`.
- Unchanged and relied on: `LatchTokenV5` (`from == drop` passes every check and every rule module; the pad may fund an exempt contract in the launch block), `LatchDrop`.

**How it was checked**
- `evm/test/v5.test.mjs`: 31 of 31 (25 earlier, 6 new) on a private hardhat chain.
- `npm run ports`: OK, 33 sites. `test/ports-check.test.mjs`: 6 of 6.
- Sizes: `LatchPadV5` 21,237 bytes, `LatchDropV5` 5,887 bytes.
- `app/js/preflight.test.mjs`: 39 of 39. The launch, coin and preflight pages bundle with esbuild.
- `evm/scripts/rehearse-v5.sh` on the private fork of mainnet with a throwaway key: passed. `deploy-v5.mjs` deployed `LatchDropV5` with the live Hub's address and every setting read back; the smoke launches (a HYPE coin with a drop claimed, a LATCH coin) and BuybackV2's 8 fork tests passed.

## Findings

### M-1 (fixed): a creator could take the set-aside through an "old coin" they control

- **What:** the contract can't tell a real old coin from one made for the purpose. A creator could deploy a token, hold all of it, and launch a 90% migration from it. They would then swap for 90% of the new supply and sell it into the curve. A token whose code lies about balances could do the same without holding anything: `migrate` pays on the old coin's own report of what reached the burn address.
- **Fix:** the old coin must be connected to the Latch Hub (`isImported`), so it trades in a pool from the real Uniswap factories or Montra's hook with HYPE in it. The contract records `creatorHeld`, the old coin the launching wallet held at launch, and the coin page shows it with the share of the old supply and the new coins it can swap for.
- **What remains:** connecting is permissionless and a pool can be shallow, so a determined creator can still build a fake old coin. A migration hands the set-aside to the old coin's holders, whoever they are; buyers must judge the old coin. The coin page names it and links it. Holdings in the creator's other wallets aren't counted.
- **Tests:** "only the old coin's creator … and only for a coin on the Hub" (NotConnected, NotCreator, BadOldCoin), and `creatorHeld` in the first migration test.

### L-1: the set-aside counts toward holder rewards' 1% line

`LatchTokenV5._circulating` leaves out the pad, the pool and the burn address, not the drop contract. Until coins are swapped for, or burned after 90 days, the 1% line for holder rewards is 1% of nearly the whole supply. The token is unchanged on purpose (changing it reopens reviews 18 and 19). Preflight says so when any stage pays holder rewards.

### L-2: the curve starts with no HYPE

Holders who swap can sell only into HYPE that buyers have paid into the curve (`quoteSell` caps at the curve's real reserve). The old coin's pool and its HYPE stay where they are; trading between the two prices is open to anyone. Preflight notes it. The opening market cap is about the starting depth ÷ the share left on the curve; the launch page shows it so the creator can match the old coin's market cap.

### Notes

- **N-1:** an old coin that refuses transfers to the burn address can't be swapped. The launch still stands; the set-aside is burned after 90 days.
- **N-2:** if the old coin's supply grows after launch, the set-aside can run out before every old coin is swapped; later swaps revert `Overdrawn`. Tested.
- **N-3:** old coins locked past the 90 days (Hub locks run up to a year) miss the window.
- **N-4:** the rate's base leaves out only the burn and zero addresses. Coins sent to other dead addresses count as circulating and lower the rate for everyone equally.
- **N-5:** a fee-taking old coin pays out on what reached the burn address. Tested.
- **N-6:** reentrancy: `migrate`, `claim`, `sweep` and `sweepMigration` share one lock. A hostile old coin can call back during `migrate`, but every path that moves coins is locked; `openMigration` only answers the coin's own pad.
- **N-7:** the runner doesn't call `sweepMigration`; anyone can.
- **N-8:** v4 coins can't migrate into anything new from their own pad (v4 is deployed and can't change). A v4 coin can be the *old* coin of a v5 migration.

## Verdict

No way found to take more than the set-aside, to pay a wallet more than its old coins' share, or to touch the holder drop's coins from a migration (or the reverse). M-1 is the design's real limit and is handled by the Hub requirement and disclosure. A separate review of this diff before `deploy-v5.mjs` runs on mainnet is recommended.
