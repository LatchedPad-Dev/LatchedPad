# Review 19: attack review of v5, the vault ports and the review 18 fixes

Date: 2026-12-04 (UTC). Reviewer: an AI agent (Claude), separate from the code's author. Read-only on the repo: no contract, script or test was changed. Only new files are this report and `audits/poc/19-*.mjs`.

**Scope**
- `evm/contracts`: `LatchPadV5.sol`, `LatchPadV5Base.sol`, `LatchPadV5Ext.sol`, `LatchTokenV5.sol`, `LatchRulesV5.sol` (`RuleWalletsOnlyV5`), `LatchRules.sol` (as v5 uses it), `LatchBuybackV2.sol`, `LatchLendV2.sol`, `LatchZap.sol`, `LatchDrop.sol`.
- `pq/contracts`: `LatchPQVault.sol`, `LatchPQVaultFactory.sol`, `LatchLMS.sol`, `LatchCanary.sol`, focused on the egress ports and the no-code check in `_egressNative`.
- Off-chain: the BuybackV2 section of `evm/scripts/runner.mjs`, `scan/dropwallets.mjs`, `/drop/snapshot` in `scan/server.mjs`, `evm/scripts/check-ports.mjs` (same file as `pq/scripts/check-ports.mjs`).
- The review 18 fixes, attacked directly: BuybackV2's poked reference and `BuySkipped` path, LendV2's vault refusal, the restored no-code checks, the drop-list changes.

**How it was run**
- Code at HEAD `7112e77` (`6006aad` plus a change to `tools/make-public.sh` only). The copies on ops-host were checked byte-identical (md5) to the local files before use: `cp -a /tmp/v5 /tmp/attack`, `cp -a /srv/latch-pq /tmp/attack-pq`. `/tmp/v5` and `/srv/latch-pq` were not touched.
- Each PoC starts its own hardhat node and kills it on exit: private chains on 18611 and 18613, private forks of Elysium mainnet (`FORK_URL=https://rpc.elysium.kinetiq.xyz`, latest block at run time) on 18612 and 18614. Every chain was checked to be 31337 before anything was sent. Throwaway keys only, gas price 0. Nothing was sent to Elysium. Port 18559 was not used. No node was left running (checked with `ps` at the end).
- No file under `/srv/latch/keys` or any `*.key` file was read.

## Verdict

I found no way to steal funds from the v5 pad, the token or the vault, and no way to bypass a coin's rules through the v5 wallet test. Two of the review 18 fixes can be got around, and one design guarantee is weaker than stated:

- **LendV2 (M-1).** The vault refusal checks the code hash `to` has *now*. A vault's address is known before it is deployed, and the launch page hands such addresses out. Shares moved there are locked once the vault is deployed, exactly as in review 18's M-1. Proven.
- **BuybackV2 (L-1).**
  - The reference price can be set to any value in one transaction: push the price, `poke`, push it back. Nothing has to be held across a block.
  - Any caller can make a buy skip its swap in one transaction for about 0.06 HYPE, every 15 minutes. Repeated, no LATCH is ever bought and all of the buyback's HYPE goes to lockers. Proven on the fork.
- **Stages (L-2).** `STAGE_HOLD` assumes someone can sell during the 10 minutes. A coin's own time rules can make that impossible, and then a buy placed just before trading closes moves the stage for the cost of the fees. Proven.
- **Port checker (L-3).** It still passes nine more kinds of value-moving code. Proven.

Plus notes (N-1 to N-6). Severity assumes the contracts are deployed as `deploy-v5.mjs` intends. LendV2 is not deployed.

## Findings

### M-1. LendV2's vault refusal can be bypassed with a vault's counterfactual address; the shares are then locked for good

- **Where:**
  - `evm/contracts/LatchLendV2.sol:136-142`: `transferShares`; `:138` checks `to.codehash == vaultCodeHash`.
  - `pq/contracts/LatchPQVaultFactory.sol:39-41` (`vaultAddress`, CREATE2) and `:49-57` (anyone may `deploy` any valid policy).
  - `pq/contracts/LatchPQVault.sol:83` (`LEND` immutable) and `:340-342` (`LEND_WITHDRAW` only calls `ILend(LEND).withdraw`).
  - WRITEUP 4.3 ("counterfactual vault payees in the launch page"); `pq/test/fees.fork.mjs:58` ("the seat earns before the vault exists (counterfactual payee), then anyone deploys it").
