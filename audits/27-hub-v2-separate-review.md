# Review 27: Hub v2 (separate review)

Date: 2026-12-09 (UTC). Reviewer: a separate Claude agent, working as an attacker. It did not write this code, and it wrote its findings down before reading the author's review (audits/26). It fixed nothing: the author fixes the findings.

**Scope** (commit b951c0c)
- `evm/contracts/LatchHubV2.sol`, `LatchLocksV2.sol`, `LatchAlliancesV2.sol`, read against the first Hub (`LatchHub`, `LatchLocks`, `LatchAlliances`), `LatchPadV6`, `LatchPadV5Base`, `LatchTokenV6`, `LatchTokenV5`, `LatchZapV6`, the rule library and audits/25.
- `pq/contracts/v2/LatchPQVaultV2.sol`: kind 31 HUB_REDEEM and the HUB, LOCKS and ALLIANCES wiring.
- `evm/scripts/deploy-v6.mjs`, `scan/latcher.mjs` (`hub2()` and the zap `keep` path), `app/js/hub.js`, `app/js/pages/connect.js`, `ops/apply-v6.sh`, `ops/golive/g8a-stage-v6.sh`, `g11-scan-v6.sh`, `g12-latchers.sh`.

**How it was checked**
- A line-by-line read of every path that moves HYPE or a coin in and out of the three contracts, and of every price the Hub records or reads.
- Proofs of concept: `audits/poc/27-hubv2-poc.test.mjs`, 4 of 4 passing on ops-host (port 18727, a private hardhat chain the test starts and stops itself). It uses the setup of `evm/test/hubv2.test.mjs` unchanged: real Uniswap v3, the real v6 launcher and vault v2, and the mainnet deploy order. The code on ops-host (`/srv/hubv2`) matched the reviewed commit, file by file (sha256 of the four contracts), and its builds were newer than the sources.
  - Run: `cp audits/poc/27-hubv2-poc.test.mjs evm/test/ && cd evm && PORT=18727 node --test test/27-hubv2-poc.test.mjs`.
- No key file was read, and nothing was sent to mainnet.

## Summary

| ID | Severity | Where | Finding |
|---|---|---|---|
| M-1 | medium | LatchHubV2 `buyFor` with a vaults-only coin | Anyone can buy a vaults-only coin through the Hub past its wallet cap, max-tx and lots, without its buy rules (holder gate, FOMO buys, anti-bundle, red light, Latch-only) and without starting its loyalty clock or sell cooldown. |
| M-2 | medium | Hub v2 with v4 and v5 coins | v4 and v5 coins exempt the first Hub's contracts, not Hub v2's, yet Hub v2 connects them (the Latcher connects every v5 coin by itself). For coins with common rules, every buyback reverts and the buyback pot is stuck for good; locks can't be opened, or can't be withdrawn after a floor settlement. |
| M-3 | medium | `connectV3`, `connectV4`, `movePoolV3`, `movePoolV4` | A Latch coin's creator can still pick its market: connect first with a pool they control, or move to one after 7 days by adding liquidity for the one move transaction. Buybacks and alliance buys then pay the creator's price. |
| L-1 | low | `_snapPrice` for curve coins (and v4 pools) | A curve coin's snapshot can be walked 10% an hour by trading one block before the poke. Walking it down stops the coin's buybacks and alliance buys; a v4 pool can be walked in one transaction. |
| L-2 | low | Latcher and the connect page | The Latcher connects v5 coins that are already on the first Hub to Hub v2, and the page then opens them on Hub v2 only, hiding the first Hub's floor, locks and loans for that coin. |
| L-3 | low | `scan/latcher.mjs` `zapFor` | The zap lookup caches the pad's `latchV6` for the life of the process, including a zero or a failed read, so coins paired with the new LATCH later run their routines straight on the pad, where the tip is refused. |
| L-4 | low | `_burnOrHold` | Coins the Hub bought but couldn't burn stay in the Hub for good, counted as floor supply. |

The notes (N-1 to N-9) follow the findings.

