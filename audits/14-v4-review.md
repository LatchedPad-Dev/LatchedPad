# Review v4 launcher contracts

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-03. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

## LatchPad v4 review: findings (read-only, no files changed)

The things I checked and found sound are listed at the end. I found no way to steal funds, and the pots, spares and owed balances stay in balance with what the pad actually holds. The holder drop has two real bugs. Stage manipulation is a real, cheap harm.

### Real bugs

**1. The coin's opening-time or lock-up rule can block every drop claim, and the drop then gets burned. Medium.**
- Where: `LatchTokenV4.sol:272-273` and `LatchDrop.sol:51`. `_checkSettings` (`LatchPadV4.sol:118-119`) doesn't check for it.
- Why: a claim moves coins from LatchDrop to a wallet. The early returns in `_check` only cover pad→pool, pool→pad and pad→exempt, so the time rules still apply to claims.
  - The lock-up check only lets `exempt[from] && to == DEAD` through. A claim from LatchDrop to a wallet therefore gets `LockedUp`.
  - The opening-time rule gives `NotOpenYet` before `openTs`.
- Scenario: lock-up with `unlockTs = launch + 60d` (allowed up to 90d) and a 10% drop. Every claim reverts for the whole 30-day window. `sweep` then sends all of it to the dead address, because sending to DEAD is allowed during a lock-up. With `openTs = launch + 30d` (allowed), the claim window shrinks to about one second.
- Fix (either):
  - Start the drop's deadline at `max(launch, openTs, unlockTs) + 30d`: pass a start time to `LatchDrop.open`.
  - Or reject `dropCfg.bps > 0` in `_checkSettings` when the lock-up or opening time ends after launch.

**2. Some rule modules block claims for some wallets, and their shares get burned. Medium/Low.**
- Where: `LatchTokenV4.sol:221,311`. In `LatchRules.sol`: the allowlist (:265), the no-dust rule (:310) and wallets-only (:278-282).
- Why: a claim counts as a RECEIVE transfer, and modules check RECEIVE transfers.
  - Allowlist: any wallet not on the list can't claim.
  - No-dust: claims below `min` fail.
  - Wallets-only: Safe and other contract holders can't claim.
- This contradicts LatchDrop's own note that "claims work under any rule set".
- Fix: either reject those modules from stage 0 when a drop is set, or have the token skip modules when `from` is the drop. You could pass the drop address into `initialize` for that.

**3. A flash buy can move the stage up for good. Medium: a real harm, not just a design note.**
- Where: `_advance` (`LatchPadV4Base.sol:252-264`), run after every buy (`LatchPadV4.sol:285`).
- Scenario:
  - Setup: V = 300 HYPE virtual reserve, stage 1 at 4x the launch market cap.
  - With constant-product pricing, 4x the price needs (V+Q) = 2V, so Q ≈ 300 HYPE. That can be flash-borrowed WHYPE.
  - The attacker buys about 300 HYPE of the coin and the stage moves up.
  - They move the coins to a second wallet, which dodges the loyalty fee, and sell them back in the same transaction.
  - Cost: round-trip fees of about 2×fee×Q, so roughly 6–18 HYPE.
- Effects:
  - Rules set to switch off at that stage stop for good: anti-bundle, sell cooldown, allowlist.
  - Rules set to switch on at that stage start early: Latch-only, wallets-only, red light.
  - The fee and split jump to the later stage's, for example a whale pushing the coin into a cheaper-fee stage.
- The creator picked the thresholds, but they assumed the market cap would be reached and held, not briefly touched.
- Fix: don't advance inside a trade.
  - Record a pending stage when the threshold is crossed.
  - Confirm it in `roll`/`buyBurn` only if the threshold is still met. Those already require a block with no trade, and could also require at least an hour since the crossing.
  - Smaller version: advance only on the first curve action of a new block, judged on the state before that action.

### Low / design notes

