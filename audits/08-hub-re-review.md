# Re-review hardened Hub contracts

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

## Security re-review: LatchHub, LatchLocks, LatchLend, LatchAlliances

I read all four contracts in full, plus the token rules in `LatchToken`/`LatchTokenPair`, the pad pool ranges (full range, 1% fee) and the runner's jobs. I edited nothing. I did not run the tests, because `hub.test.mjs` expects `/srv/uni` and this is a Windows box. Every finding below comes from reading the code.

### CRITICAL / HIGH

**1. One dump, recorded in a snapshot, drags the price history down for hours or days, and possibly forever (`LatchHub.sol:417-431`, cap at 420-424).**
- **The flaw:** the +10% cap is measured from the previous *capped* snapshot, and there is no limit on how far a snapshot can fall. One low snapshot therefore caps every later one at `crashed × 1.1^k`.
- **Attack:** in a single transaction, sell, call `poke()` (or `buyback()`, which also snapshots), then buy back.
  - On v3 this costs only the fees. Example: a full-range 1% pool, crashed to 0.55×, costs about 0.6% of the pool's HYPE.
  - On v4 it costs no capital at all. Swap, poke and swap back inside your own `PoolManager.unlock`. `_sqrtPrice` reads live state through `extsload`, and the Hub's lock isn't held.
- **Effects:**
  - Two hours later three of the six snapshots are low, so `liqPrice` (the lower median) is low. Every near-max-LTV lender loan becomes `liquidatable`, and the runner itself will start the auctions.
  - Buybacks and alliance buys stop, because spot is now far above `median × 1.03`. `slowPrice` collapses, so no new lender loans.
  - Recovery takes about 25 hours from 0.1× and about 73 hours from 0.001×.
  - If nobody liquidates during hours 2-6, `highPrice` is low too. The auction then starts at `2 × owe` and can be bought in the same transaction. The buyer takes the floor value plus at least 40% of the value above the floor from a borrower who was healthy.
- **Rounding makes it permanent:** `cap = last * 11000 / 10000` never rises when `last ≤ 9`, and stays 0 forever when `last == 0`.
  - A pool with no liquidity below some price lets an attacker push the price to the extreme tick almost for free. Concentrated or single-sided v4 or external pools often look like this; the pads' full-range v3 pools don't.
  - Result: buybacks stop for good, loans are always liquidatable, and auctions start at `2 × owe`.
  - The only recovery is the steward calling `movePool`. Tokens without a steward can never recover.
- **Tests:** `hub.test.mjs:392` checks a dump without a poke; it doesn't cover dump + poke in one transaction.
- **Minimal fix:** clamp in both directions and round up:
  ```
  hi = last + last/10 + 1
  lo = last - last/10
  p = clamp(p, lo, hi)
  ```
  Better still, use v3 `observe()` time-weighted prices where available. Also start auctions at or above the collateral price recorded at borrow time, or pay a liquidation incentive so auctions start early.

**2. `movePool` lets the steward choose a price source it fully controls (`LatchHub.sol:174-215`).**
- **Why it works:**
  - There is no depth requirement and no cooldown, and moving to the same pool is allowed.
  - `_restart` deletes the history, and the first new snapshot has no cap, because `snaps == 0` skips the cap at line 420.
  - Anyone can create and initialize a new v3 fee tier, or a hookless v4 pool, at any price.
- **What the steward can do with a fresh pool at, say, 100× the real price, holding only tokens just above that price:**
  - **(a) Drain the buyback pot.** After 3 snapshots (about 2 hours, not 3), it is in band. Every buy passes the 90% check against the inflated median, and the steward's liquidity absorbs the full 25% budget each hour.
  - **(b) Drain the token's share of an alliance treasury.** That treasury holds the other members' money.
  - **(c) Drain the token's lender pool.** After about 5 hours, `slowPrice` is inflated, and the depth cap can be beaten (finding 3).
  - **(d) Force liquidations.** Move to a low-priced pool instead; after about 5 hours every borrower is liquidatable and auctions start at `2 × owe`.
  - **(e) Block liquidation of its own loans.** Moving at least every 5 hours keeps `liqPrice == 0`, so `liquidatable` returns false (`LatchLocks.sol:384`) until `end + GRACE`, up to a year. The same trick halts buybacks indefinitely.
- **Who can do it:** the steward is whoever `creator()`/`owner()` returned at import, so for external tokens, any token deployer.
- **Fix:**
  - Keep the history across a move, and apply the same two-way clamp to the first new snapshot.
  - Require the new spot to be within about ±5% of the old median.
  - Add a cooldown of 7 days or more, and a 48-hour announce-then-apply delay during which new lender loans pause.
  - With the history kept, `liqPrice` never drops to 0.

### MEDIUM

**3. `depthHype` reads current pool state, so it can be inflated on demand (`LatchHub.sol:476-483`, used at `LatchLocks.sol:276-281`).**
- The v4 storage offsets are correct (liquidity at +3, `POOLS_SLOT` 6), but the number is the virtual HYPE of the liquidity active right now.
- An attacker can add liquidity inside `unlock`, call `Locks.borrow`, and remove it again, with no capital.
- For v3, `balanceOf(pool)` also counts out-of-range liquidity, uncollected fees and donations, and can be pumped with a flash loan.
- So the "≤10% of depth" cap does not bound what a deliberate attacker can borrow. Lender safety rests entirely on `slowPrice`.
- `slowPrice` stops a single transaction, but not a campaign of pump, poke, dump each hour, which on v4 costs only fees. The defence is the runner winning every hourly poke race.
- **Fix:** record depth with each snapshot and use the minimum over the window, or v3 time-weighted liquidity. Don't present the cap as a hard bound.

