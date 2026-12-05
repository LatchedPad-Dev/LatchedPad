# Security review Snowball contracts

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

**Security review: LatchPadSnowball / LatchTokenSnowball** (read-only; no files edited)

I found one real issue (high), one regression from v1 (low-medium), and two low or informational items. The rest checks out.

**H-1: Rolls revert once the pool is deeper than a roll can move. Anyone can trigger this cheaply.** LatchPadSnowball.sol:345-376
- Each roll's `_curveBuy` raises the curve price by about 0.03% in sqrt terms. That makes `target != sp`, so the pad always swaps with exact input and price limit `target`.
- If the pool can't reach `target` with that input, the swap spends all of it. `spareWhype` (or `spareTokens`) drops to 0, and the gap stays inside the 1% tolerance.
- `increaseLiquidity`/`mint` then runs with one side at 0. `getLiquidityForAmounts` returns 0, and `UniswapV3Pool.mint` has `require(amount > 0)`, so the whole roll reverts.
- **Happens on its own:** with full-range liquidity, the pad's half-roll catches up only while the pool's WHYPE reserve is below the curve depth (virtual + real HYPE). As the snowball grows, rolls start to fail and never recover.
- **Griefing:** an attacker places concentrated liquidity a little around the curve price. Narrow ranges give it the depth of a much larger full-range position for a fraction of the capital. Every roll then reverts. The attacker keeps their capital and earns 1% fees, and arbitrage won't remove the position because it sits inside the roughly 2% fee band between pool and curve.
- `snowballPot` HYPE has no other way out.
- Tests miss this because the pool is always shallow in them.
- **Fix:**
  - Swap only when the gap is above the tolerance. Inside the tolerance, add at the pool's own price.
  - If either spare is 0 after the swap, return early.
  - Also put the NPM call in try/catch, or check beforehand that the liquidity is non-zero, so dust leftovers can't revert it.

**M/L-2: Whole-lot (LOTS) buybacks move the price twice as fast as v1.** :297-301
- v1 burned at most 0.03% of depth per hour, about 1.44% of price per day. That was below the 2% round-trip fee, and the v1 audit relied on it.
- LOTS rolls now spend `rest` (about 0.06% of depth), about 2.9% per day. Buying, holding through a day of buybacks and selling becomes profitable. That value comes out of the pot.
- **Fix:** cap LOTS rolls at `ROLL_MAX_BPS/2` of depth.

**L-3: The wallet cap can be bypassed as economic exposure through LP positions.** LatchTokenSnowball.sol:155
- The pool is exempt from the wallet cap, so a whale can deposit single-sided WHYPE and let other people's sells fill the position with coins well past the cap.
- They can only withdraw up to the cap, but they hold the price exposure. This is a design note, not a theft.

**Info:**
- **Coins that haven't opened yet:** `rollQuote` reports `ready`, but the roll reverts because OPEN_AT is checked before the pad<->pool exemption (:141-142). It costs keepers gas and nothing else.
- **Price-math overflow:** `curveSqrtPriceX96` overflows in `mulDiv` once the price ratio passes 2^64, so the `MAX_SQRT` clamp can never be reached. With the configured 5-500 HYPE virtual depth and supply up to 1e36, the price can't get there. It would matter only if those parameters change.

**Checked and found safe:**
- **Accounting:** every path keeps the books in step with balances.
  - HYPE: tip + half + wrapped half = `hype`.
  - Coin: tokens move from `tokenReserve` to `spareTokens` with no transfer.
  - Collect, swap and mint each update spares from the amounts Uniswap returns.
  - The callback can't underflow, because an exact-input swap never pays more than `input`.
- **Swap callback:** it is gated to `_rollingPool`, which is only set inside the `nonReentrant` roll. `data` always comes from the pad.
- **Reentrancy:** everything called during a roll (token, WHYPE, factory, pool, NPM) is trusted, and the tip is paid last.
- **NPM approvals:** set to the exact amount and reset to 0 in the same call. The NPM's payer is always `msg.sender`, so nobody else can spend them.
- **Sandwiching:** the pad only ever buys below the curve price or sells above it.
  - Moving the pool in the same block costs the attacker their own round trip.
  - Moving the curve one second earlier costs 2x1% fees. The gain is capped by the spares, about 0.03% of depth.
- **Pre-created or mispriced pool:** handled, and costs the attacker money.
- **Pool address and ordering:**
  - `poolFor` matches the CREATE2 formula, and `deploy-snowball.mjs` checks it against Elysium's factory, along with the hash and spacing 200.
  - token0/token1 ordering is correct in the price, `zeroForOne`, input selection, callback and outputs.
  - Ticks of ±887200 sit on spacing 200 and inside the allowed tick range.
  - `MIN_SQRT`/`MAX_SQRT` are valid limits for both `initialize` and `swap`.
- **Rule exemptions:** they can't be abused.
  - pad<->pool transfers only happen through the pad's own swap callback, collect, or NPM pulls during a roll.
  - During a lock-up, holders still can't send to the pool or the pad.
  - Other pools and fake pools get no exemption.
  - Hours, weekdays, max-tx and lot rules still apply to transfers between users and the pool.
- **Position:** no function can remove it. Only the NPM can deliver the NFT, and NPM mints without a safe-transfer callback.

The full report is under 600 words, as requested.
