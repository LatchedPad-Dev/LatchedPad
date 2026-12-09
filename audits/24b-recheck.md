# Review 24b: recheck of the pool lock, the signer fix, and the v6 site and LatchScan (addendum)

Date: 2026-12-08 (UTC). Reviewer: the same separate Claude agent as reviews 24 and 24a, working as an attacker. It did not write this code and fixed nothing.

**Scope** (commit f0551be, parent ccde248)
- `evm/contracts/LatchTokenV6.sol`: the pool lock for VAULTS_ONLY coins (`_padOnly` and the check in `_update`), the fix for review 24a M-1. Every pad, ext, zap and drop path a vaults-only coin or a LATCH pair takes was read again against it.
- The signers, the fix for review 24 L-1: `pq/js/signer-v2.mjs` (`abandon`, `ABANDON_GRACE`), `pq/signer/signer-v2.js`, `pq/signer/hot.js`, and the new unit test.
- The site: `app/js/chain.js`, `app/js/pages/coin.js`, `app/js/pages/launch.js` and their pages, for any way a user signs a buy, sale, claim or migration with a wrong minimum or a wrong recipient. `ops/apply-v6.sh`.
- LatchScan: `scan/vaults2.mjs`, `scan/server.mjs`, `scan/market.mjs`.
- `evm/scripts/burn-latch.mjs` (its deadline), and the contract fixes of ccde248 for review 24a N-3 (LATCH pairs must charge above 0.1%) and N-7 (`burnLatch` refunds only its own leftover).
- Not reread: the runbook, `g11-scan-v6.sh`, `g5a-refresh-evm.sh`, `app/js/pages/scan.js`, and `latch-v6.mjs`'s checks for 24a N-1 and N-2.

**How it was checked**
- A line-by-line read of the diff, and of every path that moves a vaults-only coin into or out of a Uniswap pool.
- Proofs of concept: `audits/poc/24b-pool-lock.test.mjs`, 4 of 4 passing on ops-host (port 18606, a private hardhat chain). It copies the setup of `evm/test/v6.test.mjs`, the real vault v2 with LMS keys and real Uniswap v3, and adds a plain contract (compiled in the test) that swaps on and borrows from a pool directly, as any router or searcher would.
  - Run: `cp audits/poc/24b-pool-lock.test.mjs evm/test/ && cd evm && PORT=18606 node --test test/24b-pool-lock.test.mjs`.
- On the same build: the committed `evm/test/v6.test.mjs` passes 17 of 17 (port 18608), `pq/test/signer-v2.test.mjs` passes 4 of 4, and the 24a PoC's M-1 tests now fail with `NotAVault` at the vault's swap, as intended.
- The sources and build on ops-host (`/srv/v6`) matched f0551be file by file. The author's fork rehearsal was running there at the same time on other ports.
- No key file was read, and nothing was sent to mainnet.

## Summary

| ID | Severity | Where | Finding |
|---|---|---|---|
| L-1 | low | the pool lock, LatchScan charts | Anyone can push a vaults-only coin's pool price up for almost nothing, by swapping with the pad as recipient. Only the pad's hourly roll brings it back. LatchScan charts these swaps as trades. |
| N-1 | note | LatchPadV6 | Coins pushed or collected to the pad that way sit there outside its books for good. |
| N-2 | note | the pool lock | A plain wallet's position in these pools can still fill with the coin. Only the pad can collect it, so the wallet's side is lost to the pad. |
| N-3 | note | LatchHub | Hub buys and pool moves of a vaults-only coin now revert, and the Hub's price reads of these pools can be pushed. |
| N-4 | note | signers | `abandon` compares the deadline with the device's clock; the chain's block time would match the vault's own check. |
| N-5 | note | coin page, migration | A vault address typed or pasted wrongly gets the migrated coins for good; the pasted-policy path shows the address but not the policy's terms. |
| N-6 | note | `ops/apply-v6.sh` | The code hashes it writes come from the chain they are later compared with, and the verifier isn't checked against the implementation. |

The pool lock closes 24a M-1. No path was found that lets anyone other than the pad move a vaults-only coin into or out of its pool or a LATCH pair pool. No pad, ext, zap or drop path is blocked that should run. The signer fix for 24 L-1 holds, and the site sends the minimums and recipients the user saw.