**What holds.** I found no way to take HYPE out of the Hub, Locks or Alliances beyond what their accounting allows, and no way to read a price through reentry. In detail:
- **Reentrancy:** every function of the Hub that moves value is `nonReentrant`, and the price views are `settled`, so a token hook can't read a half-done state. `uniswapV3SwapCallback` pays only the pool of the swap in progress, and `unlockCallback` only runs for the PoolManager while the Hub is locked; a token can't steer either (a call to `manager.unlock` from a token calls the token back, not the Hub). Locks and Alliances keep their own locks.
- **HYPE accounting:** the Hub's balance is the sum of floors and buyback pots plus dust. `receive()` accepts HYPE only from WHYPE (unwrapping leftovers), the PoolManager and the v6 pad, and the pad never refunds the Hub, since the Hub sends exactly `cost + fee`. `buyback` keeps `spent × 1.005 ≤ amount`, so the tip never overdraws the pot. `buyFor` refunds `msg.value − spent`. Floors and pots are per token: a creator-connected token that lies about its balances or supply can only reach its own floor and pot.
- **Rising Floor:** `redeem` reads the floor supply before the burn and pays `(floor + lent) × got / supply`, rounding down, and never more than the cash floor. A floor loan is at most half the locked coins' floor value and half the floor in total; settling an unpaid loan burns `debt / floorPrice` coins (rounded up), which leaves the floor per token where it was. Borrowing can't beat redeeming. The floor price only rises (deposits, burns) or closes (supply grew).
- **Prices:** `_twap` finds the oldest observation correctly (falling back to slot 0 before the ring wraps), rounds negative ticks down like Uniswap, and `_sqrtAtTick` is Uniswap's TickMath. A swap in the snapshot's block weighs nothing. Moving a v3 pool's 30-minute average needs the price held for most of the window. `_fromSqrt` and `_depth` read the right side of each pool (v4: HYPE is currency0; v3: by address order), and the v4 slots (pools mapping at 6, liquidity at +3) are the PoolManager's.
- **Buys:** the 0.5% square-root limit (pools) and 0.5% of depth (curve) cap each buy at about a 1% move. The 90% min-out reverts the whole buy, so a pool that keeps the HYPE, or a sniper fee, spends nothing.
- **Locks v2 holding rule:** a vaults-only coin's position can be minted, moved and bought only to an address its `canHold` accepts, and it can't be listed. Of the addresses `canHold` accepts beside vaults (the pad, the pool, the drop, the burn address, the three Hub v2 contracts), none can move an NFT on, so a position sent there is lost to its sender and reaches no wallet. The first LatchLocks stays refused (`LOCKS` in the token implementation).
- **Vault v2 kind 31:** it approves exactly `amount` to the Hub, redeems, and resets the approval; the HYPE comes back to the vault. Like the other value-moving kinds it waits for the delay on the ECDSA path, runs at once from the cold key (queued under COMMITTED), and is refused to the hot key.
- **Deploy script:** the nonce is checked before every deploy, every address lands where predicted or the run stops, and the Hub v2 trio, vault v2 implementation, pad and zap are read back field by field, including the pad's exempt list `[Hub v2, Locks v2, Alliances v2, drop]`.

## Findings

### M-1 (medium): `buyFor` delivers a vaults-only coin past its rules

- **Where:** `LatchHubV2.buyFor` (LatchHubV2.sol:400-406) and the curve branch of `_buy` (418-420); `LatchTokenV6._check` (the exempt return at line 379 comes before max-tx, lots and the wallet cap) and `_kind` (a transfer from an exempt contract is RECEIVE).
- **What:** for a vaults-only coin (kind 3), `buyFor` buys on the curve for the Hub and then transfers the coins to `to`. Both legs involve an exempt contract:
  - pad → Hub: `exempt[to]` and the pad is a venue, so `_kind` is 0 and `_check` returns before the per-wallet rules;
  - Hub → `to`: `exempt[from]`, so `_check` again returns before max-tx, lots and the wallet cap, and `_kind` is RECEIVE. The buy-side modules (RuleFomoBuys, RuleAntiBundle, RuleHolderGated, RuleRedLight, RuleLatchOnly) only act on BUY, and RuleSellCooldown only records BUY.
  - The pad records `lastBuyAt` for the Hub, not for `to`, so the loyalty fee never applies to the buyer.
  Only `canHold`, the time rules (opening time, lock-up, hours, weekdays) and the blocklist/allowlist/no-dust style modules that read RECEIVE still apply.
