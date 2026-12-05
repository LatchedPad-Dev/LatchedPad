# Independent review of $LATCHED setup

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-02. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

**Verdict: GO WITH FIXES.** I found no way to steal or lock funds in the pad, the zap or the token. Fix #1 before funding the key. Decide #2 before deploy, because the rule library can't be changed after it.

## Findings

**HIGH 1. The runner uses the deploy key and keeps running during the deploy.** Files: `go-live-v3.sh:7-8`, `runner.mjs:24`, `deploy-v3.mjs:44-47,73`.
- The runner signs with `keys/deployer-mainnet.key`, the same key the deploy uses.
- `go-live-v3.sh` deploys first and only restarts the runner afterwards.
- Once you fund the key, the runner's next 30s poll starts sending its backlog: hub pokes, payouts, rolls.
- Any runner transaction landing between the deploy's 15 transactions shifts the nonce. The deploy then stops with "landed at X, expected Y", leaving a half-finished deploy and wasted gas. The runner also spends from the 0.3 HYPE (up to 0.03/day).
- Fix: run `systemctl stop latch-runner` before the deploy and start it again after.

**MEDIUM 2. Anyone can keep the FOMO window open almost for free.** Files: `LatchRules.sol:94-96`, `LatchPadV3.sol:289`.
- Every buy of any size restarts the countdown. A buy of 1 token-wei costs about 2 wei of LATCH (cost 1 + ceil fee 1), plus gas.
- So a bot buying every 10 minutes means buying never pauses, which empties rule 3.
- Fix: in `_record`, only restart the countdown when the buy is at least a minimum size (for example, a stored `minBuy` per coin).

