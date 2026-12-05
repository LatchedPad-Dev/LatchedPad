# Review pool-at-launch launcher change

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

**Verdict: GO WITH FIXES.** I found no way to steal funds or corrupt accounting. One pool-opening problem is older than this change but defeats what the change is for. One new problem lets a third party block LATCH-pair launches. Both are cheap to fix now and can't be fixed after deploy.

**What I checked and found sound**
- **Callbacks:** only the pad itself can call `unlockCallback` and `openPool`. `unlockCallback` requires the PoolManager as caller, and the PoolManager only calls back the address that called `unlock`. A hook that re-enters `launch` hits AlreadyUnlocked, which is caught.
- **Swap accounting:** the delta returned by v4 `swap` already includes hook return-deltas. So `settle(spent)` and `take(got)` net exactly to zero.
- **HYPE flows:** leftover HYPE (`msg.value - spent`) goes to `treasuryHype` once, so nothing is double-counted. The PoolManager never sends native HYPE to the pad, so `receive()` is never hit.
- **Gas floor:** success flips at one threshold (below 7M at the check it reverts, above it doesn't), so a wallet's estimate search can't land in a silent-fail zone. At the floor `openPool` gets about 6.89M. createPool + initialize costs about 4.7M, so about 2M is left at the 1M mint guard. If `openPool` runs out of gas, the launch keeps about 109k, which is enough because nothing runs after the call.
- **Rule modules can't break `launch`:** `LatchTokenV3._check` and `_kind` return 0 for pad↔pool transfers before any time, lock-up or module check, so modules never run during `openPool`. Any revert inside `openPool` rolls back all of its state. Size is fine.

**1. Medium (older than this change, but defeats it): a pool pre-created at a bad price blocks the Snowball for free.**
- The next coin address can be predicted from the pad's nonce, and Uniswap's `createPool` and `initialize` don't require the coin to exist yet. So an attacker can create and initialize `poolFor(next, WHYPE/LATCH)` at about MIN_SQRT before the launch.
- In `_addLiquidity` the pool's price is far from the curve price. The re-pricing swap's limit is clamped to ×2 / ÷2, and with zero liquidity the swap just moves the price to that limit for free. `_near` then fails and it returns (0,0,0), so no mint happens.
- After every hourly roll the attacker can swap the empty pool's price back for nothing but gas. Result: no pool at launch and no Snowball liquidity for as long as they keep it up. No funds are lost; they pile up as spare tokens and spare quote.
- **Fix:** if `IV3PoolP(pool).liquidity() == 0`, use `limit = target`. The price then lands on the curve price at no cost and the mint happens in the same transaction. This is safe: any range liquidity crossed on the way trades at prices better than the curve for the pad, and input is still capped at the budget.

**2. Medium (new): the third-party hook can make LATCH-pair launches unusable.**
- `try latchManager.unlock(...)` passes all the gas to the swap, which calls the hook. A reverting hook is handled (the fee goes to the treasury). A hook that burns all its gas is not: it eats 63/64 of the gas, so the launch only succeeds with about 64× the normal limit (over 10M) and every launch pays for the whole limit.
- The hook is outside your control and the pad can never change it.
- **Fix:** cap the gas, e.g. `latchManager.unlock{gas: 1_000_000}(...)`, after measuring the real swap cost on the fork with plenty of headroom.

**3. Low (new): `c.snowballPot = got` overwrites instead of adding.**
- During the swap the hook can re-enter and `buy` the new coin, because its curve is already set up and `launch` isn't nonReentrant. That buy's Snowball fee share is then erased by the assignment and stays stuck in the pad.
- The same re-entrant buy also sets `lastTradeTime`, so `openPool` fails with TooSoon; that is grief only.
- **Fix:** use `+=`.

**4. Low (new, accept): the 0.1 HYPE swap has no minimum output.**
- A sandwich, or the hook's dynamic fee, can take up to 0.1 HYPE per LATCH-pair launch. Sandwiching only pays if LATCH's v4 pool is thin relative to its fee, and a same-transaction `slot0` minimum can be manipulated anyway. The money at risk is the protocol's launch fee, not users'.

**5. Info / deploy checks**
- Every HYPE-pair launch, and every successfully seeded LATCH-pair launch, now needs a gas limit of roughly 8M (7M floor plus the work before it), though only about 6M is actually used.
  - Confirm Elysium's block or per-transaction gas limit allows this. On a HyperEVM-style chain with small/big block lanes this would force launches into big blocks.
  - Confirm no front end or integration sets a fixed launch gas limit below that; it now reverts with LowGas where it used to work.
  - `launch-test.mjs` uses the estimate +30%, which is fine.
- If `poolInitCodeHash` were wrong, every `openPool` would fail silently on NotPool. The fork test rules this out for the configured value; make sure the deploy uses that same value.
- `Rolled` and `BoughtBack` from `openPool` log the pad as the caller (cosmetic).

The fixes for items 1–3 are each a line or two, and the contract has about 1.9KB of size headroom.
