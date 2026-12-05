# Second review of fixed Snowball

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

**Security review: LatchPadSnowball.sol and LatchTokenSnowball.sol (read-only, no files edited)**

There are no critical or high findings. Fixes (a), (b) and (c) are correct and complete.

**The three earlier fixes**
- **(a)** The swap now runs only when the pool is outside the band (Pad:347). Exact-input with `target` as the price limit cannot overshoot. If one side is 0 it returns early (367). A dust add or a zero-liquidity revert is caught (375-383). After that, spares and approvals stay consistent: `u0`/`u1` stay 0 and both allowances are reset to 0 (387-388).
- **(b)** `rollQuote` halves the cap for whole-lot coins (Pad:222), and `roll` uses that quote.
- **(c)** The pad-to-pool and pool-to-pad exemption is now the first line of `_check` (Token:138). It covers every transfer a roll makes before OPEN_AT: mint, swap and collect.

**Answers to your other questions**
- **`_rollingPool`:** it is never left set. It is set and cleared in the same frame (353-355), the swap is not inside try/catch, so any revert also undoes it, and `roll` is `nonReentrant`.
- **Extraction:** pot HYPE can only leave through `roll`. Spares can only leave as positions the pad owns.
- **Rule dodges:** none on the user side. Every pool-to-user and user-to-pool transfer is still checked.

**M-1 (Medium): the correction swap spends all accumulated spares, priced against a curve spot price that can be moved one second earlier.** Pad:351-354.
- **Scenario:** take a coin with `feeBps` of 2%. Arbitrage then only pulls the pool to within about 3% of the curve, which is outside the band. Each hourly roll spends one side and returns at 361 without adding, so the other side builds up. After about a week, `spareTokens` is roughly 5% of depth.
- **Attack:** in second T the attacker sells a bag on the curve, pushing its price 10% down. In T+1 they call `roll`, and the pad sells all of `spareTokens` into the pool down to the depressed target. The attacker then buys those coins from the pool and buys back on the curve.
- **Cost to the pad:** about S × 5%. The attacker's cost is about 2 × `feeBps` on the bag. The "only buys below or sells above the curve" guarantee holds only against a curve price that hasn't been manipulated.
- **Fix:** cap the swap input at this roll's `rest/2`, or at a fixed bps of depth. Optionally also require the curve to be untouched for a few minutes before a roll.

**L-1 (Low): gas DoS on the first roll.** Pad:340-361.
- The token address is CREATE(pad, nonce), so the pool address can be predicted before launch.
- **Scenario:** an attacker creates and initializes the pool at an extreme price. They then place about 2,000 dust WHYPE-only positions, one per tick spacing; these need no coin and can be added before launch.
- The pad's correction swap would then cross every one of those ticks and exceed the block gas limit. Before OPEN_AT, nobody else can move coin into the pool to repair it, so rolls stay stuck until OPEN_AT (at most 30 days). After that, anyone can swap the price back by hand.
- **Fix:** limit how far the price can move per roll, for example to about 64 tick spacings, so every roll makes bounded progress.

**L-2 (Low): 63/64 gas griefing on the try/catch.** Pad:375-388, 314.
- After the catch, the code needs roughly 15-25k gas. To starve the call, the callee would need more than about 1M gas, while mint takes about 0.6M and `increaseLiquidity` about 0.2M. So it is not exploitable today, but the margin is only about 1.5x.
- A successful grief would skip the add while the caller still collects the tip.
- **Fix:** add `if (gasleft() < 1_500_000) revert` before the `try`.

**Informational**
- **Stray funds:** anyone can send coins to the pad through the exemption at Token:138, for example a swap or NPM collect with recipient = pad. They are stranded, which is harmless. If the NPM ever holds ETH, it pays WHYPE on the pad's behalf, which leaves surplus that isn't tracked.
- **Wrong NatSpec (Pad:48):** it says whole-lot coins "can't trade in a pool". A third-party pool can trade exact lot multiples, though the rules still hold for users.
- **Large LP holdings:** `to != pool` (Token:156) lets a whale hold coin above the wallet cap in an LP position. The cap is still enforced when they withdraw.
- **Overstated stats:** `rolledHype` (310) and the `Rolled` event count HYPE that is still sitting in spares.
- **Deployment check:** if `poolInitCodeHash` or the factory address is wrong, every non-lot roll reverts permanently (341). Check both on Elysium before go-live.
