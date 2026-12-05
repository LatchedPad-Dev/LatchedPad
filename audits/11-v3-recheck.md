# Recheck v3 launcher fixes

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

Re-check of LatchRules.sol, LatchTokenV3.sol and LatchPadV3.sol. No edits made. Fixes 3, 5, 6 and 8 are sound. Fix 2 adds one critical issue and three smaller ones. One older trap also turned up.

**New issues**

**A. Critical: any contract that trades on the curve or the pool skips every module.** LatchTokenV3.sol:186-193, `_kind`.
- pad or pool → a non-wallet contract returns kind 0, and so does contract → pad or pool. Modules never run for kind 0 (`if (k != 0)` at :269).
- Scenario: a bot or sniper contract calls `pad.buy` / `pad.sell` (padPull from the contract to the pad). FOMO, red light, allowlist, anti-bundle, holder-gated, sell cooldown and daily cap are all skipped. A blocklisted contract also trades freely.
- WalletsOnly is bypassed the same way: the pad sends to a contract as kind 0, so the "all kinds" refusal never runs.
- exempt → non-wallet contract is also kind 0. A lock withdrawn to a contract skips Allowlist, Blocklist and WalletsOnly, which undercuts fix 4.
- Before fix 2, contracts were classed like wallets here, so this is a regression.
- Minimal fix: only pad↔pool, and anything into an exempt contract, stay 0. pad/pool → any non-exempt address is BUY. Any non-exempt address → pad/pool is SELL. exempt → anything other than pad/pool is RECEIVE (`if (exempt[from]) return tv ? 0 : RECEIVE;`). Only contract↔contract with neither side pad/pool stays 0; document that as a gap that WalletsOnly closes.

**B. Anyone can trigger fake buys and grief FOMO and anti-bundle.** LatchRules.sol:89-91 and :173-181, now reachable through LatchTokenV3.sol:192.
- Any contract → wallet transfer now counts as a BUY, including `transfer(victim, 0)` or 1 wei from a throwaway contract.
- FOMO: these keep resetting `lastBuy`, so the pause never comes.
- Anti-bundle: front-running a victim's buy with a 0-wei "BUY" to them sets their `lastBuyAt`. Repeated, this blocks them from buying indefinitely, for gas only.
- Fix: skip modules when `value == 0`. Also, in FomoBuys `_record` and AntiBundle `_ok`/`_record`, count only BUYs where `from == coin.pad() || from == coin.pool()`. A tiny swap on the pool with the victim as recipient can still do this, but it costs a real swap (that was already true).

**C. VenueLock can be bypassed with a forwarder.** LatchRules.sol:273-275.
- Wallet A → any contract is now SELL, and contract → wallet B is BUY. Neither is MOVE, so a trivial forwarder contract moves coins wallet to wallet.
- Fix: `if (kind == RECEIVE) return true; return from == pad || from == pool || to == pad || to == pool;` with pad and pool read from the coin.

**D. Allowlist can be bypassed through contracts.** LatchRules.sol:246-248.
- Wallet → any contract is SELL, which the allowlist always passes. So any unlisted contract (a Safe, a bot) can receive coins.
- With fix A, buys from pad/pool to a contract become BUY and get checked. Contract ↔ third-party contract remains open unless WalletsOnly is also picked. Document this, or make Allowlist pass SELL only when `to` is pad or pool.

**Older issue, not from these fixes**

**E. Daily sell cap plus whole lots can trap holders.** LatchRules.sol:136-140.
- The cap is max(bps × balance, supply/1000) and lot can be up to the whole supply. Example: lot = 1% of supply, bps = 10%, holder has 5 lots. The cap is 0.5 lot, so they can never sell a whole lot.
- Nothing cross-validates modules against the claims.
- Fix: in `_cap`, if the coin's claims have the LOTS flag set, raise the cap to at least `lot`. Alternatively, have the pad refuse this combination at launch.

**Minor**
- A blocklisted wallet can still send into exempt contracts (for example, the Hub floor). `exempt[to]` returns 0 before any module runs (LatchTokenV3.sol:187), which contradicts "can never send". Only matters if that wording is meant strictly.
- RECEIVE isn't recorded by SellCooldown (:111-114). Buy → deposit to lock (kind 0, unchecked) → withdraw elsewhere skips the cooldown. Whether that matters depends on whether locks can be instant or have a transferable recipient; I didn't check the Hub code.
- HolderGated's `configure` probes `balanceOf` without the 50k gas cap (:193), so a gate token costing over 50k makes the coin unbuyable. Only the creator is affected; probe with the same cap.

**Items confirmed sound**
1. `_blend`: amount weighting is correct and can't overflow. 0 or 1-wei sends barely move the clock. MOVE carries the sender's clock forward. Self-transfers leave the clock unchanged.
2. Module handling of kinds 1-4 is right: RECEIVE is checked only by Blocklist, Allowlist and WalletsOnly, plus NoDust on the receiver side (it returns early at :291, so the sender side is skipped). The pad's own flows are all pad↔pool and return 0 in both `_check` and `_kind`: roll's collect (pool→pad), swap and callback (pool→pad, pad→pool), and NPM mint/increase (the pool pulls from payer = pad, so pad→pool). Hub flows into exempt contracts return 0.
3. `_splitFee`: `base` uses the same ceil rounding as `quoteBuy`/`quoteSell`, so there's no premium when `feeNow == feeBps`. The sniper premium goes to `burnPot` on both buy and sell.
4. exempt → wallet is RECEIVE and gets checked. The gap for exempt → contract is covered in A.
5. Daily cap: minimum 10% a day and a floor of supply/1000 a day give a bounded exit, and it combines fine with NoDust. LOTS is the exception (E).
6. HolderGated's assembly is memory-safe: the return data goes to scratch 0x00-0x20, and it returns `ok && size >= 32 && v >= min`. `initialize` order is right: pad and pool (:128-130), then exempt (:138), then mint (:140), then configure (:141-145). Blocklist's `pad()` / `pool()` / `exempt()` callbacks and NoDust/DailySellCap's `totalSupply` all see final values.
7. WalletsOnly doesn't trap holders. Pad sells go wallet → pad. Uniswap router swaps pull user → pool directly through the callback or Permit2. Hub deposits return 0. Its only gaps are the kind-0 paths in A.
8. LOCKUP: exempt → DEAD burns get through and open nothing else.