**4. If supply grows, a floor-loan borrower can lose the whole position (`LatchLocks.sol:336-338`; `LatchHub.sol:502-506`).**
- Once supply exceeds the cap, `floorPrice` returns 0, and `_settleFloor` then burns *all* `l.amount` for any floor debt.
- Anyone can trigger this after `end + 7 days`, and `withdraw` triggers it too. A token owner who can mint 1 wei wipes out every floor borrower.
- The auction end price also becomes 0.
- Floor HYPE is stuck for good while supply stays above the cap: no redeem, no lending. `deposit` and Locks' "nothing locked" rewards keep pouring into it.
- **Fix:**
  - If `fpt == 0`, revert in `_settleFloor` and require repayment in HYPE, or use the floor price recorded at borrow time.
  - Once supply has grown, send new floor and rewards money to buybacks instead.

**5. The first importer chooses the pool forever for tokens with no steward (`LatchHub.sol:217-242`).**
- This covers a renounced `owner()`, plain ERC-20s, or an owner that is a contract unable to call `movePool`.
- A griefer can import with a thin pool at a price they control. That lets them drain the buyback pot and the lender pool as in finding 2.
- Or they can import with a very-high-fee hookless v4 pool. Then every buy fails the 90% check, and the buyback pot is permanently stuck: it has no exit at all.
- For tokens that do have a steward, it's a nuisance until the steward moves, costing a few hours of history.
- **Fix:** let anyone move a steward-less token to a demonstrably deeper pool, measured robustly and after a delay. Also give the buyback pot an exit, such as a fallback to the floor.

### LOW

6. **Dust cap counts the HYPE being paid in (`LatchLocks.sol:202, 242`).** The cap uses `address(this).balance - totalCredit`, which in `repay` and `buyAuction` includes `msg.value`. Rounding can over-credit a few wei across all locks. That can draw on the payer's HYPE and leave `balance < totalCredit`. Every later `_applyRewards`, `_takeOwed` and `withdrawCredit` then fails on underflow until someone calls `notifyReward`. Fix: compute `free = balance - msg.value - totalCredit`, with saturating subtraction.
7. **Leftover first-locker issue (`LatchLocks.sol:141-181`).** Locking 1 wei for 7 days collects 100% of rewards while that lock is alone. Fix: a minimum lock size, or send rewards to the floor while `totalWeight` is below a set fraction of supply.
8. **Listings can be repriced before a buy (`LatchLocks.sol:441-487`).** The seller can call `list()` again with a higher price, and `buy()` has no maximum price, so any buffer the buyer sends can be taken. Fix: `buy(id, maxPrice)`.
9. **A member token can block alliance runs (`LatchAlliances.sol:187-197`).** `t.call(...)` copies unbounded return data, and `try` forwards 63/64 of the gas. A member token with a return-data or gas bomb makes every run revert; the money only comes back through `leave` after 30 days. Fix: bounded return data in assembly, and a per-member gas cap.
10. **Auctions never end.** They sit at floor value minus floor debt, which may never clear for locks with long left to run, so lender money stays tied up.
11. **Info items:**
    - Lenders can withdraw ahead of an auction that is clearly underwater (`LatchLend.sol:114-126`).
    - Rule tokens break the Hub: `WALLET_CAP` applies to DEAD, the Hub and Locks; `LOTS` and `HOURS` also interfere. Burns, redeem and settle can fail.
    - `floorSupply` doesn't subtract tokens the Hub holds.
    - The comments say "three hours / six"; it is actually about 2 hours and about 5 hours after a move.

### Previous fixes I verified as sound
- **Fake v3 pools:** the factory `getPool` equality check works.
- **Hostile v4 hooks:** hookless with a static fee, or the immutable trusted hook. Extreme static fees only make buys fail; nothing is lost.
- **Lend per-token accounting:**
  - An index of 0 is treated as 1e18 correctly on every path, because `_accrue` runs before `m.index` is used.
  - Rounding favours lenders.
  - The 1e6 virtual shares are safe, since `receive` reverts so nobody can donate.
  - Write-offs stay inside the token's own pool.
- **Hub isolation:** each token's money is kept separate; `spent ≤ hype` is checked on both v3 and v4. The v4 swap direction, signs and native settle are correct.
- **Buyback sandwiching:** bounded at about 4% per buy, but only while the median is honest (see findings 1, 2 and 5).
- **First-locker pending pot:** the fix works. Rewards are rerouted while nothing is locked; `deposit` checks `totalWeight` beforehand, so it never hits `fundFloor` inside the Hub lock.
- **Listings:** cancelled correctly by claim, borrow, liquidate and transfer.
- **Alliances:**
  - Per-member `try/catch` works, apart from item 9.
  - `_refunded` accounting is correct.
  - Leave and contribution shares are correct.
  - `revert NothingToDo()` after state writes is harmless, since the whole run reverts including `lastRun`.
- **Supply-growth floor theft:** closed, with the side effect in finding 4.
- **Read-only reentrancy (`settled`):** closed. No legitimate flow reads Hub prices while the Hub is locked. `deposit → notifyReward` is safe because of the pre-check, and `floorLend`'s payout to Locks makes no Hub reads.
- **Snapshot cap and `slowPrice`:** they stop a single-transaction *pump*, but not the downward ratchet (finding 1) or `_restart` (finding 2).

### Ship-blockers
Findings 1 and 2 should be fixed before mainnet, and finding 4 is close behind. All three are permanent once deployed, since nothing can be upgraded.
