# Security review v3 launcher

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

Security review of LatchRules / LatchTokenV3 / LatchPadV3, plus how they interact with the Hub and Locks. No edits made. Base dir: <repo>/evm/contracts. Everything below comes from reading the code. I wrote no PoC tests.

## HIGH

**H1. Sell Cooldown: anyone can block any holder's sells indefinitely, and it's cheap** (LatchRules.sol:98-99)
- On every BUY the rule sets `lastBuyAt[coin][to] = now`, and BUY covers any transfer from the pool, to any recipient.
- The attack: an attacker swaps a dust amount on the coin's pool (Uniswap `swap(recipient=victim, …)`) or calls `Hub.buyFor(token, victim)` with 1 wei of HYPE. Either one resets the victim's cooldown.
- Repeating that once per `secs` (at most 1 day) per victim means the victim can never sell or send. The cost is gas plus a 1% fee on dust.
- The victim's only ways out are Hub floor redemption, or locking in Locks and selling the NFT.
- The MOVE carry-over is safe, by contrast: the sender must already be out of its own cooldown, so it can only pass on an expired timestamp.
- Fix: weight the timestamp by amount, using `prev = toBal - amount`: `lastBuyAt[to] = (old*prev + now*amount)/(prev+amount)`. Use the same formula for the MOVE carry. `_record` needs `toBal` passed to it. Dust then moves the clock by a negligible amount.

## MEDIUM

**M1. Daily Sell Cap + No Dust permanently trap at least `min` tokens per wallet** (LatchRules.sol:130-134, 253-257)
- The cap is `bps` of the balance at the day's first sale, and the base resets every day. So with bps < 10000 a wallet can never sell its whole balance in one day.
- No Dust forbids leaving `0 < after < min`. As the balance approaches `min`, the sellable amount shrinks towards 0, and the last `min` (up to 0.1% of supply per wallet) can never be sold or sent.
- Daily Sell Cap on its own decays geometrically: at 1% a day, selling half takes about 69 days. That contradicts the "bounded time" promise at LatchRules.sol:10.
- Fix: always allow emptying the wallet when `fromBal <= max(cap, absolute floor ≥ NoDust max)`, or make the base sticky (linear exit within 10000/bps days). At minimum, the pad should refuse this combination when bps < 10000.

**M2. Rules only recognise the curve and the coin's own pool, so trading elsewhere skips the buy-side rules** (LatchTokenV3.sol:173-179)
- Any other AMM counts as a wallet: another Uniswap v3 fee tier, the v4 PoolManager (`take`), or any other DEX. Its transfers are classified MOVE.
- FOMO, Anti-Bundle and Holder-Gated only act on BUY, and Red Light never stops MOVE. So once someone seeds such a pool (a wallet→pool MOVE), all four are bypassed. The sniper fee and curve fee are bypassed too.
- Seeding is only blocked when the coin also has Venue Lock, Wallets Only or Allowlist.
- Fix: treat a MOVE from a non-7702 contract that isn't exempt as BUY (and to one as SELL) in the buy/sell modules. Or document it, or have the pad force Venue Lock or Wallets Only whenever those modules are chosen.

**M3. Third-party liquidity providers in the coin's own pool can be trapped**
- Removing liquidity or collecting fees is a pool→LP transfer, which counts as BUY.
- Holder-Gated: an LP who no longer holds `min` of the gate token can't withdraw. If the gate contract starts reverting, is upgraded, or burns gas (LatchRules.sol:180, a staticcall with no gas cap), the trap is permanent. `collect` sends both tokens, so the quote side is locked too.
- Allowlist: a holder who isn't listed (for example via an NFT or Locks transfer) can add liquidity (SELL is allowed) but can never remove it.
- FOMO pause (≤7d), Red Light (≤1h), Anti-Bundle and No Dust only delay withdrawal. LP actions also count as buys: they restart FOMO and set the Sell Cooldown.
- Fix: cap the gate staticcall's gas (e.g. 50k) and document the LP risk. Better: exempt `from == pool` when `to` is the position manager's collect recipient. That isn't detectable on-chain, so realistically: document, or don't apply Holder-Gated/Allowlist to `from == pool`.

**M4. The creator collects the sniper fee, so they can snipe their own launch at about 0.1%** (LatchPadV3.sol:292/302 with `_splitFee` 408-420)
- The full `feeNow` (up to 25%) is split by `creatorBps`. With creatorBps = 10000, the creator's own buys cost roughly the 0.1% Latch cut, while everyone else pays up to 25%.
- Fix: send the premium (`feeNow - feeBps`) only to burn, Snowball or rewards.