## The pool lock (24a M-1): what was checked

- **Paths that must still run.** Each moves the coin between the pad and a pool, or never touches a pool:
  - the launch's `openPool`;
  - `_roll`'s curve buy, its price correction (a pool swap paying the pad, which pays the pool in the callback), its liquidity mint (the position manager pulls from the pad as payer) and its fee collect (to the pad);
  - `_chartSwap`;
  - `buyBurn` and `payout` (curve and pad only);
  - `sweepTreasury` (pad to the treasury vault);
  - the drop's `migrate`, `release`, `claimTo` and `sweepMigration` (drop to vaults or the burn address);
  - the zap's `buy`, `sell`, `keep` and `burnLatch` (pad to zap, zap to pad or burn address).
- **Tested:** the PoC's setup runs a zap buy, a keeper's roll through the zap (opening the LATCH pair's pool), a zap sale and a burn under the lock. The committed v6 tests cover launch, rolls and the rest (17 of 17).
- **Routes around the lock, all closed:**
  - A pool at another fee tier, a Uniswap v4 pool or another DEX: `canHold` refuses any address that isn't `pool` or a `latchPairPool`, so the coin can't get there.
  - A vault's SWAP_V3 in either direction, or a plain send into the pool (PoC: all refused).
  - A third party's position: its coin side must come from its payer, which isn't the pad, so it is refused. A position on the other side only can fill as the pad trades through it, but it can collect the coin only to the pad (PoC, N-2).
  - A flash loan of the coin: to anyone but the pad the transfer is refused; to the pad, repaying means paying the coin into the pool from somewhere other than the pad, which is refused (PoC: both revert).
  - A swap with the pad as recipient: allowed, and the only route open. It moves the price one way and gives the coin to the pad (L-1, N-1).
  - The pool's protocol fee: collecting it in the coin would pay the factory's owner and is refused. With the protocol fee off (the default) there is nothing to collect.
- **Cost:** `_padOnly` calls the pad (`latchV6`, `latchPairPool`) on transfers whose ends aren't the pool, pad, drop or a vault. These are views without a reentrancy guard, so they run inside the pad's own calls.

## Findings

### L-1 (low): a vaults-only coin's pool price can be pushed up for almost nothing, and only the pad brings it back

- **What:** after the lock, the only swap anyone but the pad can make on these pools pays HYPE (or the pair coin) in and sends the vaults-only coin to the pad. That raises the coin's pool price. Nobody but the pad can swap the other way. The pad corrects the price at most once an hour in `_roll`, with an input capped by the roll's budget, and a pool off the curve by more than 1% after that correction gets no new liquidity that hour.
- **PoC:** `24b L-1`. A plain contract swaps 0.00101 WHYPE into the new LATCH's pool with the pad as recipient, and LATCH's pool price rises about 23%. The pad receives 2,998 LATCH it didn't buy.
- **Who is misled:** anything that reads the pool's price.
  - LatchScan builds charts and prices from pool `Swap` events (`server.mjs` line 161, `market.mjs`). A push shows as a trade at the pushed price, so a coin can be made to look pumped for a few cents.
  - The Hub reads `slot0` for coins connected to it (N-3).
  - Trades themselves are safe: wallets and vaults buy on the curve, whose price doesn't move.
- **Suggested fix:** for vaults-only coins and LATCH pairs, LatchScan should chart the curve's `Trade` events, or count only pool `Swap` events whose `sender` is the pad. Pushes have another sender, though the pad is their recipient. The site should show the curve price for these coins.

### N-1 (note): coins pushed or collected to the pad sit there outside its books

- A swap with the pad as recipient (L-1), or a third party's collect to the pad (N-2), sends the coin to the pad without any accounting. The pad never spends it. It counts as out of circulation in the token (`_circulating` excludes the pad), so it lowers the holder-reward bar a little.
- No one can take it out, so no value is at risk. LatchScan's supply figures should treat the pad's balance above its curve reserves as stuck.

### N-2 (note): a plain wallet's position can still fill, and only the pad can collect it

- **PoC:** `24b L-1`. Alice (a plain wallet) puts 0.01 WHYPE in a range next to the pushed price. The pad's next roll sells LATCH back toward the curve price through her range, and her position owes 28,117 LATCH. Collecting to alice is refused, and so is collecting to a new vault. Collecting to the pad succeeds, and the pad keeps it.
- So a wallet that adds liquidity on the other side of these pools loses that side once the pad trades through it. A large position just in range also absorbs the pad's correction, so that roll adds no liquidity; the cost falls on whoever holds the position.
- Suggest the coin page say plainly that these pools take liquidity only from the pad, and that a position anyone else opens there loses whatever fills with the coin.

### N-3 (note): the Hub and vaults-only coins

- LatchHub's buy (it swaps on the coin's pool) and the vault's `HUB_MOVE_POOL_V3` move the coin out of its pool to someone other than the pad, so for a vaults-only coin they now revert. The Hub's `slot0` reads (`_sqrtPrice`, `depthHype`) can be pushed (L-1).
- The new LATCH is no longer meant for the Hub (G-2 is a burn). Suggest the runbook and the Hub page say that a vaults-only coin shouldn't be connected to the Hub.

