# Security review Hub contracts A

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

I reviewed LatchHub, LatchLocks, LatchLend and LatchAlliances in full and edited nothing. There are 2 critical findings, 3 high, 4 medium and 2 low. Most of them come from two weaknesses:
- **Any token, any pool:** anyone can import any token with whatever pool they choose, once and permanently.
- **Price taken at one instant:** every price is read from the pool at a single moment. The loan checks, the hourly snapshots and the buyback limits all trust that reading.

## Critical

### C1. Anyone can drain LatchLend with a token they made and priced themselves
- **Where:** LatchHub.sol:141-167 (import), 339-362 (snapshots and slowPrice); LatchLocks.sol:252-269, 272-288; LatchLend.sol:84-90, 130-131.
- **Scenario:**
  1. The attacker deploys token X and creates a real Uniswap v3 X/WHYPE pool (passes the factory check). The pool starts at a made-up price, say 1 X = 1,000 HYPE, with zero or dust liquidity. Nobody else holds X, so nobody can sell into the pool to correct the price.
  2. They call `importV3` and wait six hours (`poke` hourly). `slowPrice` is now the made-up price.
  3. They lock 1e24 X for 8 days. `maxBorrow` gives `fromLenders = min(30% × amount × slowPrice, lend.available(X))`, which is limited only by the 20% per-token cap.
  4. They borrow, walk away, and repeat with five tokens. That takes 100% of Lend's cash.
  5. The auction finds no bidder and `writeOff` puts the whole loss on depositors.
- **Why the cap doesn't help:** the 20% cap is per token, and tokens cost nothing to create, so there is no overall limit. A thin pool on a real token can be inflated the same way (H2).
- **Fix:** lender loans cannot safely back arbitrary permissionless tokens priced by their own pool. Options, best first:
  - Isolated per-token lending markets that depositors opt into (best).
  - Lender loans only for tokens from Latch pads, which have a known supply distribution.
  - At minimum: an overall cap on Lend exposure to tokens imported in the last N weeks, and a per-token cap tied to the pool's in-range WHYPE liquidity over time. This last option still fails against an attacker who holds the whole supply.

### C2. A fake v3 pool passes import checks, and anyone can claim a real token first with a bad pool
- **Fake v3 pool (LatchHub.sol:144):** `importV3` trusts `IV3PoolH(pool).factory() == v3Factory`. Any contract can return that value along with the expected `token0()`/`token1()` and a non-zero `slot0`. With a fake pool:
  - **Price:** the attacker sets the price at will, which feeds C1.
  - **Blocked liquidations:** the fake pool can make `slot0()` revert, so `spotPrice`/`slowPrice` revert. Every `liquidate`/`liquidatable` for that token then fails and lender funds are stuck.
  - **Stolen buybacks:** during `_buy` (LatchHub.sol:279) the fake pool calls `uniswapV3SwapCallback` (allowed, because `_swapPool` is the fake pool), takes the WHYPE, and reports `paid = hype`. Every buyback, and every alliance `buyFor` share, goes to the attacker with `got = 0`.
- **Hostile v4 pool (LatchHub.sol:156-167, 301-316):** `importV4` accepts any `hooks` and any `fee`.
  - A hook with BEFORE_SWAP_RETURNS_DELTA can take the whole exact-input HYPE and return no tokens. `d0 = -hype`, `d1 = 0` passes the checks at :309/:312, and `_buy` never checks that `got > 0`.
  - A dynamic-fee pool (fee 0x800000) can set the LP fee near 100% and pay the buyback to the attacker's liquidity.
  - A hook can also `sync()` an ERC20 or revert to block `settle` (denial of service only).
- **Front-running import:** import is one-shot and nothing can re-point the pool. An attacker can import a legitimate token first, for example LATCH, a Montra token, or any pad token not imported in the same transaction that creates it. Any of the pools above then permanently controls that token's oracle, buybacks and alliance buys.
- **Fix:**
  - v3: check `IUniswapV3Factory(v3Factory).getPool(t0, t1, fee) == pool`.
  - v4: require `hooks == address(0)`, or allowlist hooks and reject the return-delta flag bits. Reject dynamic fees.
  - Allow import only by the token's steward (`creator()`/`owner()`) or a Latch pad, or let the steward re-point to a deeper pool after a delay.
  - In `_buy`, require `got ≥ spent × 1e18 / (referencePrice × 1.02)`.