**M5. Locks is exempt, so it is a wallet-to-wallet path around the list rules and caps** (LatchTokenV3.sol:174, 230)
- The route: lock (wallet→Locks, exempt), then transfer or sell the NFT, then `withdraw(id, to=anyone)` (Locks→wallet, exempt).
- This bypasses Blocklist ("can never receive or send" becomes false), Allowlist, Wallets Only, Venue Lock, Daily Sell Cap, and also MAX_TX, WALLET_CAP and LOTS. The only cost is a 7-day delay.
- Fix: pass an "exempt" kind to the modules so the receive-side checks (Blocklist, Allowlist, Wallets Only) still apply to the wallet in exempt→wallet transfers. That can't trap anyone, because `withdraw` lets the owner choose `to`. Otherwise, document it.

## LOW / INFO

- **L1. Blocklist traps listed wallets**, which contradicts LatchRules.sol:10. A creator can also blocklist the pad, or the pool (its address is predictable before launch). That kills trading, but nobody can get in, so nothing is trapped. Consider refusing pad, pool and exempt addresses in the list.
- **L2. Contradictory settings aren't checked at launch.** A No Dust `min` above `maxTx` or `capStart` makes the coin unbuyable.
- **L3. No Dust view underflow.** `wouldPass` reverts (underflow at line 256) when `amount > fromBal`, so `wouldRefuseRule` reverts instead of returning an index. Same for a self-transfer edge case.
- **L4. Red Light status on an unconfigured coin.** `status()` divides by zero for a coin that was never configured.
- **L5. Red Light can line up with HOURS/WEEKDAYS.** With open + closed = 86400 and closed = 1h covering the only open hour, the coin can never trade. If the cycle drifts slightly off 24h, the coin gets only tiny windows for weeks. Buys and sells are blocked equally, so this is not a trap for buyers. Worth validating at launch.
- **L6. Time rules still apply to exempt burns** (LatchTokenV3.sol:220 runs before the exempt return at :230).
  - During a LOCKUP, Hub→DEAD burns fail. `_burnOrHold` then adds to `held` permanently, with no retry (LatchHub.sol:344-349), and those tokens dilute `floorSupply`. Alliances burns fail the same way.
  - Locks withdraw/settleFloor and Hub redeem wait out HOURS/WEEKDAYS/LOCKUP, but that is bounded (≤90d / ≤1 week).
  - Fix: `&& !(exempt[from] && to == DEAD)` on the LOCKUP check only. Don't allow user→DEAD, or Hub redemption becomes a lock-up bypass.
- **L7. Anti-Bundle grief.** Dust bought to a victim stops them buying for up to 1h.
- **L8. Sniper fee scope.** It also applies to sells. It only applies on the curve: on HYPE pairs the pool can be created and seeded seconds after launch (the launch fee fills snowballPot, lastRollTime = 0), and it trades at 1%. It's thin, but it is a bypass.
- **L9. Wallets Only** can be bypassed by a contract during its constructor, or via Locks `withdraw(to=contract)`.

## Verified sound

- **Module state can't be corrupted.** State is keyed by `msg.sender`, configured once, with no admin. Calling `configure` or `check` from another address only touches that address's own entry, so one coin can't corrupt another's.
- **Launch is safe.** Clone + initialize happen in one transaction and the implementation is disabled. Rule ids are bounds-checked and duplicates refused. The Launch struct compiles under viaIR. Blocklist/Allowlist configure costs about 4.5M gas at most, which fits.
- **The pad's own flows are never touched by modules.** Pad↔pool is kind 0 and passes the claims check, so the Snowball roll (swap, NPM mint/increase pulling from the pad, collect) works. `buyBurn` and LOTS rolls use `_curveBuy` + `padBurn` (to = 0), with no transfer, so FOMO and Red Light can't block them. `payout` pays the quote token, and `pairable` refuses v3 coins with modules as quotes. `padPull` only pulls from the seller.
- **Hub, Locks and Alliances flows run no module code.** This covers Hub buyback pool→Hub, Hub→DEAD, redeem user→DEAD, Locks lock/withdraw/settleFloor, and Alliances `buyFor`/`_burn`. Their gas-capped calls (BUY_GAS, BURN_GAS) are safe from module gas.
- **Locks NFT moves don't touch the coin.** Marketplace sales and liquidation auctions only move the NFT.
- **No reentrancy.** Modules are a fixed library. Holder-Gated calls the gate through a view interface, which compiles to STATICCALL, both at configure and at check.
- **Holder rewards.** The exempt contracts are excluded by the code-size check, and `_circulating` is unchanged.
- **Fee math.** The sniper fee falls monotonically from sniperBps to feeBps and never exceeds 25%. Curve solvency is unchanged (fee on top for buys, taken from gross for sells). The Latch cut is 0.1% of volume, capped at the fee, and the split never exceeds BPS.