- **Limits:** the Hub must have three hourly prices, and the curve must trade within 3% above their median. Each call spends at most 0.5% of the curve's depth, but `buyFor` has no interval: a caller repeats it until the price leaves the band (about three calls), and again whenever the price comes back.
- **Exploit path** (PoC "27-1", passing): a vaults-only coin with max-tx and wallet cap of 1M (0.1% of supply) and a 5% loyalty fee. A vault's direct buy of 2M reverts with `OverMaxTx`. Three `buyFor` calls of 1 HYPE each put 14.7M coins in the same vault. A direct buyer's `loyaltyFee` is positive; the Hub buyer's is 0, and the vault sells at once.
- **Impact:** the rules a creator set at launch, which the site presents as kept for good, can be skipped by anyone for a vaults-only coin once it is connected (the Latcher connects every one). The coins still end in a vault, so VAULTS_ONLY itself holds.
- **Suggested fix:** for a kind 3 coin, let `buyFor` deliver only to `address(this)` or to `alliances` (the one user the comment names), or have the Hub ask the coin first: refuse unless `wouldRefuse(pad, to, got) == 0 && wouldRefuseRule(pad, to, got) == 0`, which judge the transfer as a direct buy from the curve. The first is simpler and also keeps the loyalty clock honest.

### M-2 (medium): Hub v2 connects v4 and v5 coins, which don't exempt it

- **Where:** `LatchHubV2.connect` (LatchHubV2.sol:190-204) accepts `padV4` and `padV5`; the v4 and v5 coins' exempt lists were fixed at their launch as `[first Hub, first Locks, first Alliances, drop]` (`deployments/99901-v4.json`, `deploy-v5.mjs:79`). The Latcher connects every v5 coin (`scan/latcher.mjs:217-227`, `routines: true` for v5 at line 119), and the connect page sends any Latch coin to Hub v2 (`connect.js:64`).
- **What:** for these coins, Hub v2, Locks v2 and Alliances v2 are ordinary contracts:
  - **Buybacks:** the pool paying the Hub is a BUY by a contract. RuleWalletsOnly refuses it, RuleLatchOnly refuses it (a BUY must come from the pad), the holder gate, FOMO, anti-bundle and red light can refuse it, and max-tx, lots (a buyback is almost never a whole number of lots) and the wallet cap apply. A refused buyback reverts every hour, and HYPE in `buybackPot` has no other way out. Deposits' buyback share, the alliance share of a coin in no alliance, `fundFloor` while the floor is closed and an alliance member leaving all add to that pot.
  - **Burns:** during a lock-up, the Hub's transfer to the burn address is refused (`!(exempt[from] && to == DEAD)`), so bought coins stay in the Hub (L-4).
  - **Locks v2:** `lock` is a SELL from a wallet to a contract: RuleVenueLock, RuleWalletsOnly and RuleLatchOnly refuse it; the sell cooldown and daily sell cap count it. `withdraw` is a BUY from a contract to a wallet, with the wallet cap, max-tx and buy modules. With lots, a floor settlement burns `debt / floorPrice` coins, which is not a whole number of lots, and the rest of the lock can then never be withdrawn (`withdraw` sends all of it in one transfer); its rewards stay with it.
  - **Alliances v2:** a member whose buy is refused sits out every hour, and its share of the treasury waits until it leaves, then goes to the stuck pot.
- **Exploit path** (PoC "27-2", passing): a coin with RuleWalletsOnly is connected to two Hub v2 instances: the one its exempt list names, and a second one it doesn't (standing for Hub v2 as a v4 or v5 coin sees it). After three snapshots and a 1 HYPE deposit to each pot, the first buyback burns coins; the second reverts with the pool's `TF` (the token refused the transfer; `wouldRefuseRule(pool, hubB, …)` returns 1), and its 1 HYPE stays in the pot with no function that spends it.
- **Impact:** for v4 and v5 coins with any of these rules, HYPE deposited to buybacks is lost for good, and lockers can be trapped. No attacker is needed: the Latcher and the site do the connecting.
- **Suggested fix:** in `connect`, require that the coin exempts all three Hub v2 contracts: `exempt(address(this)) && exempt(locks) && exempt(alliances)` (v4, v5 and v6 coins all have the public `exempt` mapping). That admits v6 coins and keeps v4 and v5 coins on the first Hub. The Latcher and the connect page should follow the same test. If v4 and v5 coins must reach Hub v2, they need another path that doesn't depend on exemptions, which these coins can't gain.

### M-3 (medium): a Latch coin's creator can still pick its market