## High

### H1. Anyone can force-liquidate any lender loan and buy the position cheaply, all in one transaction
- **Where:** LatchHub.sol:357-362; LatchLocks.sol:355-378, 392-411.
- **Cause:** `slowPrice` is `min(snapshots, spot)`, so pushing spot down instantly lowers it. `liquidatable` uses it, and `liquidate` sets the auction start from `spotPrice`.
- **Scenario (floor 0, position worth 100 HYPE, debt 30):**
  1. In one transaction, sell into the pool to drop spot by 50%. Now `above` = 50 and debt × 2 = 60 > 50, so the position is liquidatable.
  2. Call `liquidate`. The start price is `max(50, 2 × 30)` = 60.
  3. Call `buyAuction` in the same block, at a price of 60.
  4. Buy the token back to restore the price.
- **Result:** the borrower gets 30 back and loses about 40 of equity. They never get the 24 hours they would otherwise have to repay. The attacker's only cost is the round-trip swap fees.
- **Fix:**
  - Decide liquidation and the auction start with manipulation-resistant prices only: snapshots or a time-weighted average price, not `min` with spot. Start the auction from the snapshot maximum or `2 × owe`, whichever is higher.
  - Block `buyAuction` until some minimum time after `liquidate`, for example 30 minutes.

### H2. The hourly snapshots behind slowPrice can be inflated
- **Where:** LatchHub.sol:339-353, 244 (`buyback` also snapshots), 174.
- **Cause:** each snapshot is the instantaneous `spotPrice` at the moment `poke` or `buyback` is called, and anyone can call either once the hour is up.
- **Scenario:** each hour the attacker sends one transaction: push the price up, `poke`, push it back. After six hours they push up once more and borrow. The cost is about seven round trips of swap fees, which is cheap on thin pools. The result is the over-borrowing in C1 against real tokens.
- **Fix:** take snapshots from v3 `observe()` time-weighted averages. Cap each snapshot's rise relative to the previous one, e.g. `p = min(spot, lastSnap × 1.1)`. For v4 pools without an oracle, don't offer lender loans.

### H3. The caller can sandwich buybacks and alliance buys in one transaction
- **Where:** LatchHub.sol:233-247, 251-257; price limits at 272-276 and 286; LatchAlliances.sol:178.
- **Cause:** the "at most about 1% move" limit is measured from the current `slot0`, and anyone can call `buyback`.
- **Scenario:**
  1. Push the token price up k× through the pool's existing liquidity.
  2. Add a narrow, deep position just above that price.
  3. Call `buyback`. The Hub spends the full `amount − tip` (25% of the pot) against the attacker's liquidity at about k× fair price, and the attacker also takes the tip.
  4. Remove the position and swap back.
- **Result:** the Hub loses about `A × (1 − 1/k)` per hour, so the pot drains within about a day. `Alliances.run` through `buyFor` has the same problem.
- **Fix:** set `sqrtPriceLimitX96` from a reference price (latest snapshot or time-weighted average × 1.01), not from `slot0`. Skip the buy, without advancing `lastBuy`, if spot is above the reference.

## Medium

### M1. The caller's tip is paid on the budget, not on what was spent
- **Where:** LatchHub.sol:239-246; LatchAlliances.sol:171, 195.
- **Cause:** `tip = amount × 0.5%` is paid even when `spent ≈ 0`.
- **Scenario:** a pool with no liquidity above spot, or a dead pool. Anyone calls hourly and collects 0.125% of the pot each time. That is about 3% a day and about 60% a month, with nothing bought. The alliance treasury leaks the same way.
- **Fix:** `tip = spent × TIP_BPS / BPS`.

