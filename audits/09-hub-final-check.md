# Final check of round-3 fixes

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

Final check: one real issue (item 2, Medium) and two Low griefing notes in LatchAlliances. Everything else is sound. I made no edits.

**Real issue (Medium): the "new pool must be deeper" check can be faked in a single transaction.**
- **Where:** LatchHub.sol:215 and :224, using `_depth` at :501-507.
- **What's wrong:** Both depths are read at one instant.
  - v4: depth is the active liquidity right now. An attacker can add liquidity, call `movePoolV4` and remove it again, all in one tx.
  - v3: depth is `WHYPE.balanceOf(pool)`. That counts donations and WHYPE parked out of range, which costs nothing and can be withdrawn.
- **Who can do it:** anyone, for a token with no steward. After 7 days such a token can be moved to a near-empty pool within 5% of the median.
- **Impact:** snapshots on that pool are then cheap to push. An attacker can move price, call `poke`, and move it back in the same block, 10% per hour. That can drive liqPrice down and liquidate lender loans that were sized on the old, deep pool. New borrowing stays small, because depthHype takes the thin "now" depth.
- **Related, older problem:** the v3 `balanceOf` depth also lets anyone inflate depthHype (the lender-loan cap) for free, by parking WHYPE out of range for 6+ hours.
- **Minimal fix:** for v3, measure depth as `pool.liquidity() * 2^96 / sqrtP` (or its inverse, depending on token order), the same in-range measure as v4. And either allow moves only by a steward (a token with no steward keeps its pool), or make moves two-step: propose, then finish at least 6 hours later, requiring the new pool's depth to be higher than the old one at both steps.

**Each item:**

1. **`_snap` two-way clamp (:431-448): sound.**
   - `lo = last - last/10` can't underflow. `hi` can't overflow; spot is at most about 3.4e56.
   - It can't block liquidation forever. Snapshots move 10% per hour toward spot, and anyone can poke hourly. After a crash the median lags: a 50% drop takes about 9 hours to show. That is a deliberate trade-off, not a lock-out. The GRACE path also stays independent of price.
   - The depth ring and `depthHype = min(now, recorded)` are correct, apart from the v3 issue above.

2. **`movePoolV3`/`movePoolV4`: sound apart from the issue above.**
   - `_depthBefore` cannot leak between calls. It is always written in `_movable` before `_setV*` and `_afterMove` read it, inside one nonReentrant tx, and any revert rolls the whole tx back. A local variable or transient storage would save gas but isn't needed.
   - Cooldown with `lastMove = 0` is fine, the median gate requires 3+ snapshots, and price history is kept.
   - No underflow or overflow in `_afterMove`: the gap is computed safely, and `gap*BPS` and `ref*500` fit.

3. **Closed floor goes to buybacks (:277-279, :291-292): sound.** `floorRepay` still credits the floor when it's closed, which is correct because it returns lent principal. `floorLend` and `redeem` are gated.

4. **LatchLocks: sound.**
   - **`floorPriceAtBorrow` (:308, :353):** it is overwritten on each floor borrow. The floor per token only rises while open, so that is acceptable. It can't be 0 while floor debt exists, since `capF` is 0 when the floor price is 0.
   - **`valueAtBorrow` (:315, :414):**
     - It only raises the auction's start price. The price still falls to `endPrice` in 24 hours, and `endPrice` is at most `start`, so the auction always clears.
     - The borrower can't meaningfully inflate it: slowPrice is the minimum of 6 snapshots (each clamped to +10% per hour) and spot. Even if it were inflated, only the descent gets steeper; lenders are not harmed.
     - After a floor settlement it is stale (based on the old, larger amount), which is harmless.
   - **`_free()` (:253):**
     - In `repay()`, rewards are applied before `_repay(msg.value)`, so excluding `msg.value` stops rewards from spending the payer's HYPE. Correct.
     - In `buyAuction()`, `_takeOwed` also excludes `msg.value`. Correct.
     - In `claim()` and the other non-payable callers, `msg.value` is 0. Correct.
     - LatchLend's refund of unused repayment comes back through `receive` within the same call and is accounted correctly.
   - **`MIN_LOCK_BPS` (:151):** no overflow.
   - **`buy(id, maxPrice)` (:494):** correct.

5. **LatchAlliances: sound.**
   - **1.5M `BUY_GAS` (:189):** plenty. Hub overhead (band check, 6-snapshot median, slot0/extsload, refund to `receive`) plus a 250-280k swap is roughly 400-600k.
   - **`_burn` (:244-255):** valid memory-safe assembly. Scratch space 0x00-0x1f may be written there, and the out-buffer is (0,0). The result is true only if the call succeeds and returns either no data or a first word exactly equal to 1; 1-31 bytes of return data counts as failure.

**Low (griefing, not a loss of funds; it existed before the cap):**
- **Who:** anyone who calls `run` first in a given hour.
- **How:** they can pass just enough gas that the 63/64 rule leaves later members (or a burn at :192) short.
  - Starved members are skipped for that hour; their share stays in the treasury.
  - A starved burn silently leaves the tokens held here instead of burned.
- **Fix:** in the `catch` at :197, `if (gasleft() < BUY_GAS / 63) revert();`. In `_burn`, after the call, `if (!ok && gasleft() < BURN_GAS / 63) revert();`.

Files: LatchHub.sol, LatchLocks.sol and LatchAlliances.sol in `<repo>/evm/contracts/`
