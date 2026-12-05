# Security review Hub contracts B

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

## Adversarial review: LatchHub, LatchLocks, LatchLend, LatchAlliances

I read all four contracts in full and changed no files. I did not write or run exploit PoCs. Every finding below was traced by hand against the code, using the line numbers shown.

**Do not deploy as-is.** There are three Critical issues and two High ones. Critical 2 alone lets anyone drain LatchLend in about 5 hours, for gas plus dust.

---

### Critical 1: importV3 accepts a fake pool (LatchHub.sol:144)

**Problem:** The only factory check is `IV3PoolH(pool).factory() != v3Factory`, and that value is self-reported by the pool. Any contract that returns the real factory address, `token0()`/`token1()` equal to token and WHYPE, and a nonzero `slot0()` gets imported as the token's pool.

**Exploit:**
1. Deploy `FakePool`:
   - `factory()` returns the real v3 factory.
   - `token0()`/`token1()` return the target token and WHYPE.
   - `slot0()` returns whatever price the attacker sets.
   - `swap()` calls `hub.uniswapV3SwapCallback(hype, 0)` and returns `(hype, 0)`.
2. Call `importV3(target, fakePool)`. This works for any token not yet imported, including LATCH, TEST, or a brand-new coin before its creator imports it.
3. Every hour, `buyback` (and every alliance `buyFor`) runs this sequence:
   - `_swapPool = fake`, so the callback check passes (line 295).
   - The Hub transfers the WHYPE to the fake pool.
   - `spent = hype` and `got = 0`.

   Result: 25% of the pot is stolen every hour (line 241).
4. The fake `slot0` also gives the attacker full control of `spotPrice`/`slowPrice`, which feeds Critical 2.

The import is permanent (`AlreadyImported`) and there is no admin to undo it.

**Fix:** Read `fee()` from the pool and require `IUniswapV3Factory(v3Factory).getPool(token0, token1, fee) == pool`.

---

### Critical 2: LatchLend lends against any self-imported token, priced by its own pool

**Where:**
- LatchLocks.sol:252-269 (`maxBorrow`, `_aboveFloor`)
- LatchLocks.sol:136-142 (`lock`)
- LatchLend.sol:84-90, 125-138 (`available`, `borrow`)
- LatchHub.sol:141, 357

**Exploit (no flash loan or market manipulation needed):**
1. Deploy token X and mint 1e36 to yourself.
2. Create and initialize a real v3 X/WHYPE pool at any price. Zero liquidity is enough, since only `sp != 0` is checked.
3. Call `importV3(X, pool)`, which takes snapshot 1.
4. Call `poke` at +1h through +5h. The price never moves: nobody else holds X, and with zero liquidity you can reset it for free in the same transaction.
5. Lock 1.7e38 base units of X for 7 days. The `got` check allows up to uint128.max / 2.
6. Call `borrow(id, 0, maxL)`:
   - `capL = 30% × amount × slow` is astronomically large.
   - It is clamped only by `lend.available`, which is 20% of LatchLend's total assets.
7. Repeat with five or more tokens. Each token gets its own 20% cap, and `cash` goes to 0.
8. Default. The auction of worthless X clears near 0 and `writeOff` (LatchLend.sol:156) puts the whole loss on depositors.

A malicious token whose `balanceOf` lies makes this even cheaper.

**Variant on a real, thin pool:** Each snapshot is a single spot read, so an atomic pump → `poke` → dump sets it for the cost of two swap fees. Flash capital is free inside a v4 `unlock` (take from the PoolManager, then settle). Doing this for 6 snapshots plus the spot reading in the borrow transaction defeats "the lowest of 6 hourly snapshots". The NatSpec claim that "no single trade can raise it" is false.

**Fix (minimum):**
- LatchLend must not accept arbitrary imports. Use an immutable allowlist set at deploy, or isolated per-token lender vaults that depositors opt into.
- Snapshots should be TWAPs (v3 `observe()`; v4 only with an oracle hook), not spot.
- Cap borrowing per token to a fraction of the pool's real HYPE depth, so liquidation can actually realize the collateral value.

