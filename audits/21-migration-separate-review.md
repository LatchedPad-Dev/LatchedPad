# Review 21: the migration option in v5 (separate review)

Date: 2026-12-06 (UTC). Reviewer: a separate Claude agent given the code and a brief of what the feature should do. It did not see review 20 until it had written its findings. The fixes below were made by the code's author and the operator chose the fix for H-1. Nothing here is deployed yet: v5 goes live in GO-LIVE step 5.

**Scope**
- Commit 08b8c00: `evm/contracts/LatchDropV5.sol`, the migration parts of `LatchPadV5.sol`, how `LatchTokenV5` treats transfers from the drop contract, the tests and mocks.
- The reviewer read the code; it could not compile it in its checkout. The author re-checked every finding against the code and the live Hub's code before fixing it.

## Findings and what was done

### H-1 (fixed): a fake old coin with an empty pool passed the Hub check

- **What:** `LatchHub._finish` only requires that the pool has a price (`sqrtPrice != 0`). It needs no HYPE in the pool and no history, and anyone can connect any token. In one transaction, someone could deploy a token whose `owner()` is their wallet, put its whole supply in a second wallet, start an empty pool, and connect it. Then they launch a v5 coin with 90% set aside. `creatorHeld` reads 0, so the coin page looks clean. Once buyers fill the curve, the second wallet swaps for the 90% and sells it into their HYPE. Review 20 assumed the Hub guaranteed HYPE in the pool. It doesn't.
- **Fix (The operator's choice: gate plus slow release, 5 HYPE):** `LatchDropV5.canMigrate(from, who)` must return 0 for the launch to go through.
  - The old coin has been connected to the Hub for at least 7 days (`coin(from).imported`).
  - It has six hourly price snapshots (`coin(from).snaps`).
  - Its pool holds at least 5 HYPE, by the Hub's `depthHype`. That is the lowest of the depth now and at each of the six snapshots, so it can't be pumped within one transaction.
  - The launcher is its Hub steward. The `creator()`/`owner()` fallback is gone: the Hub records one of those as steward when the coin connects, and the steward can hand it on.
  - Only one migration of an old coin can be open at a time (`migratedTo`).
  - Swapped coins are released to the wallet named in the swap, linearly over 30 days (`vests`, `releasable`, `release`). So the set-aside can't be dumped into the curve at once, and buyers can see it moving.
  - When a second swap goes to a wallet that still has coins releasing, the two join. They finish at the amount-weighted average of the two end times, so a dust swap to someone else's wallet barely moves their date.
- **What remains:** someone who keeps 5 HYPE in a fake coin's pool for a week can still launch a migration from it. What the 30-day release changes is how fast they can sell: about 3% of the set-aside a day, in public. This is the same trust buyers give any creator who holds supply. The coin page shows the old coin, the rate, what has been swapped, and what the launcher's wallet held.
- **Tests:** "only the old coin's Hub steward can launch it…" (each `canMigrate` reason, the refusal, reopening after 90 days); "two swaps to one wallet join…"; the release checks in the first test.

### M-1 (not changed): the rate's base counts coins that can never migrate

The base is total supply less the burn and zero addresses. It still counts coins held by the old coin's pool, its own curve if it has one, and its contracts. Real holders therefore get a lower rate than "the share ÷ what holders hold", and what isn't swapped is burned after 90 days. The other direction is worse: taking pool or curve holdings out of the base would promise more than the set-aside can pay, and late swaps would be refused. The launch page shows the circulating figure and the rate before signing.

### L-1 (noted in preflight): market cap and stages count the set-aside

Market cap is price × supply less what the curve burned, set-aside included, and `sweepMigration` doesn't lower it. With 90% set aside, a coin opens at about 10 times the virtual depth, and its stage marks are reached with about a tenth of the HYPE. Preflight now says so (`mig-stages`) whenever a migrating coin has more than one stage. The launch page already shows the opening market cap.

### L-2 (fixed): a coin that adds to the burn address on transfer could overpay

`migrate` now pays on the smaller of what reached the burn address and what left the sender. Test: a coin that mints 10% extra to the burn address on every transfer pays on what left the sender.

### L-3 (fixed): `got * amount` could overflow for huge raw supplies

`quoteMigrate`, `migrate` and the release use `Math.mulDiv`.

### L-4 (intended): payouts pass every rule of the new coin

Releases come from the drop contract, which v5 coins exempt from every rule. A wallet can therefore hold more than the wallet cap, and a blocked address can receive coins. Once they're held, the rules bind them. The launch page says releases pass the coin's rules.

### N-1 (no change needed): the drop's own `MigrationOpened` can be faked

Any contract whose `pad()` returns itself can call `openMigration` for a token it made. The genuine `LatchDropV5` would then emit `MigrationOpened` naming a real old coin and its real steward. The site reads migrations only for coins its own pads launched, and LatchScan doesn't read migrations at all. Any future indexer must use the pad's `MigrationOpened` event, not the drop's.

### N-2 (fixed): stewardship handed on, original creator still allowed

Fixed by the steward-only rule and one open migration per old coin.

### N-3 (unchanged): no partial fill near exhaustion

A swap larger than what's left reverts (`Overdrawn`). The quote shows the amount, and a holder can swap less.

## How it was checked after the fixes

- `evm/test/v5.test.mjs`: 32 of 32 (25 earlier; 7 migration tests, 6 of them rewritten and 1 new).
- `npm run ports`: OK, 33 sites. `LatchDropV5` is 7,637 bytes.
- `app/js/preflight.test.mjs`: 39 of 39. The launch and coin pages bundle.
- `evm/scripts/rehearse-v5.sh` on the private fork of mainnet: passed (deploy, read-backs, smoke launches, BuybackV2's 8 tests).
- `evm/scripts/e2e-migrate.mjs` on that fork, against the live Hub's real record of LATCH: 29 of 29.
  - LATCH's Hub steward is its creator, and its pool held about 90 HYPE.
  - LATCH had been connected for 4 days at the fork's block, so the gate refused it. The test moves the fork's clock forward until the gate opens.
  - The swap puts the coins on their way, about half can be released at 15 days and all at 30, and a second migration of LATCH is refused while the first is open.
- The deployed Hub's `coin()` returns the struct `LatchDropV5` decodes (the same field list as in the site's Hub ABI).