**4. The loyalty fee is easy to avoid, and can't trap anyone.**
- Where: `LatchPadV4.sol:208-212,281,302`. The fee is keyed to whoever calls `sell`, and only curve buys set the timer.
- Ways around it:
  - Buy with wallet A, send the coins to wallet B, sell from B.
  - Buy or sell on the Uniswap pool instead of the curve.
- Unfair cases:
  - A dust buy restarts the timer for the whole balance, so people who buy little and often always pay the extra fee.
  - Sells through a router contract that also calls `buy` share one timer for all its users.
- No trap: the extra fee is capped at `gross - fee`, and the seller's `minOut` still protects them.
- Suggestions: weight the timer by amount, like `_blend` does in `RuleSellCooldown`, and describe the fee as a soft deterrent.

**5. Traders can refer themselves.**
- Where: `LatchPadV4.sol:343`. The only check is `ref != trader`.
- Naming your own second wallet as referrer earns up to 50% of the creator's part, paid by the payees. It can't be stopped. The UI should present it as a trader rebate.

**6. The new pad→exempt bypass isn't limited to launch.**
- Where: `LatchTokenV4.sol:267`. It skips the opening time, trading hours and weekday rules for any pad→exempt transfer at any time.
- Not exploitable today: the exempt contracts (Hub, Locks, Alliances, Drop) never call `pad.buy`, and `buyFor` only pays the transaction's signer (`tx.origin`).
- Risk: a future exempt contract that buys from the curve could snipe before opening.
- Fix: add `&& block.timestamp == launched`.

**7. The drop's trust and snapshot assumptions.**
- Where: `LatchPadV4.sol:119,149,168-175` and `LatchDrop.sol:63-73`.
- The contract never checks that the root matches `holdersOf`/`snapshotBlock`. A creator can make the "drop" a free premine of up to 10%, claimable in the very next transaction.
- Those coins were never bought from the curve, so selling them takes quote that buyers paid in. `quoteSell` caps payouts at `quoteReserve`, so the last sellers can receive 0.
- The site must recompute the root and flag any mismatch.
- The snapshot must leave out contracts:
  - Coins claimed for the v4 PoolManager can be stolen. Claiming is open to anyone, so an attacker can `sync`, claim on the PoolManager's behalf, then `settle` and `take` the coins.
  - Coins claimed for LatchLocks, the Hub or v3 pools get stuck. The people who locked LATCH get nothing unless the snapshot looks through Locks.
- With the whole-lots rule, drop amounts that aren't multiples of `lot` leave a remainder that can never move.

**8. The ext's settings are only checked by the deploy script.**
- Where: `LatchPadV4.sol:35-48`. Nothing on-chain checks that the ext was deployed with the same settings as the core.
- `deploy-v4.mjs` does read both back and compare them, so this is only a hardening step: have the core's constructor compare `ext`'s `whype`, `positions`, `v3Factory`, `poolInitCodeHash` and `latchManager` with its own.

### Checked and fine
- **Storage layout:** both contracts take all their storage from the base. The core's `ext` is immutable and the ext declares no state.
- **Reentrancy across the core/ext split:** they share one lock. `openPool` only accepts calls from the pad itself, and the two pool callbacks are gated by `_rollingPool` and `_seeding`.
- **Chart swap:** at most 1e9 wei. Its callback directions and spare-balance bookkeeping are correct. A pool someone priced in advance can take at most 1e9 wei.
- **Fee split:** referrer, payees and remainder always sum exactly to the creator's part.
- **No reverts from stages:** `stageOf`, `_advance` and `mcapOf` can't revert; I checked `mulDiv` against the largest possible values. Stage and rule windows can't make the pad's own transfers revert.
- **Merkle leaf:** the double-hashed `abi.encode` leaf is safe against second-preimage tricks. The overdraw check is correct.
- **Claiming for others:** coins only ever go to the listed wallet.