---

### Critical 3: Atomic dump → liquidate → buyAuction in one transaction steals borrower equity

**Where:**
- LatchLocks.sol:362 (`liquidatable`, which uses `_aboveFloor` → `slowPrice`, and that includes the current spot)
- LatchLocks.sol:371-373 (the start price uses spot)
- LatchLocks.sol:384-386 (at `el = 0` the price equals the start price, so you can buy in the same block)

**Exploit, against any position with a lender loan:**
1. Inside one transaction (for example within a v4 unlock, for flash tokens), sell the token to push spot down. At max loan-to-value (30% of the value above floor), a fall of only about 40% in (spot − floorPrice) is enough to make `unpaid > 50% × above`.
2. Call `liquidate(id)`. The start price is `max(amount × dumpedSpot, 2 × owe)`.
3. Call `buyAuction(id)` with `msg.value = start`, in the same block.
4. Buy back the dumped tokens.

**Result:** The attacker gets the position for as little as `2 × owe`. With max loan-to-value that is 0.6 × the position's value, or less. The borrower receives `price − owe`. The cost is only round-trip swap fees.

A milder, persistent variant: one atomic dump-poke-restore writes a low snapshot. Because `slowPrice` is a min, every lender-loan position on that token is then liquidatable for 6 hours.

**Fix:**
- Base the health check on a manipulation-resistant price (TWAP or the median of snapshots, with no spot term). Min-with-spot is only appropriate for sizing new borrows.
- Base the auction start on `max(snapshots)` or the TWAP.
- Forbid buying in the same block or for N minutes after `liquidate`.

---

### High 1: Permissionless import can be front-run with an attacker pool, permanently (LatchHub.sol:141-167)

Even with Critical 1 fixed, the importer chooses the pool and nobody can ever change it.

**v4 route** (relevant because LATCH's real pool is v4 with Montra's hook, per `scripts/deploy-buyback.mjs`):
1. The attacker initializes a native/LATCH pool with their own hook. `PoolManager.initialize` is permissionless; the hook address is CREATE2-mined with the `beforeSwap` and `beforeSwapReturnDelta` flags.
2. The attacker calls `importV4(LATCH, fee, spacing, evilHook)` before Latch does.
3. In `unlockCallback` (lines 306-314), the hook returns a delta that takes all the input HYPE and gives 0 tokens. That passes the `d0 <= 0`, `d1 >= 0` and `spent <= hype` checks, so every buyback and alliance buy for LATCH goes to the hook.
4. The attacker also controls LATCH's price feed (see Critical 2).

**v3 route:**
1. The attacker creates LATCH/WHYPE (or TEST/WHYPE) at an unused fee tier, initialized far above market.
2. They add single-sided token liquidity in a narrow band there, with no HYPE-side liquidity anywhere.
3. Arbitrageurs have nothing to sell into. Pushing the price down is free, but the attacker resets it for free in the same transaction in which they call `buyback`.
4. The 1% move limit is measured from that inflated price, so each buyback buys the attacker's tokens at, say, 100× market. The attacker collects the HYPE in the same transaction.

**Damage:** Buyback pots and alliance buys for that token are stolen, its price feed is controlled, and the only remedy is redeploying all four contracts.