- **Where:** `connectV3` and `connectV4` (LatchHubV2.sol:208-222) with `_creatorOnly` (240-244); `movePoolV3`/`movePoolV4` (227-238) with `_movable` and `_afterMove` (265-281).
- **What:** the contract's own description says a coin launched on Latch's v4, v5 or v6 launcher is connected with its own launch pool and "nobody picks a pool for it". But `_creatorOnly` refuses only vaults-only v6 coins, so:
  - **At connection:** the creator of any other Latch coin can call `connectV3` (or `connectV4`) first, with a WHYPE pool they made and fund. The first snapshot is not clamped, so the Hub records whatever that pool shows once it has five minutes of history.
  - **Later:** after 7 days the steward can move the coin with `movePoolV3`/`movePoolV4`. "Deeper" is `_depth` read in the move transaction, which the steward can meet by adding liquidity to the new pool just for that transaction and removing it right after. The 5% band against the median is met by opening the new pool at the current price. Once in a pool nobody else trades, the steward can hold its price for each 30-minute window at little cost and walk the median up 10% an hour; moving to a v4 pool makes every snapshot a spot read (L-1).
  The buyback band and the 90% min-out both follow the median, so they protect nothing against a market the steward controls.
- **Exploit path** (PoC "27-3", passing): a plain v6 coin; its creator opens a 0.3% WHYPE pool at ten times the launch pool's price with a full-range position, and connects it. `connect` now reverts with `AlreadyImported`. After three hourly snapshots the median is 3.0e-7 HYPE per coin while the launcher sells at 3.1e-8. A 4 HYPE deposit's first buyback pays 3.03e-7 per coin, ten times the coin's price, into the creator's position. Each hour another quarter of the pot goes the same way.
- **Impact:** a creator (or whoever they hand stewardship to) can take most of the buyback pot and the alliance buys of their coin. The connect page no longer warns about a thinner pool on Hub v2 (`poolNote` runs only for the first Hub, connect.js:130).
- **Suggested fix:**
  - In `connectV3`/`connectV4`, refuse a token whose `pad()` is `padV4`, `padV5` or `padV6` and which that pad knows with WHYPE as its quote; those must use `connect`. A coin paired with something else (LATCH) can keep the creator path, and the page should say the creator chose its pool.
  - For moves: either refuse moves for coins of Latch's launchers, or make the depth test hold over time, for example a `proposeMove` that records the new pool, and a `confirmMove` at least a day later that takes the smaller of the two depth reads (and the depths seen at the snapshots in between). Refusing moves to v4 pools would also keep spot snapshots out of the picture.

### L-1 (low): a curve coin's snapshot can be walked 10% an hour