- **What goes wrong:**
  - Review 18's fix refuses `to` when its code hash is the vault clone's.
  - An address with no code has `codehash` 0 (or the empty-code hash), so the check passes for a vault that is not deployed yet.
  - Vault addresses are deterministic and meant to be used before deployment: the launch page builds them as payees, and the vault owner knows theirs from the start.
  - After `factory.deploy(P)` (anyone can call it), the address holds LendV2 shares that only `msg.sender == vault` can withdraw. The vault's only lender call goes to LatchLend v1. Nothing in LendV2 or the vault can move them.
- **Attack sequence / scenario:**
  1. A lender (or a front end) sends shares to "my vault" by its address: `transferShares(token, vaultAddress(P), shares)`. It passes.
  2. The vault is deployed, by the owner or by anyone.
  3. The HYPE behind the shares is stuck.

  No attacker gains anything; the loss is the lender's, through a path the M-1 fix was meant to close.
- **PoC:** `audits/poc/19-lendv2-counterfactual.mjs`, on a private chain, with the real factory and vault bytecode from `/tmp/attack-pq/build`:
  ```
  cd /tmp/attack && node poc/19-lendv2-counterfactual.mjs
  ```
  Output:
  ```
  factory 0x43bbe717f06c34f3a74a994192a6b3d7d126cd6c  implementation 0x104027C79Cb5AFE5D948712136F19f1Ad905c873  vault clone code hash 0xd60aab77…818e
  LendV2 0x33d8605f983100ac3b31ae31d6c9b76b3fa9cde6  vaultCodeHash 0xd60aab77…818e
  alice deposits 10 HYPE: 10000000000000000000000000 shares, worth 10 HYPE
  alice's vault address (counterfactual): 0xA3c701f0cAc8dC873CC03625905EF5bd981ec380, code now: 0x
  transferShares(token, vault, 10000000000000000000000000) succeeded: VaultCannotWithdraw did not fire
  vault deployed by bob: isVault=true, code hash 0xd60aab77…818e == LendV2.vaultCodeHash: true
  LendV2.sharesOf(token, vault) = 10000000000000000000000000, worth 10 HYPE
  vault.LEND() = 0x41bf3438D408398bcAE9789F87fCC9df6e21B086; == LendV2? false
  bob's transferShares to the deployed vault: reverted VaultCannotWithdraw
  vault has a function that takes a lender address: false; the 10 HYPE behind alice's shares cannot be withdrawn
  ```