### M2. Listings stay live after the seller borrows or claims
- **Where:** LatchLocks.sol:416-457, 224-231, 272-288.
- **Cause:** only an NFT transfer deletes a listing (`_update`). `borrow()` and `claim()` don't touch it.
- **Scenario:** the seller lists at a fair price, then claims the unclaimed rewards (the comments say those go to the buyer) and borrows the maximum: floor 50% plus lender 30% of the value above the floor. A buyer then pays the listing price for a position with no rewards and full debt. The seller can also re-`list` at a higher price, up to the buyer's `msg.value`.
- **Fix:** delete the listing in `borrow` and `claim`. Add `buy(id, maxPrice, maxDebt, minAmount)`.

### M3. The first lock, of any size, captures all pending rewards
- **Where:** LatchLocks.sol:155, 171.
- **Cause:** rewards that arrive while `totalWeight == 0` pile up in `pending`, and the next `lock()` distributes all of it to itself.
- **Scenario:** fees build up before anyone locks, or after every lock has expired. A bot locks 1 wei for 7 days and claims everything. This repeats whenever the weight returns to zero.
- **Related:** an ended lock keeps earning until someone calls `expire()` (LatchLocks.sol:238-248).
- **Fix:** stream `pending` out over a period (a reward rate), or route it to buybacks/floor, and require a minimum lock size.

### M4. One alliance member can block every run, then end up with the whole treasury
- **Where:** LatchAlliances.sol:176-188, 209-217.
- **Cause:** one `buyFor` reverting makes the whole `run` revert, and that member's steward controls when it happens. Ways it can revert:
  - the token reverts on transfer to Alliances, or its `balanceOf` reverts;
  - a v4 hook reverts;
  - `each == 0`.

  A member token's burn-transfer can also re-enter `Hub.deposit` and fund the alliance mid-run. That can underflow `spent` at line 191 and revert the run.
- **Scenario:** honest member A cannot leave for 30 days. When A leaves, `leave` sends the entire treasury, mostly A's money, to the last member's buyback pot, which is the malicious member's.
- **Fix:** wrap each `buyFor` in try/catch and return failed shares to the treasury. Track each member's contributions and split the remaining treasury pro rata when the alliance ends.

## Low

### L1. Floor per token can fall for tokens whose supply can grow
- **Where:** LatchHub.sol:366-400, 425-432; LatchLocks.sol:319-326.
- **Scenario:** a token whose owner can mint, or a rebasing token. The minter mints and redeems, taking floor that third parties deposited. Separately, when the floor price falls, `_settleFloor` caps `q` at `l.amount`, yet `floorSettle` still erases the full debt, so remaining holders' floor per token drops.
- Latch's own tokens only burn, so they are safe.
- **Fix:** record `totalSupply` at import. Block redeem and floor loans once supply has grown past it.

### L2. Read-only reentrancy during redeem for tokens with after-transfer hooks
- **Where:** LatchHub.sol:389-396.
- **Cause:** the burn address is credited before `c.floor` is reduced, so `floorPrice` reads too high mid-call.
- **Effect:** `liquidatable` sees too little value above the floor and can be forced true.
- **Fix:** expose the Hub's lock flag, and have `floorPrice`/`slowPrice` revert while it is set.

## Checked and fine
- **Hub balance:** equals Σ(buybackPot + floor) on every path: deposit, buyback, buyFor (v3 and v4), redeem, floorLend/Repay/Settle.
- **Lend:** `cash` matches exactly. Share rounding favours the pool. Per-token borrow shares never exceed the total.
- **Locks:** holds at least owed rewards + credits + pending (the remainder is rounding dust).
- **Alliance run refunds:** correct, because `receive()` only accepts payments from the Hub while `_running` is set, and no path pays Alliances outside `run`.
- **Swap callbacks:** the v3 callback guard (`_swapPool`) and the v4 `unlockCallback` guard (`msg.sender == manager && _lock == 2`) are sound.
- **Redeem and floor-settle rounding:** both keep floor per token from falling, given a fixed supply.
- **Payments and transfers:** `_payOrCredit` with 50k gas stops refused HYPE from blocking sales and auctions, and an NFT can't be moved during an auction.
- **Reentrancy:** I found no exploitable path across the four contracts beyond M4 and L2.

Files: `<repo>/evm/contracts/` LatchHub.sol, LatchLocks.sol, LatchLend.sol, LatchAlliances.sol