### N-4 (note): `abandon` uses the device's clock

- `abandon` needs the vault's key to have changed and the device's time to be past the deadline plus 600 s. It can't make the signer reuse a leaf, because the counter stays past the index.
- If the device's clock runs more than 10 minutes fast, a signature could be dropped while it is still valid on chain. It could run then only if the vault's key changed back to this one inside that window, so the risk is remote. The page already calls the RPC; reading the latest block's time instead would match the vault's own deadline check exactly.
- Both pages compare the right values: `hot()`'s root is its third word, and the factory's `keyOf` follows ROTATE.

### N-5 (note): migration to a typed vault address, or to a pasted policy

- With a vault address, `migrateInto` checks `canHold` and the drop refuses anything else. A mistyped or substituted address that is still a vault (someone else's) gets the coins for good. Suggest the page show the vault's key id (factory `keyOf`) next to the address, and ask the holder to compare it with the one their signer shows.
- With a pasted policy, the page shows the vault address the factory gives it and asks the holder to compare it with the signer's. It doesn't spell out the policy's terms. A policy swapped by phishing (a GUARDED owner key of the attacker's, for example) would make a vault the attacker can move coins out of after its delay (review 24 N-2). Suggest showing the mode, the owner address, the delay and the bounty in words before the swap.
- Minimums and recipients were right everywhere else:
  - the zap buy buys exactly the quoted coins with the HYPE sent as its cap;
  - the zap sale floors at 99% of the quote;
  - the migration's minimum is the exact quote, and its rate is fixed;
  - `claimTo` goes to an address that passes `canHold`;
  - `release` goes to the named vault (anyone can call it).

### N-6 (note): what apply-v6.sh proves

- It checks code at every address and that the pad, zap, drop and factory name each other. Those checks are good.
- `factoryHash` and `implHash` are hashes of the code at those addresses on the same chain, so the signer's later comparison catches a changed RPC but not a wrong deployment.
- The verifier's address is checked for code only; nothing compares it with the implementation's `VERIFIER()`.
- Suggest reading `VERIFIER()` and comparing it, and comparing the verifier's runtime code (no immutables) with the build's.

## Recheck table

| ID | Status | Notes |
|---|---|---|
| 24a M-1 | fixed (f0551be) | The pool lock. PoC 24b: vault swaps and sends refused; a third party's position can collect only to the pad; flash loans revert. The 24a PoC's M-1 tests now fail with `NotAVault`. New consequences: L-1, N-1 to N-3. |
| 24 L-1 | fixed (f0551be) | `abandon` drops a pending signature only when the vault's key changed and the deadline plus 600 s has passed; the counter stays past it. Unit test 4 of 4. See N-4. |
| 24a N-3 | fixed (ccde248) | A LATCH pair's stage fee must be above 10 bps. The 24a PoC's 0.1% pair is now refused at launch. |
| 24a N-7 | fixed (ccde248) | `burnLatch` refunds only `balance - held`, so forced HYPE stays put. The 24a PoC's N-7 test now gets no revert. |
| 24a N-6 | fixed (ccde248, f0551be) | `burn-latch.mjs` burns in chunks with a minimum, and takes its deadline from the chain. Not run. |
| 24a N-1, N-2 | not reread | `latch-v6.mjs` checks, per the author. |