- **Impact:** permanent loss of lender HYPE. It is the same harm as review 18 M-1, through the counterfactual addresses the product hands out.
- **Severity:** Medium, if LendV2 is deployed with the current factory. No impact while LendV2 stays undeployed.
- **Fix (any of these):**
  - Let anyone withdraw a vault's shares *to the vault itself*: `withdrawFor(token, owner, shares, minOut)` allowed when `owner.codehash == vaultCodeHash`, paying `owner`. Vaults accept HYPE, so nothing can be locked, whenever the vault is deployed. This is the most robust option.
  - Or make `transferShares` two-step: the recipient must accept with a call from itself. A vault can never make that call, so it can never receive shares.
  - Or deploy LendV2 only with a vault implementation whose `LEND` is LendV2 (review 18's main fix).

  In every case, change the notice: a code-hash test cannot recognise a vault that is not deployed yet.

### L-1. BuybackV2: the reference price can be set in one transaction, and any caller can force `BuySkipped` every 15 minutes

- **Where:**
  - `evm/contracts/LatchBuybackV2.sol:135-143` (`poke` reads the spot price).
  - `:112-114` (`refReady`: only "an earlier block").
  - `:149-166`: `lastBuy` is set and the lockers are paid before the price check; `cur <= limit` then returns with `BuySkipped`.
  - `:27-30` and WRITEUP 4.4: "Moving the reference itself needs the pool's price held at a block boundary".
  - `evm/scripts/runner.mjs:213-219`.
- **What goes wrong:**
  1. `poke()` records the pool's spot price at the moment it runs. A contract can push the price, call `poke`, and push it back in the same transaction. The stored reference is then whatever the attacker chose, and the pool looks untouched at every block boundary. The claim at `:29-30` does not hold.
  2. With a reference from an earlier block, the limit is 0.5% (sqrt) below `max(cur, ref)`. A caller who pushes the price more than about 0.5% (sqrt) below the reference before calling `buy()` hits `cur <= limit`. The function then:
     - pays the lockers' half;
     - sets `lastBuy`, which blocks every buy for 15 minutes;
     - keeps the swap half;
     - and the caller swaps back in the same transaction.
  3. Repeated each interval, no LATCH is bought or burned, and the buyback's HYPE drains to lockers at 7.5% of its balance per round.
  4. Both together bring back review 18's L-1 sandwich with one extra transaction: a low reference poked in block N, then a sandwich around `buy()` in block N+1.
- **PoC:** `audits/poc/19-buyback-ref.mjs`, on a private Elysium fork, with a freshly deployed BuybackV2 (10 HYPE), the real Montra pool and hook, and the live LatchLocks:
  ```
  cd /tmp/attack && node poc/19-buyback-ref.mjs
  ```
  Output (one run):
  ```
  baseline: poke, then buy() a block later: ToLockers(hype=0.75); Bought(hypeSpent=0.375, latchBought=1179539.95…)
    fair rate 3145439.88 LATCH per HYPE
  Part 1: one transaction [buy LATCH with x HYPE, call buy(), sell the LATCH back] after a fair poke
    x=0.05  HYPE: ToLockers(hype=0.75); Bought(hypeSpent=0.375, …) · lastBuy set: true · a second buy now reverts TooSoon · attacker cost 0.00265 HYPE
    x=0.3   HYPE: ToLockers(hype=0.75); Bought(hypeSpent=0.1875, …) · … · attacker cost 0.0168 HYPE
    x=0.5   HYPE: ToLockers(hype=0.75); Bought(hypeSpent=0.046875, …) · … · attacker cost 0.0292 HYPE
    x=1     HYPE: ToLockers(hype=0.75); BuySkipped(hype=0.75, sqrtPriceNow=141692…, limit=142183…) · lastBuy set: true · a second buy now reverts TooSoon · attacker cost 0.0591 HYPE
    repeated: every 15 minutes the attacker spends one such transaction (x=1)
    after 6 rounds: LATCH bought 0, HYPE to lockers 3.73601950927734375, HYPE left 6.26398049072265625, attacker spent 0.3546 HYPE in all
  Part 2: one transaction [buy LATCH with x HYPE, call poke(), sell the LATCH back], then the sandwich around buy() a block later
    poke sandwich x=1: refSqrt 141692… is -0.84% from the pool's sqrt price 142898… after the same transaction (before it: 142898…); refReady next block: true; cost 0.0591 HYPE
      buy sandwich x=1: buyback spent 0.375 HYPE for 1159750.29 LATCH = 3092667.45 LATCH/HYPE, 1.71% more HYPE per LATCH than the fair rate · attacker cost 0.0532 HYPE (both transactions 0.1123)
    poke sandwich x=5: refSqrt … is -4.08% … cost 0.2955 HYPE
      buy sandwich x=5: … 8.68% more HYPE per LATCH than the fair rate · … (both transactions 0.5627)
    poke sandwich x=20: refSqrt … is -14.54% … cost 1.182 HYPE
      buy sandwich x=20: … 36.87% more HYPE per LATCH than the fair rate · … (both transactions 2.2687)
  ```
- **Reading the PoC:**
  - **Skipping is cheap.** About 0.6 to 1 HYPE of front-run (a round trip through the hook costs about 5.9%) skips a buy: roughly 0.035-0.06 HYPE per 15 minutes, or 3.4-5.7 HYPE a day, to stop all buy-and-burn. Smaller pushes already cut the buy through the halvings (0.5 HYPE of front-run leaves a 0.047 HYPE buy).
  - **The halvings cost gas.** Each refused size costs about 58,000 gas (N-1).
  - **The reference really moves in one transaction.** The pool ends the transaction within a rounding error of where it started, while the reference is 0.84%, 4.08% or 14.54% lower.
  - **The overpaying sandwich is still unprofitable at today's fees.** At x=20 the attacker spends 2.27 HYPE to make a 0.375 HYPE buy pay 37% too much, the same economics as review 18's L-1.
  - **Who gains from skips.** Every skipped half eventually goes to LATCH lockers. A locker holding a share `s` of lock weight gains about `s × ½ × (the buyback's inflow)`. Skipping is therefore profitable for such a locker once the daily inflow is above roughly `2 × 5.7 / s` HYPE. Not demonstrated: the fork has no LATCH lockers today.
- **Impact:**
  - Any caller can stop LATCH buy-and-burn at a small, steady cost, which moves that value to lockers.
  - The L-1 guard does not stop a caller from setting the price the buyback pays.
  - No HYPE leaves the buyback except to lockers and the pool.
- **Severity:** Low (liveness and a false safety claim; unprofitable at today's fees). Medium if a large LATCH locker exists and the buyback's inflow grows past the bound above.
- **Fix:**
  - **When the price is outside the limit, revert** (a `TooFar` error) instead of emitting `BuySkipped`. Do not set `lastBuy`, do not pay the lockers' half, and do not consume the reference. Then a caller's own sandwich only makes its own call revert, and the runner's buy in the next block runs at the honest price. Keep `BuySkipped` (lockers paid, `lastBuy` kept) only for the case where the hook refuses every size while the price is inside the limit (review 18's L-2 case).
  - **Make the reference something one transaction can't set.**
    - Accept a poke only if it agrees, within X%, with a previous poke at least N blocks older, and use the older one.
    - Or read a TWAP or observation from the hook, if Montra's hook keeps one.
  - **Correct the claims** at `:27-30` and in WRITEUP 4.4.

### L-2. `STAGE_HOLD` can be met risk-free while the coin's own time rules stop trading

- **Where:** `evm/contracts/LatchPadV5Base.sol:253-273` (`_advance`), `LatchPadV5Ext.sol:157` (`advanceStage`). The time rules in `LatchTokenV5.sol:286-296` (opening time, lock-up, trading hours, weekdays) and `RuleRedLight` (`LatchRules.sol:318-343`) also stop sells to the curve.
- **What goes wrong:**
  - Review 14 finding 3 was fixed with a 10-minute hold: "any check below the mark stops it". That assumes the market can push the market cap back below the mark within the 10 minutes, by selling to the curve.
  - A coin's time rules can forbid every sell (and buy) for longer than 10 minutes:
    - trading hours, up to 23 hours closed a day;
    - weekdays, up to 6 days closed a week;
    - red light, up to 1 hour closed per cycle;
    - a lock-up, where sells are blocked and only buys run.
  - During a closure the curve's market cap cannot fall: only rolls and burns run, and both push it up. `advanceStage` needs no transfer.
- **Attack sequence:**
  1. In the last minute before trading closes, buy enough to cross the next mark. `StagePending` starts the clock.
  2. Trading closes. Nobody can sell, so nobody can stop the clock.
  3. Ten minutes after the crossing, anyone calls `advanceStage`. The stage moves up for good.
  4. When trading reopens, sell the coins back.

  The cost is the curve fee each way. The risk sits only at reopening, when other holders may sell first.
- **PoC:** `audits/poc/19-stage-closed-hours.mjs`, on a private chain with real Uniswap v3. The coin trades 13:00-14:00 UTC. Stage index 1 starts at a 40 HYPE market cap, where the fee falls from 3% to 0.1% and a sell-cooldown rule (stage index 0 only) switches off:
  ```
  cd /tmp/attack && node poc/19-stage-closed-hours.mjs
  ```
  Output:
  ```
  coin 0xa8a2…4cAb: trades 13:00-14:00 UTC; stage index 1 from 40 HYPE market cap (fee 3% -> 0.1%, sell cooldown switches off). stage 0, fee 300 bps, cooldown rule on: true, mcap 30.018002699 HYPE
  13:59:01 UTC attacker buys 120000000 coins: mcap 40.590771911 HYPE, StagePending: true
  14:00:30 UTC bob tries to sell to stop the clock: OutsideHours; attacker can't sell either: OutsideHours
  14:09:02 UTC advanceStage: StageReached true; stage 1, fee 10 bps, cooldown rule on: false
  13:00:01 UTC next day: attacker sells all 120000000 back. mcap 31.256112318 HYPE; stage 1, fee 10 bps, cooldown rule on: false
  attacker's net cost: 0.132502500624630167 HYPE (gas price 0)
  control (open market): bob's sell 2 minutes later stops the clock; 15 minutes on the coin is at stage 0
  ```
- **Impact:** the same harms as review 14 finding 3, for coins that use any closing time rule:
  - Rules set to end at a stage stop for good; rules set to start at a stage start early.
  - The fee and the split jump to the later stage's.

  Here a whale cut the coin's fee from 3% to 0.1% and switched off its sell cooldown for 0.13 HYPE. Red light and weekdays work the same way (not run).
- **Severity:** Low.
- **Fix:**
  - **Count only open time toward the hold.** For example, advance only when trading is open both now and at `crossedAt`, and no closed period lies in between: evaluate the token's hours, weekday and red-light status at both ends, and require `now - crossedAt` to be shorter than the open session.
  - **Or** require the hold to contain at least one block in which a sell to the curve was possible.
  - **Or** say in the docs that closures count toward the hold.

  Lock-up coins (sells impossible until `unlockTs`) need the same treatment, or a note.

### L-3. The fixed port checker still passes value-moving code

- **Where:**
  - `evm/scripts/check-ports.mjs:78`: Yul `call` is flagged only when its value is not the literal 0.
  - `:105-110`: only the listed member names are flagged.
  - `:51-58`, `:63`: only local sources are walked, so code inherited from `@openzeppelin` files is never read.
  - WRITEUP 4.4 lists what it "fails on".
- **What goes wrong:** every function in the PoC contract moves value out without a port, and the checker reports `OK: 0 site(s)` with exit 0:
  - **a.** An assembly `call` with value literal `0` carrying ERC-20 `transfer` calldata.
  - **b.** `Address.functionCall(token, abi.encodeCall(IERC20.transfer, …))`.
  - **c.** `Address.functionDelegateCall(code, data)`: any code, run as the contract. `--delegate` is meant to be the only allowed delegatecall.
  - **d.** `SafeERC20.transferAndCallRelaxed` (ERC-1363).
  - **e.** `IPoolManager.take(currency, to, amount)` to any `to`. The pad's own `unlockCallback` uses `take` (`LatchPadV5Ext.sol:60`, to itself today), and it is not even listed.
  - **f.** The position manager's `collect` with any recipient (`LatchPadV5Ext.sol:198` uses it, to itself, unlisted).
  - **g.** A v3 pool's own `collect(to, …)` and a wrapped-native `withdrawTo(to, x)`.
  - **h.** Inheriting OpenZeppelin's `VestingWallet`: its public `release()` pays out the contract's HYPE and tokens, and inherited OZ code is never walked.
  - **k.** In a checked token contract, `_transfer(from, msg.sender, balanceOf(from))`, an internal ledger move with no call at all. `LatchTokenV5.sol` is one of the checked files.
- **PoC:** `audits/poc/19-ports-evasion2.mjs` writes `poc/PortEvasion2.sol` and runs the real checker with `--ports` naming that file:
  ```
  cd /tmp/attack && node poc/19-ports-evasion2.mjs
  ```
  Output:
  ```
  OK: 0 site(s): every direct transfer is in a port or pulls value in; 0 approval(s) listed for review.
  checker exit code 0; every function a_ .. k_ above (and the inherited release) moves value outside a port
  ```
  Control: `npm run --silent ports` on the shipped files still prints `OK: 8 site(s)`, with `take` and `collect` not listed.
- **Impact:** no bug in today's pad or vault depends on this. I read their value calls by hand (see "Tried and held"). The checker gives a false sense of coverage for future changes, which is the point of INV-10.
- **Severity:** Low (tooling, and a documented guarantee it does not give).
- **Fix:**
  - **Flip the default.** Flag every external call (high-level, low-level, Yul `call` with any value) whose function is not on an explicit allowlist of read-only or inflow selectors, and require each value-moving one to be in a port.
  - **Walk all code.** Walk every source in the compiler output, inherited `@openzeppelin` contracts and libraries included. Alternatively, refuse to inherit any non-allowlisted OZ contract.
  - **Cover the gaps above.** Flag OZ `Address.functionCall*` and `functionDelegateCall`, `transferAndCall*`, `take`, `collect`, `withdrawTo`, and, in token contracts, `_transfer`, `_update`, `_mint` and `_burn` call sites outside an allowlist.

## Notes

### N-1. The runner gives `buy()` 600,000 gas; with 5 to 7 halvings a buy needs up to about 770,000

- **Where:** `evm/scripts/runner.mjs:219` (fixed `600_000n`, simulated with the same limit at `:97`), `LatchBuybackV2.sol:171-178`.
- **PoC:** `audits/poc/19-buyback-gas.mjs` (fork; the price is moved down by a separate swap first, then `buy()` runs):
  ```
  price moved by a 0.5  HYPE swap first: full gas -> success ToLockers, Bought(0.046875 HYPE) using 537872 gas | 600k limit -> [runner's simulation passes] success …
  price moved by a 0.55 HYPE swap first: full gas -> success ToLockers, Bought(0.0234375 HYPE) using 596660 gas | 600k limit -> [runner's simulation fails (Transaction ran out of gas)] reverted …
  price moved by a 0.57 HYPE swap first: full gas -> success ToLockers, Bought(0.01171875 HYPE) using 654534 gas | 600k limit -> [runner's simulation fails …] reverted …
  price moved by a 0.58 HYPE swap first: full gas -> success ToLockers, Bought(0.005859375 HYPE) using 714239 gas | 600k limit -> [runner's simulation fails …] reverted …
  price moved by a 0.59 HYPE swap first: full gas -> success ToLockers, BuySkipped using 146049 gas | 600k limit -> … success ToLockers, BuySkipped …
  ```
- **What happens:** in those states the runner's simulation fails, so it waits 10 minutes, and the buy stays open to anyone. Nothing is lost.
- **Fix:** estimate gas for `buy()` (as `act` does when `gas` is omitted), or pass about 900,000.

### N-2. Drop snapshots still fail open on a failed code read

- **Where:** `scan/server.mjs:249`: `pub.getCode(...).catch(() => "0x")`, then `isPlain("0x")` is true (`scan/dropwallets.mjs:10`).
- **What happens:** a contract holding LATCH whose code read fails is listed as a wallet. Its share is claimed into a contract (anyone can claim for it) and is lost to holders, for example BuybackV2 (it holds the LATCH it buys) or the v5 pad if it is not added through `PADS_EXTRA`; neither is in the fixed `skip` set.
- **Context:** review 18 N-3's fix made a failed `isVault` read fail the whole list. This is the same class of error.
- **Fix:** let a failed `getCode` throw, so the snapshot returns 503.
- **PoC:** none (code trace).

### N-3. A drop root that LatchScan never published shows as "Couldn't load", not as a warning; LatchDrop's notice is stale for v5

- **Where:** `app/js/pages/coin.js:438-443`; `evm/contracts/LatchDrop.sol:19-20` against `LatchTokenV5.sol:281`.
- **What happens:**
  - Review 14 #7: a creator can pass any root and make the drop a premine of up to 10%.
  - The coin page warns only when a published list does not match the root. If LatchScan has no list (404), it says "Couldn't load the drop list right now." while still describing the coins as "set aside at launch for LATCH holders".
  - In v5, claims skip every rule, the time rules included (`from == drop` returns before them). LatchDrop's notice still says "a coin's time rules still apply to the moment of the claim".
- **Fix:**
  - Treat a 404 for an opened root as "this drop's list was not made by LatchScan; it may not go to LATCH holders".
  - Update the notice.

### N-4. EIP-7702 accounts are wallets, so a delegated EOA can run a venue that BUY/SELL-only rules do not see

- **Where:** `LatchTokenV5.sol:211-221`.
- **What happens:**
  - A 7702 account's code runs whatever its delegate does, so it can be an AMM or OTC desk.
  - Coins moving between it and a wallet are MOVE, so the BUY/SELL-only modules do not see them: `RuleHolderGated`, `RuleFomoBuys`, `RuleRedLight` and `RuleLatchOnly` ("another DEX or a router is refused").
  - `RuleVenueLock` and `RuleAllowlist` still bind.
- **Context:** V4 behaved the same (`0xef0100` was a wallet), so this is not new. It contradicts the wording of `RuleLatchOnly`.
- **Fix:** document it in the module notices.
- **PoC:** not run.

### N-5. A pair token's time rules gate the paired coin's sells, while the paired coin shows no rules

- **Where:** `LatchPadV5.sol:92-97`. `pairable` allows opening time, trading hours and weekdays on a Latch-coin quote. `UNSAFE_PAIR_RULES` is max-tx, cap, lock-up and lots only.
- **What happens:** for a coin X paired with such a coin Q, every pad payment in Q obeys Q's hours. That covers X's sells, payouts, rolls' pool payments and `claimCreatorFees`. With Q at one hour a day on one weekday, X can be sold about one hour a week, although `X.claims()` is empty.
- **Context:** bounded, and the same as V4.
- **Fix:** the coin page should show the quote's time rules on X. Alternatively, add `HOURS | WEEKDAYS` to `UNSAFE_PAIR_RULES`.
- **PoC:** none (code trace).

### N-6. The shipped port check leaves real value calls unlisted

- **Where:** `LatchPadV5Ext.sol:60` (`latchManager.take`) and `:198` (`positions.collect`). In the vault, `LEND_WITHDRAW` and `LOCK_WITHDRAW` (see review 18 N-4).
- **What happens:** these calls do not appear in the checker's output at all. They pay the pad itself today.
- **Fix:** see L-3.

## Tried and held

### Pad and token

- **Flash buy-and-sell to move a stage:** the sell in the same transaction resets `crossedAt`; the PoC's control confirms it in an open market. Not held during closures (L-2).
- **Holder payouts, flash holding:** a new member's weight for its first window is 0. The weight is the window's minimum balance. Moving coins between two members lowers the sender's minimum and does not raise the receiver's.
- **Payout threshold manipulation:**
  - The threshold is fixed at the first touch of a window. Pushing circulating supply up just before that touch (buy, then sell back after the touch) does exclude smaller holders for one window.
  - It costs two curve fees on the whole amount, against one window's pot. Not profitable on any realistic numbers. Not run.
- **`MAX_MEMBERS` filling and eviction:**
  - Joining needs at least 1% of the current circulating supply. Members below the bar who are not owed the last window are evicted.
  - About 100 wallets can hold 1%, plus at most ~100 owed ones, and only until that window is paid.
  - An honest member holding between the window's threshold and the current 1% can be evicted while the list is full, but filling the list needs about 1.2× the window's circulating supply. Not run; judged not worth it.
- **Payout gas griefing by holders:** each soft send is capped at 50,000 gas plus the WHYPE fallback. Making a payout exceed the block limit needs on the order of 100 one-percent holders. Not run.
- **Reentrancy:**
  - Every pad and ext entry point that moves value shares one `nonReentrant` lock.
  - `openPool` is self-only; `unlockCallback` needs the manager and `_seeding`; `uniswapV3SwapCallback` needs `_rollingPool`; `onERC721Received` needs the position manager.
  - Rule modules are a fixed library; `RuleHolderGated` uses a 50,000-gas staticcall.
  - Refunds and sell proceeds go out after all state changes.
- **The pad's fallback into Ext:** every Ext function is a view, holds the lock, or is gated as above. Calling Ext directly touches its own empty storage: `UnknownToken`, `NothingToPay`, `NotPool`.
- **WHYPE fallback:** a refused HYPE payment is re-wrapped and sent as WHYPE. WHYPE9 `transfer` has no hooks, so it cannot be refused.
- **Payouts to vaults and the treasury vault:** `receive` emits only and does not take the `live` lock.
- **Wallet test:**
  - A clone of the vault implementation that the factory did not make has the vault code hash. It counts as a wallet, but every call to it reverts (`_state == 0`), so it can only swallow coins sent to it by their own owner.
  - Contracts can't start with `0xef01` on Elysium per WRITEUP's EIP-3541 probe. I did not re-run it; hardhat cannot model Stylus.
  - A CREATE2 address that is empty at transfer time passes `RuleWalletsOnly` and can later receive code. Same as V4; noted, not new.
- **Zap and `buyFor`:** only `to == tx.origin`, or the Zap, which buys for its own caller. No one can push coins into a third party's wallet, so loyalty and cooldown clocks can't be griefed this way.
- **Fee accounting:**
  - The referrer, payees and remainder sum exactly to the creator's part.
  - The sniper premium goes to the burn pot.
  - The loyalty fee is capped at `gross - fee`.
  - `quoteSell` caps payouts at `quoteReserve`.
  - Pots, spares and owed balances move together in roll, burn, payout and sweep. No rounding path strands more than dust.
- **Launch-time pool tricks:** a pre-created empty pool moves to the curve price at no cost. One-sided WHYPE liquidity added before the token exists can only be swapped into by the pad at better than the curve price. Reasoned, not run.
- **LATCH-pair seed swap:** it has no price limit. But the HYPE is the launcher's own fee, going to their coin's pot, and a sandwich costs about 5.9% round trip on Montra (PoC numbers) against a 0.1 HYPE fee.

### Lending, drop and buyback

- **LendV2 inflation and donation:** `cash` is tracked internally, `receive` reverts, and virtual shares are 1e6.
- **LatchDrop:** one `open` per token, only by its pad, after funding. Claims pay only the listed wallet. A fake token's drop is isolated under its own key.
- **BuybackV2 gas griefing of `try`:** making the first `unlock` run out of gas leaves 1/64 of the gas, too little for the remaining attempts and the `BuySkipped` path (about 58,000 gas per attempt, measured). So the transaction reverts instead of skipping.

### Vault

- **Signature replay and leaf reuse:** `messageFor` binds the chain, the vault, the leaf, the deadline, the kind and the payload hash. Leaves are counted per key in the factory and only move forward. `burnLeaf` takes only expired signatures. A relayer who copies a signature can only run the same action.
- **Requests in GUARDED mode:**
  - `guardedOwner` blocks `request`, `execute`, `cancel` and `seal` once the vault is locked or the canary has fired (with `lockOnCanary`).
  - `vetoAll` and `freeze` bump `queueEpoch`, and `execute` checks it.
- **The no-code check in `_egressNative` (vault):**
  - It refuses calldata to a codeless target.
  - `SEND_HYPE` sends no data and may pay any address, as intended.
  - The `LEND_DEPOSIT` and `LAUNCH_V4` targets are immutable and have code.
  - `_egressToken` (SafeERC20) and `_egressNFT` (a high-level call) already revert on no code.
- **The no-code check in `_egressToken` (pad):** present, and it reverts with `bubble`. The tokens are clones or pairable quotes anyway.

## PoC files

| file | what it shows | run on |
|---|---|---|
| `audits/poc/19-lendv2-counterfactual.mjs` | M-1: shares sent to a vault's address before deployment pass the refusal and are locked | private chain, port 18611 |
| `audits/poc/19-buyback-ref.mjs` | L-1: one-transaction poke manipulation; one-transaction forced `BuySkipped`, repeated; the two-transaction sandwich | private Elysium fork, port 18612 |
| `audits/poc/19-stage-closed-hours.mjs` | L-2: a stage advanced while trading hours are closed; control in an open market | private chain, port 18613 |
| `audits/poc/19-ports-evasion2.mjs` | L-3: nine more kinds of value movement that pass `check-ports.mjs` (writes `poc/PortEvasion2.sol`) | `/tmp/attack`, no chain |
| `audits/poc/19-buyback-gas.mjs` | N-1: gas used by `buy()` per number of halvings, against the runner's 600,000 limit | private Elysium fork, port 18614 |

Each script starts and kills its own node. Run from a copy of the v5 tree (`/tmp/attack`), with the vault artifacts in `/tmp/attack-pq/build` (`PQ_BUILD` overrides it) for the LendV2 PoC.
