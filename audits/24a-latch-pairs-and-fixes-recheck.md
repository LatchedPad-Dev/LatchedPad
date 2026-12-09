# Review 24a: new LATCH pairs on v6, burnLatch, and a recheck of the review 24 fixes (addendum)

Date: 2026-12-08 (UTC). Reviewer: the same separate Claude agent as review 24, working as an attacker. It did not write this code and fixed nothing.

**Scope**
- Commit d754997 (new LATCH pairs): LatchPadV6 (`latchV6`, `latchPairPool`, `pairable`, `sellFor`, the zap's loyalty exemption in `_sell`, `_checkSettings` on LATCH pairs), `LatchTokenV6.canHold` with `_latchHolder`, the new LatchZapV6 (`buy`, `sell`, `keep`), and the PLAN "New LATCH pairs" bullets. Where a LATCH pair's value leaves the pad (LatchPadV5Ext `roll`, `buyBurn`, `payout`, `sweepTreasury`, and `claimCreatorFees`), those paths were read too.
- Commit 4d2fa5d (fixes for review 24): LatchDrop, LatchDropV5, LatchDropV6, LatchPadV6, LatchRulesV6, `deploy-v5.mjs` and `deploy-v6.mjs` (nonce plans), `seed-buy-v6.mjs`, and the new tests in `evm/test/v6.test.mjs`.
- Commit 9dba3c4 (review 24 M-1 and decision G-2): LatchTokenV6 names LatchLocks (`LOCKS`) and leaves it out of `canHold` for vaults-only coins; `LatchZapV6.burnLatch`; deploy-v6 passing and reading back `HUB.locks`; the rehearsal's new checks.

**How it was checked**
- A line-by-line read of both commits, and of every path a LATCH pair's LATCH takes.
- Proofs of concept: `audits/poc/24a-latch-pairs.test.mjs`, 6 of 6 passing on ops-host (port 18602, a private hardhat chain). It copies the setup of `evm/test/v6.test.mjs` at 4d2fa5d unchanged: the real vault v2 signed with LMS keys, real Uniswap v3, and the mainnet deploy order with the zap at nonce +6.
  - Run: `cp audits/poc/24a-latch-pairs.test.mjs evm/test/ && cd evm && PORT=18602 node --test test/24a-latch-pairs.test.mjs`.
- Builds on ops-host (`/srv/v6/evm`), checked file by file against the commits:
  - at 4d2fa5d: the PoC's tests for M-1 and N-1 passed, and the committed `evm/test/v6.test.mjs` passed 14 of 14 (port 18604);
  - at 9dba3c4: the whole PoC passes 6 of 6, and the committed `evm/test/v6.test.mjs` passes 16 of 16 (port 18604). The PoC passes a stand-in Locks address when the token's constructor asks for one.
- No key file was read, and nothing was sent to mainnet.

## Summary

| ID | Severity | Where | Finding |
|---|---|---|---|
| M-1 | medium | any VAULTS_ONLY coin's own pool, and every LATCH pair pool (d754997) | A plain wallet's single-sided Uniswap position fills with the vaults-only coin as others trade through its range. The wallet's ECDSA key then controls those coins: it collects them to any vault or sells the position NFT. |
| N-1 | note | LatchZapV6, `LatchPadV6._sell` | The zap's own LATCH sale pays no loyalty fee, so a detour through a LATCH pair skips the new LATCH's loyalty fee. The planned launch sets that fee to 0. |
| N-2 | note | `LatchPadV6._openMigration`, `latch-v6.mjs` | `latchV6` is set once, whether or not the new LATCH can be a pair. |
| N-3 | note | LATCH pairs with a 0.1% fee | The pad never opens their pool, and anyone can create it at any price. |
| N-4 | note | LATCH pairs wallets can hold | Plain-wallet payees and referrers hold claims on LATCH fees. |
| N-5 | note | LatchZapV6 | LATCH sent to the zap stays there for good; `keep` sells the tip with no minimum. |
| N-6 | note | `LatchZapV6.burnLatch` (9dba3c4) | Nothing sets `minLatch` for the buyback burns yet; with a loose minimum a searcher sandwiches the burn. |
| N-7 | note | `LatchZapV6.burnLatch` (9dba3c4) | HYPE forced into the zap makes `burnLatch` revert until someone takes that HYPE with a zap buy. |

No way was found to set `latchV6` other than through old LATCH's steward's vaults-only migration, to mark a pool that isn't the pad's pair pool, to make the zap spend or leak LATCH, or to sell someone else's coins through `sellFor`. `burnLatch` can't leave LATCH in the zap, and its rounding can't make it revert. The review 24 fixes for H-1, M-1, M-2, L-3, N-5 and N-6 hold. L-2 is done in seed-buy-v6 (4d2fa5d) and on the signer page (e2174ef, not reviewed here). 24a M-1 below is the same class as review 24 M-1, by another route that the Locks fix doesn't reach.

## Findings

### M-1 (medium): a plain wallet's Uniswap position holds a vaults-only coin, LATCH included

- **What:** `canHold` lets a VAULTS_ONLY coin sit in its own pool, and since d754997 it lets the new LATCH sit in every LATCH pair pool. Neither the coin nor the pool knows who owns the liquidity in the pool.
  - A plain wallet mints a Uniswap v3 position in that pool that holds only the other token: WHYPE in a vaults-only coin's own pool, or a coin wallets can hold (any LATCH pair without VAULTS_ONLY) in a LATCH pair pool. It sets the range where the price will go when people pay the vaults-only coin into the pool.
  - Nothing at mint touches the vaults-only coin, so no check runs.
  - As vaults sell the coin into the pool (or buy the pair coin with LATCH), the price crosses the range and the position fills with the vaults-only coin. It also earns the pool's fees in that coin.
  - The NonfungiblePositionManager NFT is an ordinary ERC-721 held by the wallet's ECDSA key. That key decreases the liquidity and collects to any address the coin accepts, which is any vault, including a fresh vault whose LMS key it made a minute earlier. Or it sells the NFT to anyone.
- **Exploit path:** a thief who takes the wallet's ordinary key collects the coins to the thief's own vault, or sells the NFT at once. This is the theft VAULTS_ONLY is meant to prevent, by the same route as review 24 M-1 (a lock NFT). Leaving LatchLocks out of `canHold` (9dba3c4) closes that route and leaves this one open; the PoC passes at 9dba3c4.
- **PoC:** `24a M-1` (two tests).
  - In a 1% LATCH pair pool, alice (a plain wallet) puts 5M of the pair coin above the price. A vault swaps 20M LATCH into the pool, and her position then owes 5,406 LATCH. Alice hands the NFT to bob, another plain wallet. Collecting to bob is refused, and collecting to a new vault delivers the 5,406 LATCH there.
  - In the new LATCH's own pool (LATCH/WHYPE), alice puts 1 WHYPE below the price. A vault sells 20M LATCH into the pool, and her position owes 3,434,213 LATCH, which the next holder of the NFT collects to a vault.
- **How much:** whatever is traded through the chosen ranges, with no cap. It needs the holder's own choice to provide liquidity; the site's flows don't create positions.
- **Suggested fix:** no check in the coin can see this, since the position's other side never touches the coin and its exit goes from the pool to a vault, which `canHold` accepts. The options:
  - A pool that only the pad (or vault-owned positions) can add liquidity to, for example a Uniswap v4 pool whose hook refuses other liquidity providers. That is a larger change than this release.
  - Narrow the claim. PLAN 3.8, the site and the launch page should say that coins in a Uniswap position answer to whoever holds the position NFT, which can be an ordinary key. LatchScan can show how much of a vaults-only coin sits in its pools beyond the pad's own position.
  - LATCH pairs make the gap wider: any coin paired with LATCH that wallets can hold is a way for a plain wallet to end up with a claim on LATCH. If the operator wants every LATCH claim behind a hash-based key, LATCH pairs would have to be vaults-only too.
  - Refusing LATCH transfers out of a pair pool unless the recipient is a vault or the pad (the author's option b) doesn't help: in the PoC the NFT's holder already collects to a vault. The pool pays a vault either way; what the coin can't see is who owns the position.
  - Recommendation: state the exception now (PLAN 3.8, the site, the launch page and LatchScan), since the PoC shows the claim "every holder's coins sit in a vault" is untrue for LP positions, and keep the hook-restricted pool as later work.

### N-1 (note): the zap's LATCH sale pays no loyalty fee

- `_sell` charges no loyalty fee when the seller is the zap (`loyal = seller == zap ? 0 : ...`). The zap sells only LATCH it received in the same transaction, but the person behind that LATCH can be a vault that just bought it.
- **Path:** a vault inside the new LATCH's loyalty window buys a LATCH pair with its LATCH (the pair has no loyalty fee by design), sends the pair coin to a plain wallet, and the wallet sells it through `LatchZapV6.sell`. The cost is the pair's fee twice; the saving is the loyalty fee, up to 5%. That fee would have gone to LATCH's holder rewards.
- **PoC:** `24a N-1`, with a 5% loyalty fee for 7 days and a 0.1% pair. Selling 1M LATCH directly would pay 0.7980 HYPE (loyalty fee 0.0424). The detour pays 0.8371 HYPE.
- **Why only a note:** `latch-v6-launch.json` and `latch-v6.mjs` launch the new LATCH with `loyaltyBps: 0`. If a loyalty fee is ever wanted, this detour makes it optional. `latch-v6.mjs` could refuse a nonzero loyalty fee so the setting stays honest.

### N-2 (note): `latchV6` is set once, with no check that LATCH can be a pair

- `_openMigration` sets `latchV6` on old LATCH's steward's vaults-only migration, whatever the new coin's other settings are. `pairable(latchV6)` is false if that coin has any rule (`ruleCount() != 0`) or a flag in UNSAFE_PAIR_RULES. In that case LATCH pairs are off on this pad for good, and the migration slot is taken for the window.
- Today `latch-v6.mjs` passes `rules: []` and only the VAULTS_ONLY flag, so `pairable` is true (the committed test checks it). The script doesn't read `latchV6()` or `pairable` back after the launch. Suggest it check both before sending (same settings) and after (read-back), as deploy-v6 does for its settings.

### N-3 (note): a 0.1% LATCH pair never gets the pad's pool

- At the minimum fee (10 bps), Latch's 0.1% cut takes the whole fee, so the Snowball pot never fills. A LATCH pair's launch fee goes to the treasury, and PLAN says its pool opens at a roll, so the pool never opens. The PoC's 0.1% pair has no pool at launch and none after trading.
- Its `latchPairPool` address is still marked. Anyone can create and initialize that pool at any price, and the M-1 route then works there with no pad liquidity.
- This is v5's behaviour for any pair other than HYPE at 0.1%. Suggest the launch page say so for LATCH pairs, or that `_checkSettings` require more than 0.1% for them.

### N-4 (note): plain-wallet payees and referrers hold claims on LATCH

- A LATCH pair that wallets can hold may name plain wallets as fee seats, and any address can be a referrer when `refBps` is set (review 24 N-3). Their `creatorOwed` is in LATCH. Their ordinary keys call `claimCreatorFees(latch, vault)`, so a thief with one of those keys takes the fees to their own vault.
- Fee income only, and the launcher chooses it. Same class as M-1. Suggest the launch page recommend a vault v2 as fee seat for LATCH pairs.

### N-5 (note): the zap's stray LATCH and its keeper tips

- `canHold` lets anyone with LATCH (any vault) send it to the zap, where it stays for good: every zap function spends only the LATCH it received in that call. Only the sender loses. The site's vault pages should not offer the zap as a send target.
- `keep` sells the LATCH tip with `minOut` 0 and deadline `block.timestamp`, so a searcher can sandwich it. This costs only the keeper's own 0.5% tip.
- `buy` refunds the zap's whole HYPE balance. HYPE forced into the zap (by `selfdestruct`) goes to the next buyer, which is harmless.

### N-6 (note): nothing sets `burnLatch`'s minimum yet, and a loose one is sandwiched

- `burnLatch(minLatch, deadline)` buys on LATCH's curve, which any vault can trade ahead of. Its only guard is `minLatch`, chosen by the caller. The runbook (G-2 d) describes the guard, but no script or page computes it; the rehearsal passes the exact quote.
- **PoC:** `24a N-6`. A searcher's vault buys 5M LATCH ahead of a 5 HYPE burn. With the exact quote as minimum, the burn reverts (`Slippage`). With `minLatch` 0, it burns 4,567,695 LATCH where 5,396,015 were quoted (15.35% less), and the searcher's sale right after nets 0.72 HYPE on 4.60 HYPE, at the planned settings (1% fee, no loyalty fee).
- The exact quote can be griefed by any small buy ahead of it, which costs the griefer the curve's fee each time. Suggest a small script that quotes `tokensForQuote` and sets `minLatch` to the quote less a stated tolerance (for example 0.5%), splits large amounts into burns small against the curve's depth, and logs each burn. The site, if it offers the burn, should do the same.

### N-7 (note): HYPE forced into the zap blocks `burnLatch` until a zap buy takes it

- `burnLatch` refunds the zap's whole HYPE balance and then emits `msg.value - back`. HYPE sent to the zap without a call (a `selfdestruct`, which `receive` can't refuse) makes `back` larger than `msg.value`, and the subtraction reverts with a panic. `buy` handles the same case with `msg.value > back ? ... : 0`.
- **PoC:** `24a N-7`. With 10 HYPE forced into the zap, `burnLatch` reverts (Panic). The next `zap.buy` caller receives the 10 HYPE, and `burnLatch` works again.
- The griefer gives the HYPE away to the next zap buyer, so this is cheap to undo and costly to repeat. Suggest the same guard as `buy`, or refunding `address(this).balance` only up to `msg.value` and leaving the rest.

## Answers to the author's questions

- **Can anything other than old LATCH's steward's vaults-only migration set `latchV6`?** No. It is written only in `_openMigration`, and only when `m.from == latch` (the pad's immutable old LATCH), `latchV6` is unset and the launch is VAULTS_ONLY. `_openMigration` runs only inside `launch`, and the drop's `openMigration` (now pad-only, H-1) checks the launcher is old LATCH's steward through the Hub. It is set once and can't change.
- **Can a pool that isn't a pad pair pool get into `latchPairPool`?** No. It is written only in `launch`, for `quote == latchV6`, as `poolFor(token, quote)`: the canonical factory's CREATE2 address at the 1% tier. Other tiers and other DEXes stay out, and LATCH can't be sent there. Anyone can deploy that one address early (N-3); it is still that pair's pool.
- **Can the zap hold or leak LATCH, or sell someone else's coins?**
  - `buy` requires the zap's LATCH balance to end where it started, `sell` sells exactly the LATCH its `sellFor` produced, and `keep` sells exactly the tip. LATCH held before a call is never spent (N-5).
  - `sellFor` is zap-only, and LatchZapV6 always passes `msg.sender` as the seller, so `padPull` takes only the caller's own coins. `buyFor`/`buyForRef` let the zap name any `to`; LatchZapV6 names only itself (the LATCH leg) and `msg.sender` (the coin leg).
  - Reentrancy: the pad's functions are `nonReentrant`, the zap has its own lock, and HYPE goes out last.
  - A vaults-only coin bought through the zap is sent to the caller, a plain wallet, so it fails and the whole transaction reverts. The zap test covers this (`BadCoin` for a coin not paired with LATCH).
- **Can `keep()` be abused?** It runs the same `roll`, `buyBurn` and `payout` anyone can call directly, with the same timers, and pays the caller only the LATCH that arrived during the call. The only cost is the keeper's own unprotected tip sale (N-5).
- **burnLatch: sandwiching around `minLatch`, and can the zap be left holding LATCH?** See N-6 for the sandwich. The zap can't be left holding LATCH: `buyFor` delivers exactly `out` (the pad's `_buy` sends `tokensOut`), the zap checks the balance grew by exactly `out` and transfers `out` to the burn address, which `canHold` accepts (exempt, and LOCKS is the only exempt address refused). Rounding can't make it revert: `cost = q·BPS/(BPS+fee)` rounded down, and `quoteBuy(tokensForQuote(q))` then costs at most that cost plus its fee, which is at most `q`. Only forced HYPE makes it revert (N-7). The burn address counts outside the circulating supply, so burned LATCH lowers the holder-reward bar as `padBurn` would.
- **Does a LATCH pair's ext path send LATCH where `canHold` refuses?**
  - `roll`: the LATCH goes into the pair's pool through the position manager (a `latchPairPool`), and collected pool fees go to the pad. The tip is a hard send to the caller: a plain wallet's direct call reverts (by design), the zap and vaults succeed.
  - `buyBurn`: the LATCH stays in the pad and buys the coin; the tip works as in `roll`.
  - `payout`: on a LATCH pair wallets can hold, `rewardPot` is always 0 (rewards and loyalty fee are refused at launch), so `payout` returns before any send. On a vaults-only LATCH pair the holders are vaults; pools, the zap and other contracts are excluded from rewards by `_excluded`.
  - `sweepTreasury(latch)`: the treasury is `V5.treasury`, which deploy-v5 requires to be a v1 vault, so it can hold LATCH. The test chain uses a plain-address treasury, so no test covers this sweep. The fork rehearsal should run `sweepTreasury(latchV6)` once after LATCH-pair trades.
  - `claimCreatorFees`: the caller chooses `to` (N-4).

## Recheck of the review 24 fixes (4d2fa5d)

| 24 ID | Status | Notes |
|---|---|---|
| H-1 | fixed | LatchDropV5 and LatchDropV6 take `pad` as an immutable. `open` and `openMigration` require `msg.sender == pad`, and `openMigration` also requires `token.pad() == pad`. deploy-v5 predicts the pad at nonce +4 and deploy-v6 at nonce +5, deploys the drop before it, and reads `pad()` back. Each deploy stops if a contract lands anywhere but its predicted address, so the pad can only be where the drop expects it. The committed test `audits/24 H-1` passes. If a deploy stops between the drop and the pad, the drop names an address only that key at that nonce can fill, so the drop is redeployed (review 24 N-8). |
| M-2 | fixed | RuleWalletsOnlyV6 (nonce +3) has both clone hashes and the token's wallet test. deploy-v6 swaps it into v6's library at WalletsOnly's index and records `rulesV6` in the v6 deployment file. Launches name rules by index, so nothing else moves. The site must take v6's rule addresses from the v6 record, since its WalletsOnly differs from v5's. No refusal of VAULTS_ONLY + WalletsOnly was added, and none is needed now: the committed test buys both with a vault v2. |
| L-2 | fixed in the script; page change not reviewed | `seed-buy-v6.mjs` reads `committed()` and stops. The signer page's warning landed in e2174ef, after this review's scope. |
| L-3 | fixed | `migrateIntoNewVault` reads `vaultAddress(P)` and deploys only if no code is there. Only the factory's CREATE2 for `P` can put code at that address, so a vault already there is the right one. Tested. |
| N-5 | fixed | `migrate` and `claimTo` refuse the drop and the pad as targets. Tested. |
| N-6 | fixed | Fee seats of a vaults-only launch must pass `isVault` on the drop's vault factory (an immutable of the drop, which is an immutable of the pad). Tested. |
| M-1 | fixed (9dba3c4) | LatchTokenV6 names LOCKS as an immutable and `canHold` refuses it for vaults-only coins, so every transfer into Locks reverts (`_update` checks `canHold(to)`). Locks stays exempt for other coins. deploy-v6 passes `HUB.locks`, the same address as in the pad's exempt list, and reads `LOCKS` back. Tested (16 of 16). 24a M-1 shows the same exposure through Uniswap positions. |
| L-1, N-1 to N-4, N-7 to N-9 | unchanged | As the author stated. |

The PoC of review 24 (`audits/poc/24-fake-migration.test.mjs`) is a record of the code before the fixes. Its setup deploys the drops with the old constructor arguments, so it no longer runs against 4d2fa5d. The fixed behaviour is covered by the `audits/24 ...` tests in `evm/test/v6.test.mjs` (16 of 16 on ops-host at 9dba3c4).
