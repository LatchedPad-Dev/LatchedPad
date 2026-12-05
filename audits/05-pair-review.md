# Security review pair contracts

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

## Security review: LatchPadPair / LatchTokenPair (read-only, no files changed)

I found one high, two medium, one medium-low and three low issues. Lines are cited from the current files.

**1. HIGH: a pair coin with a MAX_TX rule permanently locks funds.** `pairable()` at LatchPadPair.sol:93/165 allows MAX_TX. Every payment out of the pad is all-or-nothing:
- `claimCreatorFees` (504) pays the whole `creatorOwed`.
- `sweepTreasury` (515) pays the whole `treasuryOwed[X]`, which is shared across every curve paired with X.
- The payout tip (373) is a hard send.

Scenario: X has maxTx = 1,000. Once a creator's owed X goes over 1,000, their claim reverts forever. The treasury's X balance gets stuck the same way. Holder shares over maxTx soft-fail and stay in the pot, so the pot only grows. Once 0.5% of it is over maxTx, `payout` reverts forever. Roll's swap (444) and mint (462, inside try/catch) also stop once the spares are over maxTx. **Fix:** add MAX_TX (bit 1) to `UNSAFE_PAIR_RULES`, or pay in chunks with partial claims.

**2. MEDIUM: rewards leak to pools and contracts.** `_excluded` (LatchTokenPair.sol:226) only covers the coin's own 1% pool. If Y is paired with X from this pad, Y's pool holds a lot of X. It joins X's member list and earns X's rewards. In WHYPE that becomes a WHYPE transfer to a Uniswap pool, which is lost for good. Other fee tiers and third-party contracts leak the same way, and anyone can `register()` them. **Fix:** the pad records the pools it creates and payout skips them, leaving their share in the pot. Better still, make rewards pull-based.

**3. MEDIUM: the member list can be filled with dust.** The threshold is fixed at the start of a window, but circulating supply can grow during it. In the launch window circulating is 0, so the threshold is 1 wei (line 220). An attacker sends 1 wei to 120 wallets and fills the list. When the list is full, `_add` drops new members silently (263). The first settle can only run in window L+2. Real buyers are locked out for about an hour while the attacker's own early wallet takes the whole pot. Later windows can be gamed the same way: park coins in an out-of-range LP before the boundary, which costs only gas, then withdraw and fill the list. **Fix:** require `max(threshold, _circulating()/100)` (live) to join, and when the list is full, replace a member who is below the threshold.

**4. MEDIUM-LOW: return-bomb in `_send` (line 286).** `(bool ok,) = to.call{gas:50_000}` still copies the returned data into memory. With 50k gas a receiver can return about 130 KB. Copies pile up across the loop and memory cost grows quadratically. Around 25–30 qualifying contract wallets (about 25% of float) push `payout` past a 32M block, and payouts freeze for as long as they hold. **Fix:** make the call in assembly with no returndata copy, or pay WHYPE / use pull claims.

**5. LOW: HOURS/WEEKDAYS/OPEN_AT on a pair coin.** Y's buys, sells, rolls and payouts revert while X is closed. Payout reverts as a whole, including settle, so windows are skipped and the pot rolls forward. This is temporary and nothing is permanent. Document that Y inherits X's trading hours.

**6. LOW: `quote == latch` skips the claims check (line 163).** The deploy script only checks LATCH's symbol. If LATCH is itself a Latch-pad coin, confirm it has no cap, lock-up, lot or max-tx rule.

**7. INFO:** the creator's exclusion from rewards is bypassed by moving coins to a second wallet.

**Threshold manipulation (selling to the pad, LP parking): low.** The threshold only decides who qualifies, and payouts are pro rata to minimum balance, so splitting a balance gains nothing.

**Checked and found safe:**
- **`_roll`/`_lowIn`:** correct across idle windows, joins in the current or a previous window (low 0 until the next full window), and settles that were skipped.
- **Dip then re-rise:** a member who dips is either removed and re-added with low 0, or kept as owed with the dipped low. Either way, nobody is paid for a window in which they went below the threshold.
- **Double counting:** moving coins between wallets, including after the boundary and before settle, never counts the same coins twice.
- **Self-transfers:** skipped. Pad and pool are excluded. Burns leave circulating supply unchanged.
- **Flash loans:** can't span a window. The threshold is taken from the state before the window's first transfer.
- **settle():** loops over at most 120 members with no external calls. The backward swap-and-pop removal is correct.
- **Accounting:** buy, sell, `_splitFee`, `_curveBuy`, spares and `_pull`'s balance check all match the books for every pair type. A coin from this same pad keeps separate books, and no raw balances are used. Pairs can't form a cycle.
- **pairable():** can't be fooled. The pads are immutable and the `Curve`/`Claims` layouts match v1 and Snowball.
- **Reentrancy:** pair tokens are trusted code, every function that moves value is `nonReentrant`, and the swap callback only accepts the pool being rolled.
- **HYPE handling:** the `receive()` guard works with a WETH9-style 2,300-gas withdraw. Because of the 63/64 gas rule, a caller can't starve one holder's soft send.
- **Gas:** payout to 120 HYPE holders is about 5M plus about 1M for settle. Transfers cost roughly 20–60k more.