- **Where:** `_snapPrice` (LatchHubV2.sol:533-540), `_snap` (600-618), `_inBand` (372-375).
- **What:** a curve coin's snapshot is refused only in a second the curve traded. A curve doesn't drift back the way a pool is arbitraged, so a holder sells in block N, pokes in block N+1 (the curve didn't trade in it), and buys back. The cost is two curve fees on the trade. Each hour moves the snapshot by the full 10%, and four such hours move the lower median.
  - **Down:** buybacks need the price within 3% above the median, and the min-out compares with the median, so a median below the price stops every buyback, every `buyFor` (it refunds) and so every alliance run for the coin. It recovers only at 10% an hour after the walking stops.
  - **Up:** the band and the min-out loosen. A sandwich of a buyback is limited by the 0.5%-of-depth cap and costs the attacker fees on the pump, so it pays only on curves with low fees; I did not find it profitable at the 1% fee.
  - **v4 pools (kind 2):** the snapshot is the spot price, so the walk takes one transaction (swap, poke, swap back), which is audits/25 point 1 as it stood. It now reaches only buybacks and alliance buys, since Hub v2 lends only from the floor.
- **Exploit path** (PoC "27-4", passing): a vault holding 200M of a vaults-only coin sells 100M, pokes in the next block, and buys back, once an hour for four hours. The median falls from 4.69e-8 to 3.80e-8 (19%) while the price returns to 4.69e-8. Buybacks are out of band (`buyback` reverts `TooSoon`) and `buyFor` refunds everything. The vault spent 0.33 HYPE in fees.
- **Impact:** a cheap way to pause a coin's buybacks and alliance buys for hours; HYPE waits, nothing is lost. Upward, weaker buy protection.
- **Suggested fix:** for curve coins, refuse a snapshot unless the curve hasn't traded for some minutes (for example `lastTradeTime + 10 minutes < now`). The walker then has to leave the price off for that long, open to anyone who wants the coin cheaper, and buys back at whatever price others leave. Halving the clamp for downward moves would also slow a walk down without slowing honest rises. For v4 pools, consider refusing connections and moves to v4 until a time-weighted source exists.

### L-2 (low): first-Hub coins vanish from their page once the Latcher connects them to Hub v2

- **Where:** `scan/latcher.mjs` `hub2()` (217-227) connects every v5 and v6 coin; `app/js/hub.js` `hubOf` (35-40) prefers Hub v2; `connect.js:49` lists both Hubs.
- **What:** a v5 coin already on the first Hub (with its floor, locks, lender pool and loans there) is connected to Hub v2 by its Latcher on the first pass. From then on, `connect.html?t=<coin>` opens it on Hub v2. The first Hub's floor, the holders' locks and loans, and the lender pool for that coin no longer appear on its page, and the index shows the coin twice, with both links going to Hub v2. Funds stay on chain, but lockers and floor holders on the first Hub lose the page they use to withdraw and redeem. With M-2, the coin's new Hub v2 vault also can't buy back.
- **Suggested fix:** the Latcher should not connect a coin that is already on the first Hub (and, with M-2, no v4 or v5 coin at all). The page should open the Hub the link names (`&hub=`) and show the other Hub's positions when a coin is on both.

### L-3 (low): the Latcher caches the zap lookup for good

- **Where:** `scan/latcher.mjs` `zapFor` (185-193).
- **What:** the first call for the v6 pad stores `[latchV6, zap]` for the life of the process. Before the new LATCH moves (deploy-v6 checks `latchV6` is zero), that is `[0, 0]`, and a failed read is also stored as `[0, 0]`. Afterwards, coins paired with the new LATCH get `zap = null` and their roll, buy-and-burn and payout go straight to the pad, which pays the LATCH tip to the gas wallet, a plain wallet the coin refuses. The simulation fails, so no gas is lost, but those routines don't run until the service restarts.
- **Suggested fix:** don't cache a zero or failed answer; re-read `latchV6` each pass until it is set.

### L-4 (low): coins the Hub couldn't burn stay for good

- **Where:** `_burnOrHold` (LatchHubV2.sol:408-413).
- **What:** when the burn transfer fails (a lock-up or trading hours on a coin that doesn't exempt the Hub, see M-2, or any outside token with transfer rules), the coins are added to `held` and nothing ever retries. They count as floor supply, so the floor per token is lower than it would be after the burn.
- **Suggested fix:** a `burnHeld(token)` anyone can call, which tries the transfer to the burn address again and moves `held` to `burned`.

## Notes

- **N-1: the vault v2 build isn't checked for freshness.** deploy-v6 stops if `evm/build` is older than `evm/contracts`, but not if `pq/build` is older than `pq/contracts/v2`. Kind 31 was added in this commit. g8a compiles both from the archive, so the staged run is safe; a run from an older working tree would deploy a vault v2 without HUB_REDEEM, and its clone hash is then fixed in every v6 coin. Compare the vault implementation's runtime code with the build (apply-v6 does this for the verifier only), or apply the same mtime check to `pq/`.
- **N-2: apply-v6 checks less of Hub v2 than deploy-v6.** It checks `locks`, `alliances` and `padV6`, but not `whype`, `v3Factory`, `manager`, `trustedHook`, `padV4`, `padV5`, nor the pad's `exemptList`. deploy-v6 checks them at deploy time; apply-v6 is the independent check afterwards and could repeat them.
- **N-3: a partial deploy leaves a live Hub v2 trio.** If deploy-v6 stops after the first three deploys, the trio stays on mainnet with `padV6` naming the key's address at the old nonce + 8. On a re-run that address becomes whatever lands there (the LatchTokenV6 implementation, if the run stopped right after the trio). Nothing points users at the stale Hub unless it is published. As with review 24 N-8, the run log should mark it "do not use".
- **N-4: a vault EXIT fails whole on a vaults-only coin or its lock.** EXIT to a plain wallet reverts if its token list names a vaults-only coin or its lock list names a Locks v2 position of one. Under COMMITTED that costs 30 days. The cold page's EXIT form should say so, or leave them out.
- **N-5: locks move coins wallet to wallet.** For a v6 coin wallets can hold, Locks v2 is exempt: lock from one wallet, send the NFT to another, withdraw there after 7 days. The transfer from Locks is RECEIVE, so the wallet cap, max-tx and MOVE rules don't apply. The first Locks did the same for v5 coins; it is by design, but the coin page could say that locks skip transfer rules.
- **N-6: statistics.** `boughtHype` and `boughtTokens` count third-party `buyFor` buys along with buybacks, so the vault's "bought back" figure includes buys for others.
- **N-7: `_holdable` and odd tokens.** Locks v2 treats a token without `canHold` as holdable, but a token whose fallback returns a zero word (rare) makes every position of it impossible to move or list. Only that token's own lockers are affected.
- **N-8: the "Launched on Latch" label.** `latchCoin` in hub.js trusts the token's `pad()`. A fake token returning a Latch pad is shown as a Latch coin that "connects with its own launch pool"; `connect` then reverts, so nothing is connected. Asking the pad's `curves(token)` for a creator before labelling would match the contract.
- **N-9: vault v2 still lends through the first Hub.** Its LEND kinds point at the first Hub's lender pool (`HUB.lend`), whose loans read the first Hub's snapshots (audits/25 point 1). That is fine while the site keeps it closed.

## Compared with the author's review (read after the findings above were written)

- **M-1** is not in audits/26.
- **M-2** is audits/26 known limit 1, which says buybacks, locks or alliance buys "can revert" for such coins and that "deposits and the floor still work". It misses that a reverting buyback leaves the pot's HYPE with no way out, so deposits to buybacks (and alliance and closed-floor HYPE routed there) are lost for good, and that a lots coin's lock can't be withdrawn after a floor settlement. The Latcher not sending reverting calls saves its gas, not the pot; and the Latcher is what connects these coins (audits/26 Tests: "it connected a v5 coin paired with HYPE to Hub v2"). That is why it is a finding here.
- **M-3:** audits/26 point 2 says `connectV3`/`connectV4` are for "every other token, and a Latch coin paired with something other than HYPE". The code doesn't enforce the second half: a HYPE-paired Latch coin's creator can use them too. Moves and their one-transaction depth test aren't discussed.
- **L-1:** audits/26 point 1 names the curve's two fees and the block of exposure, and v4's spot price, and judges the effect to be buyback timing. Agreed for the upward direction; the downward walk that stops buybacks and alliance runs for hours isn't mentioned.
- **L-2:** audits/26 known limit 4 says tokens on the first Hub stay there and the page opens each token on the Hub it is on. Once the Latcher has connected the same coin to Hub v2 it is on both, and the page then shows only Hub v2.
- **L-3, L-4** and notes N-1 to N-8 are not in audits/26. N-9 is its known limit 3.
- Nothing in audits/26 contradicts "What holds" above.

## Proofs of concept

`audits/poc/27-hubv2-poc.test.mjs`, 4 of 4 on ops-host, 2026-12-09:
1. **M-1:** a vaults-only coin with max-tx and wallet cap of 1M: a vault's direct 2M buy reverts `OverMaxTx`; three Hub `buyFor` calls leave the vault 14.7M coins; the Hub buyer's loyalty fee is 0 while a direct buyer's isn't.
2. **M-2:** the same WalletsOnly coin on the Hub it exempts and on a Hub v2 it doesn't: the first buyback burns, the second reverts (`TF`; `wouldRefuseRule` = 1), and its pot can't be spent.
3. **M-3:** a v6 coin's creator connects a pool of their own at ten times the price; the median follows it and a buyback pays ten times the launcher's price into the creator's position.
4. **L-1:** a vault sells, pokes in the next block and buys back for four hours: the median falls 19% while the price is unchanged, buybacks are out of band and `buyFor` refunds. Cost 0.33 HYPE.

L-2, L-3, L-4 and the notes were checked by reading the code, without a PoC. The Locks v2 effects in M-2 (lock refused, withdraw stuck after a settlement with lots) were reasoned from `LatchTokenV5._check` and `_kind`, not run.

## Fixes (by the author, 2026-12-09)

Every finding and note below was fixed or answered by the code's author after this review. `evm/test/hubv2-review27.test.mjs` turns PoCs 27-1 to 27-4 into tests, each now refused (4 of 4 pass). g8a runs it with the other Hub v2 tests.

- **M-1, fixed.** `buyFor` on a vaults-only coin (kind 3) delivers only to `alliances`. A wallet, a vault or the Hub itself gets `NotAllowed`. The coin's buy rules apply to a direct curve buy and to a pool buy as before; the Hub's curve buy is now used only for buybacks (burned) and alliance runs.
- **M-2, fixed.** Connecting a Latch coin (on the v4, v5 or v6 launcher, which records it) now needs the coin's `exempt` to name Hub v2, Locks v2 and Alliances v2. Every path checks it: `connect`, `connectV3` and `connectV4` (`_latch`). Only v6 coins pass, so v4 and v5 coins stay on the first Hub, whose contracts their rules name. The Latcher connects only v6 coins that exempt Hub v2, and the connect page sends v4 and v5 coins to the first Hub.
- **M-3, fixed.**
  - A Latch coin paired with HYPE (or vaults-only) can't be connected with `connectV3`/`connectV4`, by its creator or anyone: only `connect`, with its launch pool or curve.
  - A Latch coin can't be moved at all (`movePoolV3` refuses it).
  - `movePoolV4` is removed, so no move goes to a pool read at spot.
  - Moves remain only for tokens from outside Latch, whose creator picks the pool at connection anyway.
  - The page now says, for a token whose creator picked the pool, that Hub v2's prices, buybacks and alliance buys come from that pool.
  - A v6 coin paired with something other than HYPE (LATCH) keeps the creator path, as this review suggested.
- **L-1, fixed.**
  - A curve's price is recorded only after the curve has been quiet for 5 minutes (`CURVE_QUIET`). The walk of PoC 27-4 (sell, poke in the next block, buy back) now gets `TooSoon`.
  - A snapshot falls at most 5% from the one before (`MAX_SNAP_DROP_BPS`), and still rises at most 10%. A walker who leaves the price down for the 5 minutes moves the median at most 5% an hour, and anyone can buy the coin cheap meanwhile.
  - The cost: a curve that trades every few minutes for hours gets no new snapshot until it pauses. Its buybacks wait; nothing is lost.
  - v4 pools stay spot reads; they are reachable only by a creator connecting an outside token (Montra coins).
- **L-2, fixed.**
  - The Latcher no longer connects v5 (or v4) coins, and Hub v2 refuses them anyway.
  - Links from the index carry `&hub=1` or `&hub=2`, and the page opens the Hub the link names.
  - A token on both Hubs shows "also on …: open it there".
- **L-3, fixed.** `zapFor` keeps the pad's answer only once `latchV6` is set; a zero or a failed read is asked again on the next pass.
- **L-4, fixed.** `burnHeld(token)`: anyone can retry the burn of what buybacks couldn't burn. It reverts `NothingToDo` when nothing is held or the token still refuses.
- **N-1, fixed.** deploy-v6 also stops when `pq/build` is older than `pq/contracts/v2` (when the sources are beside the build).
- **N-2, fixed.** apply-v6 now also checks:
  - Hub v2's `whype`, `v3Factory`, `padV4` and `padV5` against the vault v2 implementation's;
  - its `manager` and `trustedHook` against the first Hub's (from `deployments/<chain>-hub.json`);
  - that the pad's exempt list is exactly Hub v2, Locks v2, Alliances v2 and the drop.
- **N-3, answered in the runbook.** Step 10 says: if the deploy stops after Hub v2, Locks v2 and Alliances v2 landed, the run log marks those three "do not use", and nothing publishes them.
- **N-4, fixed.** The vault signer's EXIT form says to leave out vaults-only coins and their locks unless the address is a vault.
- **N-5, kept by design.** A lock of a v6 coin that wallets can hold can still move it wallet to wallet, past transfer rules, as the first Locks did for v5 coins.
- **N-6, fixed.** `boughtHype` and `boughtTokens` count buybacks only.
- **N-7, kept.** A token whose fallback returns a zero word for `canHold` affects only its own lockers.
- **N-8, fixed.** The page's `latchCoin` asks the launcher's `curves(token)` for a creator, and the coin's `exempt` for Hub v2, as the contract does.
- **N-9, kept.** It is audits/26 known limit 3.

**Size and tests after the fixes:**
- LatchHubV2 is 22,986 bytes (limit 24,576).
- Hub v2 6/6, the review 27 tests 4/4, vault v2 and signer, v6 and v5 as in the rehearsal entry of the runbook.