**Fix:**
- Import LATCH and TEST inside the Hub constructor (immutable arguments), so the deploy cannot be front-run.
- Restrict `importV4` hooks to `address(0)` or an immutable allowlist (for example, Montra's hook).
- Restrict imports to the token's `creator()`/`owner()` steward, or allow the steward to repoint the pool once.
- Add the `getPool` check from Critical 1.

---

### High 2: Buybacks and `buyFor` can be sandwiched (LatchHub.sol:272-276, 286)

**Problem:** The price-move limit is ±0.5% in sqrt price relative to the current spot, which the caller can manipulate. `buyback` and `buyFor` are permissionless.

**Exploit:** In one transaction: pump the pool ×k, call `buyback` (also collecting the tip), then dump.
- Gain is about `b × (1 − 1/k)`, where `b` is up to about 1% of the pumped HYPE reserve.
- Cost is about `2f × R(√k − 1)`.
- Example: k = 100 with a 0.3% fee gives a gain of about 0.1R against a cost of about 0.054R. This is profitable each hour, and alliance runs are hit the same way.

**Fix:** Take the limit from `min(spot, last snapshot or TWAP) × 1.005` and skip the buy when spot is already above that reference. A v3 limit on the wrong side of the current price reverts, so check for this explicitly.

---

### Medium findings

**M1. Tip is paid even when nothing is bought** (LatchHub.sol:239-246; LatchAlliances.sol:171, 195)
- The tip is 0.5% of `amount` regardless of `spent`.
- If a pool's buy spends 0 (no in-range liquidity, or the price was pushed to the limit), any caller drains about 0.125% of the pot per hour, roughly 3% a day, forever.
- Alliance runs have the same problem.
- Fix: `tip = spent × TIP_BPS / BPS`.

**M2. The first locker takes all pending rewards with a dust lock** (LatchLocks.sol:154-155, 171)
- While total weight is 0 (no locks yet, or all expired after `expire()`), rewards accumulate in `p.pending`.
- The next `lock()` computes `rewardDebt` before distributing `pending`, so a 1-wei, 7-day lock receives 100% of it and can `claim` immediately.
- Fix options:
  - Have the Hub send rewards to buybacks when total weight is 0.
  - Stream `pending` over a period.
  - Require a minimum weight.

  Instant (non-streamed) distribution also lets whales lock just before known large deposits, then borrow against the lock.

**M3. Alliances: one member can brick `run()`, and the last member takes the treasury** (LatchAlliances.sol:178, 207-216)
- `hub.buyFor` has no try/catch, so if one member's buy reverts, every run reverts. Causes:
  - A honeypot token that blocks transfers to the alliance.
  - A hook that reverts.
  - A pool pushed to MIN/MAX sqrt price for free in a zero-liquidity tail, which makes the v3 "SPL" or v4 limit check revert.
- Only that member's steward can `leave`. `setSteward` can even point it to an address that can never act.
- When the others leave, the entire treasury is deposited into the last member's buyback pot. If that member is the broken or malicious one, the funds are stuck in its pot (buyback reverts) or drained through its hook or pool.
- A malicious steward simply never leaves, and also receives 1/n of every run into their own pool liquidity.
- Fix:
  - Wrap each `buyFor` in try/catch and keep the failed share in the treasury.
  - Track contributions per member and refund pro rata when the alliance ends or a member leaves.

**M4. Marketplace buyer has no protection** (LatchLocks.sol:272-288, 224, 441-457)
- After listing, the seller can still call `borrow` (floor loan up to 50% of floor value, plus the lender loan) and `claim`. Neither checks for a listing.
- Exploit: the seller does this just before `buy` executes. The buyer pays the listed price for a position carrying fresh debt and no unclaimed rewards.
- The seller can also re-`list` at a higher price, up to whatever `msg.value` the buyer sent.
- Fix: give `buy` `maxPrice`, `maxDebt` and `minOwed` parameters, or a position nonce that `borrow`/`claim`/`list` bump.

**M5. Floor safety depends entirely on the token contract** (LatchHub.sol:366-400)
- **Mintable or upgradeable tokens:** the owner mints N× the supply and redeems, taking about N/(N+1) of the floor. A token that lies about `balanceOf(DEAD)` takes all of it.
- **Blacklist/pausable tokens:** the owner can block everyone else's redemptions.
- **Tokens that return nothing from `transferFrom` (USDT-style):** `redeem` and `lock` revert (lines 391, 140), so HYPE deposited to that floor is locked forever.
- Fix:
  - Use SafeERC20-style low-level calls.
  - Only allow `floorBps > 0` for tokens from immutable, known fixed-supply pad factories, or clearly warn users.

---

### Low findings

- **L1. Ended locks keep earning until someone calls `expire()`** (LatchLocks.sol:178-183, 238). This contradicts the NatSpec "stops earning once it ends". Also, the public `settleFloor` (308) burns tokens without expiring, so weight stays at the pre-burn amount.
- **L2. Bad debt is recognized late** (LatchLend.sol:156). Interest keeps accruing on underwater debt until `buyAuction`, so informed depositors can withdraw at the inflated share price before the visible 24-hour auction writes it off. The loss lands on whoever remains.
- **L3. Read-only reentrancy on `floorPrice`** (LatchHub.sol:391-396). During `redeem`, DEAD's balance has risen but `c.floor` has not yet been reduced. A token with post-transfer hooks can make `liquidatable()` read an inflated `floorPrice`. `floorLend` is protected by `nonReentrant`. Fix: have the Hub's price views revert while `_lock == 2`.
- **L4. Auctions fall to 0 after 24 hours** (LatchLocks.sol:385). Anyone then takes the position for free and the borrower gets nothing. Consider a floor price, for example the floor value of the collateral.
- **L5. Reward rounding.** `_accrue` floor rounding can over-credit about 1 wei per accrual per lock relative to `_distribute`, so the very last payout can come up dust-short.
- **Info:**
  - `spotPrice` is HYPE-wei per base unit × 1e18, not per whole token as the comment says. It is used consistently, so there is no bug.
  - Floor loans can make 50% of a floor non-redeemable for up to a year.
  - Hub-held and alliance-held tokens count toward `floorSupply`.
  - The `_liquidating` flag is redundant, because `buyAuction` deletes the auction before `_transfer`.

---

### Checked and found safe

- **LatchLend share inflation:** `receive()` reverts, `cash` is tracked internally, and only LatchLocks can call `repay`, with refunds of any excess. There is no donation path, and `VIRTUAL_SHARES` plus 1 virtual wei with floor rounding is sound.
- **LatchLend interest:** the index uses simple interest per accrual, debts round up, partial repays round in the pool's favour, `writeOff` happens after `_repay` and is clipped to the token's shares, and `withdraw` reverts with `NoCash` if `out > cash` (partial withdrawals work).
- **Redeem math:** `fp` is preserved for standard, fee-on-transfer, burn-on-transfer and reflection tokens, since `got` is measured at DEAD and `s` is taken beforehand. Redeeming tokens flash-borrowed from a pool is just the intended arbitrage below the floor.
- **Floor loans:** `fp` never falls for non-mintable tokens. `q = ceil(debt / fp) ≤ amount / 2`, settlement keeps `fp` unchanged, and inflating `fp` by donation before borrowing is never profitable. The 50% `floorLend` cap is enforced correctly.
- **v4 `unlockCallback`:** it cannot be triggered by others, because the PoolManager calls back only the `unlock` caller. The v3 callback is restricted to `_swapPool`, which is safe once the pool is genuine.
- **Alliance refunds:** accounting through `receive()`/`_running` is correct. Only the Hub can send, only during `run`, and `spent` is computed correctly.
- **Auctions:** the borrower cannot block `buyAuction` (pay-or-credit has a 50k gas limit and the NFT cannot move during an auction). `credit` accounting is correct. Auction proceeds repay the lender, then the floor, then the borrower, and `l.owed` is included.
- **Reentrancy:** every state-changing function in LatchLocks is `nonReentrant`. ERC721 transfers during external callbacks (`_safeMint`, `lend.borrow` paying out) are harmless.
- **Reward accumulator:** `ACC = 1e36` has no reachable overflow (all multiplications use `mulDiv`) and negligible precision loss. Transferring the NFT mid-accrual correctly carries `owed` with the position.

**Fix first:** Critical 1 (the `getPool` check), Critical 2 (gate LatchLend), Critical 3 (the liquidation price and same-block buys), and High 1 (constructor imports for LATCH/TEST plus a hook allowlist).