**MEDIUM 3. Most buyers will never earn LATCH.** Files: `LatchTokenV3.sol:352-358,394,428`, `LatchPadV3.sol:443-459`.
- Rewards go only to wallets holding at least 1% of circulating supply (supply minus pad, pool and burn address) for a whole 30-minute window. At most about 100 wallets can qualify at once.
- 1% of circulating is never more than 10M and the cap is 20M, so the cap never blocks qualifying. The two only interact in that the 1% bar keeps the payee list small; the 120-slot list (`:87`) evicts members who fall below the bar.
- Zap buyers are treated exactly like direct buyers: coins go from the pad straight to their wallet, so `_track` sees the same transfer.
- The creator (the deploy key), the pad, the pool, the treasury, the burn address and every contract (including the zap and the Hub) are excluded (`:313`).
- Holders get 0.36% of volume (40% of the 0.9% left after Latch's 0.1%).
- The site captions and "so new people can earn LATCH" overstate this. Reword them.

**LOW 4. "Only Montra people can buy" is not enforced.**
- Anyone holding LATCH from any source can buy (`LatchPadV3.sol:389`).
- `buyFor` (`:373`) is open to any contract, so any router can buy LATCH elsewhere and deliver LATCHED to the signer.
- Montra is just the route the site's zap uses.

**LOW 5. Latch-only, venue lock and the 2% cap only bind plain wallets.**
- Transfers between two contracts are kind 0, so no rule module runs (`LatchTokenV3.sol:203`). A contract can buy via `pad.buy`, then move coins to other contracts or seed another pool that only contracts can trade.
- Transfers from exempt Hub contracts skip the cap check (`:255`).
- The 2% cap is per wallet, so multiple wallets get around it.
- Wallets can never receive from those side routes (BUY not from the pad is refused).

**LOW 6. The site shows "passes every rule" when FOMO has closed buying.** Files: `coin.js:113`, `:268-293`.
- The direct pay-with-LATCH path checks `wouldRefuse`, which covers only the 7 built-in rules, not the modules. With FOMO closed, the user sends a LATCH approval and then the buy fails.
- No FOMO countdown or "paused" state is shown, although `RuleFomoBuys.status()` exists.
- Fix: also call `wouldRefuseRule`, and display `status`.

**LOW 7. The runner never sweeps Latch's 0.1% from the v3 pad** (`runner.mjs:239-245`). `state.sweptAt` is shared across pads, so the pair pad's daily sweep blocks the v3 pad's. The LATCH stays in the pad and a manual `sweepTreasury` still works.

**LOW 8. Zap exact-amount mode can be sandwiched** (`LatchZap.sol:83,107`). With `tokensOut>0`, all the HYPE is swapped with no price limit, and the surplus LATCH refunded is unprotected. The site always uses spend-all with a 1% `minTokens`, which is protected.

**LOW 9. `buyFor` and the zap revert for Safe, 4337 and sponsored 7702 wallets** (`to == tx.origin`). Those wallets can still buy directly with LATCH.

**NOTES**
- **Launch fee:** the launch needs the 0.1 HYPE launch fee (`GO-LIVE.md`), plus launch gas, on top of about 0.016 HYPE for the deploy.
- **Keys:** creator, treasury and runner are all the same server key.
- **Site config:** `config.js:35` has `V3PAD = null`. It must be set and the site redeployed before `MODE=live`. If it isn't, the v3 section stays hidden and the Playwright run times out; that is a safe failure.
- **DRY run:** suggest making DRY mode print the decoded `launch` arguments.
- **Zap read-back** (`deploy-v3.mjs:89`) skips `manager` and `tickSpacing`.
- **REHEARSE record:** the rehearsal file is written with `chainId: 99901` inside (`:90`). That is cosmetic only.
- **Tests:** `v3.test.mjs` has no tests for `buyFor` or the zap; only the fork test covers them.
- **DexScreener** will chart the LATCHED/LATCH Snowball pool, which only ever trades when the pad rolls.

**Verified OK**
- **Zap:**
  - The `_lock` guard also blocks re-entry through the HYPE refund.
  - The callback accepts only the manager, and only while `_lock==2`.
  - Approval is reset to 0 after the buy, and leftover LATCH and HYPE are refunded.
  - A coin that doesn't exist, or isn't LATCH-paired, is refused (`BadCoin`).
  - A closed FOMO window or a hit cap reverts the whole transaction, so the HYPE comes back.
  - The fork test asserts the zap ends with zero LATCH and zero HYPE.
- **Partial `curves` interface:** declaring only 5 of the 26 return fields is safe in 0.8. The decoder requires at least that much return data and ignores the rest.
- **Spend-all rounding:** I worked through the bound: cost plus fee is at most `got + 1`, so the step-down always covers it except for dust-sized buys.
- **`buyFor` on HYPE pairs:** excess HYPE is refunded to the caller, as it should be.
- **v4 pool check:** the PoolId/extsload slot math matches `LatchHub.sol:414-415` and `LatchBuyback.sol:93,100` (slot 6).
- **REHEARSE mode:** it can't write the mainnet record (the chain must be 31337 and the file name is chosen by mode).
- **Read-back checks** after the pad and the zap are present.
- **Selling** always stays open.

**Site vs fork test parameters:** they match, read from `record-launch.cjs` plus the `launch.html` defaults:
- supply 1B
- flags 2, cap 2%/2%, ramp 0
- quote LATCH, depth 100 → totalSupply/100
- fee 1%, creator 30 (default), rewards 40, burn 10
- sniper 0
- FOMO 10/60 min → 600/3600
- metadata URI

The one difference is rule order: the site sends ids `[0,8,11]` (page order), the test `[0,11,8]`. Only the index in `RuleRefused` errors changes.

## Point-by-point (A)

| Point | Status | Proof / caveat |
|---|---|---|
| 1. Paired with LATCH, holders earn LATCH | Partly | Pair: `LatchPadV3.sol:192`, `launch.js:125-127`. Rewards only for holders of ≥1% of circulating (≤~100 wallets), `LatchTokenV3.sol:357,428` |
| 2. Only Montra people can buy | Partly | Buying needs LATCH (`LatchPadV3.sol:389`) or HYPE via the zap through Montra (`LatchZap.sol:107`). LATCH from anywhere, or any router calling `buyFor`, also works |
| 3. FOMO-only | Delivered, weak | `LatchRules.sol:79-96`; selling stays open. Dust buys keep it open (#2) |
| 4. 2% cap | Delivered per wallet | `LatchTokenV3.sol:258`. Multiple wallets or the exempt Hub path get around it |
| 5. Buy with HYPE on latchedpad, earn | Delivered | `LatchZap.sol:79-91`, `coin.js:100-104,142`. Earns exactly like a direct buyer, subject to the 1% bar |
| Latch-only | Delivered for wallets | `LatchRules.sol:345-348`; Snowball pool untradeable (fork test line 143) |
| Venue lock | Delivered for wallet-to-wallet | `LatchRules.sol:284-286`; contract-to-contract not covered (`LatchTokenV3.sol:203`) |
