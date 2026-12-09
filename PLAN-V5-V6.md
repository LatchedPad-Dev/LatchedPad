# Latch v5 and v6: the plan

Written 2026-12-06. Private. It builds on WRITEUP.md (what v5 is) and council-2/paper-3-final.md (what comes after the vaults). Where the two disagree, this file is the newer plan.

## The idea: every upgrade is retroactive

A coin's rules, and a wallet's key type, are fixed when they're made. Nothing patches them afterwards. Latch doesn't try to. Each version adds its protections in new contracts, and **migration** carries what already exists into them:

- a coin moves to a new coin that has the protections built in;
- its holders swap across at a fixed rate, and the old coins go to the burn address;
- the coins they swap for are released over 30 days.

Migration shipped in v5, and it works for any coin on Elysium that meets the gate, wherever it launched. So "coins launched before v5" stops being a permanent gap. They can move whenever their steward chooses. The same holds for v6 and every later version: one bridge, used again each time.

The council-2 papers list four things "never protected":

- ordinary wallets;
- coins launched before v5;
- the deploy key's fixed roles;
- Elysium's own keys.

With migration, the first three get a path to being covered (section 3). The fourth stays outside: only Elysium can change its validators' keys.

---

## 1. v5: what it is

Built, reviewed and staged. Nothing of v5 is on mainnet yet.

| Part | What it does |
|---|---|
| `LatchPadV5`, `LatchTokenV5` | Launches with any of Latch's rules (sniper fee, loyalty fee, wallet cap, max per transfer, trading hours, sell cooldown, daily sell cap, wallets only, stages). A coin's fee seats can be post-quantum vaults. |
| `LatchDropV5` | Holder drops, plus **migration**: the gate (7 days on the Hub, 6 snapshots, at least 5 HYPE in the pool, Hub steward only, one at a time), the fixed rate, a 90-day window, 30-day release, and a burn of whatever nobody swaps for. |
| `LatchBuybackV2` | Buys that don't break on Montra's partial-fill refusal. Reference price from pokes. Up to half goes to LATCH lockers through `notifyReward`, so no key submits a holder list. |
| `LatchLendV2` | Lending that refuses vaults as borrowers and pays vault shares back to the vault. |
| Treasury | Latch's own vault: GUARDED, owner wallet, 72 hours, locks if the canary fires. |
| Already live | Canary `0xc7CC…6240`, vault factory `0x945b…6a9a`, LatchScan vault pages and alerts, a site signed with Ed25519 and ML-DSA-65, launch preflight. |

**Checks:**

- v5 contract tests: 32 of 32.
- Fork tests: 23 (BuybackV2 8).
- Migration click-through on the mainnet fork: 29 of 29.
- Preflight: 39 of 39.
- Ports check: OK.
- Reviews: 18 and 19 (two internal reviews of v5), then 20 and 21 (migration, the second a separate review).

### 1.1 Going live (The operator runs every step)

1. Top up the deploy key to about 0.05 HYPE. It holds 0.028 HYPE; step 6 needs about 0.02 at 0.5 gwei.
2. On the offline machine:
   - check the signer's hash is `EB02F8A6…633B`;
   - make the vault: GUARDED, a fresh owner wallet that isn't the deploy key, 72 hours, canary ticked;
   - write the 24 words on paper;
   - save `latch-vault-policy.json`.
3. Copy the policy to ops-host.
4. Deploy the vault with `g4-vault.sh`: dry run first (the address must match the signer's), then `--send`.
5. Load the reviewed v5 code with `g5a-refresh-evm.sh`. Expect `REFRESHED`.
6. Deploy v5 with `g5-v5.sh <vault>`: dry run, then `--send`. Send Claude the `LIVE` line.
7. Point the runner at the vault and BuybackV2: `g6-runner.sh <vault> --buyback-v2`.
8. Turn on v5 in LatchScan: `g7-scan-v5.sh <v5 pad>` on web-host.

### 1.2 Claude's part, after step 8

1. `ops/apply-v5.sh`, then `deploy.sh`, then `sign-release.sh`.
2. Check the live site: launch page, coin page, migration panel, preflight.
3. Update WRITEUP.md, the README status list, and the Connect posts. The posts say rules can't be added, which stops being true once migration is live.
4. Post the migration teaser (`posts/MIGRATION-POST.txt` with the card and the film), with "dropping soon" changed to the live link.
5. Push to `github.com/LatchedPad-Dev/LatchedPad` when the operator says.

### 1.3 Things v5 can already do retroactively, once live

- **Any Elysium coin can move to v5.** Its steward launches a migration with the rules wanted and the fee seats in vaults.
- **Any Hub steward can hand stewardship to a vault today.** `LatchHub.setSteward` takes any address. Vault v1 already has the alliance actions (`ALLIANCE_PROPOSE/SIGN/CANCEL/LEAVE`) and `HUB_SET_STEWARD`. That closes the council's biggest remaining hole: one recovered key binding a shared treasury.
  - **Catch:** vault v1 can only launch on v4 (`LAUNCH_V4`). It can't open a v5 migration. So a creator should launch the migration first and hand stewardship to a vault after.
- **Any coin or HYPE can sit in a vault.** The factory's `deploy` is open to anyone. This works today, but only for holding: vault v1 can't trade.
- **v1 to v4 fees reach the vault every day.** The runner forwards them (step 7). The deploy key's fixed roles stay, but the money they receive doesn't stay with it.

---

## 2. What v5 leaves open, and what closes each gap

| Gap after v5 | Why it's open | Closed by |
|---|---|---|
| Coins and HYPE in ordinary wallets | The chain checks ordinary key signatures, and a wallet's key type can't change | v6 **vaults-only coins**, plus migration into them (3.2, 3.4) |
| A vault can hold but can't trade | Vault v1 has no buy or sell action | Vault v2 **trade actions** (3.1) |
| Each vault key signs 1,024 times | LMS H10: one tree, one-time signatures | Vault v2 **HSS**: a key that signs new keys (3.1) |
| A steward vault can't launch on v5 or v6 | Vault v1 only knows `LAUNCH_V4` | Vault v2 launch actions for v5 and v6 (3.1) |
| Coins launched on v1 to v4 and elsewhere | Their contracts are fixed | Migration to v5 now, to v6 later (1.3, 3.4) |
| The deploy key's fixed roles on v1 to v4 | Fixed at deploy (`treasury`, `distributor`) | The receipts are forwarded daily now. LATCH's own migration to v6 moves the volume off those pads (3.5). |
| GUARDED vaults need someone watching | A stolen owner key's request is only stopped if someone freezes it within 72 hours | Vault v2 watchtowers, paid by the owner when a catch is confirmed (council E-3) |
| Elysium's validator keys | The chain's own consensus | Outside Latch. If it ever breaks, the canary locks every vault set to lock on canary. |

---

## 3. v6: the plan

### 3.1 Vault v2 (first, because v6 coins depend on it)

A new implementation and factory. Vault v1 stays as it is, and v1 owners can move to v2 by sending everything across with one `EXIT`.

1. **Trade actions:** `BUY` and `SELL` on Latch curves (v5, v6) and on the coin's pool, with a minimum out and a deadline in the signed payload. Each needs a hash-based signature, or in GUARDED mode an owner request that waits for the delay. A trading vault would use a short delay or a hot signer (item 3).
2. **HSS (more signatures):** a top tree signs new 1,024-signature trees, so one set of 24 words lasts for millions of actions. A rotation action moves the vault to a new key without moving funds.
3. **Hot signer, kept separate from the offline one:** an in-browser signer for a trading vault. It's still hash-based, so it does nothing against malware. It covers the quantum threat, and the vault's limits (item 5) cap what malware could take.
   - Its state (the next unused leaf) is written before every signature. It's never synced across devices, because reusing a leaf breaks the key.
   - The offline signer stays the only way to make or rotate a key.
4. **Launch actions** for v5 and v6, so a steward vault can open a migration.
5. **Limits:** an optional per-day amount for trades, so a hot key can't empty the vault in one go. The COMMITTED policy (a 30-day notice on every exit) from council-2.
6. **Watchtowers** (council E-3): outside watchers hold freeze preimages and are paid by the owner when a freeze is confirmed. There's a 14-day acknowledgement window and dispute records on LatchScan.
7. **Hash-algorithm ids**, so a later version can add another hash without a new vault type.

**Gate:** symbolic proofs of the vault invariants (council I1 to I6), then two internal reviews. Estimate: 2 to 3 weeks to build, plus 1 to 2 weeks of proofs, plus the reviews.

### 3.2 Token v6

1. **Vaults-only rule (`RuleVaultsOnly`).** Only factory vaults (v1 or v2) can hold the coin, plus the coin's own curve, its pool and Latch's contracts. It's v5's `RuleWalletsOnlyV5` with the two plain-wallet branches taken out; the vault code-hash check is already there.
   - The result: every holder's balance is behind a hash-based signature, and an ordinary key that holds the coin isn't possible.
   - A coin can choose it at launch, or as a stage (for example, from a market cap of X onwards). Before that point, existing holders get a deadline to move into vaults.
2. **Committed-exit weighting** (council E-2): holders whose vault is COMMITTED earn up to twice the holder-reward rate. It's one tier, with β = 1 unless the operator picks 2.
3. **Stage-escalating custody:** fee seats added at later stages must be vaults.
4. **The pad refuses any rule set that traps holders.** For example, vaults-only with no SELL route, or vaults-only before vault v2 is deployed.

### 3.3 Wrapped HYPE

- No new contract is needed for holding: a vault can already hold HYPE and WHYPE.
- For trading, vault v2's `BUY` and `SELL` pay and receive HYPE inside the vault, so a vaults-only coin's whole loop (buy, hold, sell) never touches an ordinary wallet's balance.
- **What's left:** HYPE has to come into the vault from somewhere. It comes from an ordinary wallet or an exchange, and that step is outside Latch.

### 3.4 Migration v6 (`LatchDropV6`)

It's the v5 migration with these changes:

1. **Old coins it accepts:** any coin on the Hub, as now, which includes v5 coins. The gate is unchanged: 7 days on the Hub, 6 snapshots, 5 HYPE, steward only, one at a time.
2. **Payouts obey vaults-only.** v5 lets the drop contract pay anyone, because coins exempt it from their rules (review 21, L-4). On a vaults-only coin that would let coins land in an ordinary wallet. v6's `migrate` must refuse a `to` that the new coin's rules would refuse. This is the one real design change, and the reviews should look at it first.
3. **Migrate straight into a vault.** The coin page offers "make a vault and swap into it" in one flow: the vault is created in the same transaction as the swap, using the factory's deterministic address.

### 3.5 LATCH moves first (The operator decided yes, 2026-12-06)

Latch's own coin, LATCH (`0x6940…8EF4`), migrates to a vaults-only v6 LATCH.

- It is the public demonstration that the whole path works.
- It moves LATCH's volume off the older pads, where the deploy key holds fixed roles.

**Where LATCH stands on chain (read 2026-12-06):**

- Total supply about 1 billion, about 3.2% at the burn address.
- None in LatchLocks, LatchLend or the alliances, so no locked LATCH would miss the window today.
- Hub steward: its creator wallet. Pool depth by the Hub's `depthHype`: about 95 HYPE on 2026-12-06 and 61 HYPE on 2026-12-08. That is a full-range equivalent, not HYPE in the pool; see item 6 below.

**What LATCH-first changes in the build:**

1. **v5 is fixed to today's LATCH, and it goes live unchanged.** Three parts of v5 point at today's LATCH and can't be repointed:
   - `LatchPadV5` has `latch` as an immutable: LATCH pairs, and the launch fee seeded into LATCH's pool.
   - `LatchBuybackV2` has `latch` and `poolId` as immutables.
   - The LATCH-only rule.

   They keep serving today's LATCH until v6.
2. **v6 ships its own LATCH plumbing:**
   - a v6 pad whose `latch` is the new LATCH;
   - a BuybackV3 on the new LATCH's pool, the same code as BuybackV2 with the new addresses;
   - the runner switched to BuybackV3.

   From then on, the launch page launches on v6. v5 stays live for the coins already on it.
3. **v5 coins paired with today's LATCH** would be left trading against a coin that is migrating away. They can migrate to v6 like any coin. Until v6, the v5 launch page should say that a LATCH pair follows today's LATCH. Recommended: add that note now, so it's honest from day one.
4. **A longer window for LATCH.** LATCH has a wide holder base, and 90 days is short for that many wallets. v6's drop should let the launcher choose the window, up to 365 days. LATCH should use the longest one.
5. **Every LATCH holder needs a vault.** So these must be ready before LATCH moves:
   - the one-step "make a vault and swap into it" flow (3.4);
   - the hot browser signer with a daily limit (F-4 is effectively yes);
   - a measured vault-creation gas cost.
6. **Today's LATCH pool liquidity** (read from chain 2026-12-08).
   - LATCH's pool is a Uniswap v4 pool with Montra's hook (0x6b12…f8EC). The creator wallet initialized it on 2026-12-01 with one position held by the hook itself (salt 0, no NFT), ticks -887200 to 169800.
   - The position started with LATCH only and no HYPE. Every HYPE in it came from trading: buyers paid in 2,171.96 HYPE over 3,834 swaps and sellers took out 2,153.38, leaving about 18.6 HYPE. At today's price the position holds about 18.7 HYPE and 693M LATCH.
   - The "about 95 HYPE" figure was the Hub's `depthHype`, which treats active liquidity as if it were spread over the full range. It is not the HYPE in the pool.
   - An outside wallet (0xc31b…7195, through 0x73a3…6460) added 24 narrow positions on 2026-12-02 at 13:57 UTC and removed all of them by 23:02 UTC the same day. None is open now.
   - Still to check before v6: whether Montra's hook lets anyone, the creator included, remove or move its position. Until then, assume the position stays as an exit for holders who sell instead of swapping, and that the new LATCH needs its own starting liquidity (from Latch's vault, the operator's call).
7. **Rehearsal:** a fork run with the real LATCH holder set: make a vault, swap, release, buy and sell from the vault, the BuybackV3 buys, and the sweep after the window.
8. **Announce early.** Tell LATCH holders the plan, and the window, well before it opens. Ask them not to lock LATCH for long terms in the meantime.

### 3.9 v6 as built (2026-12-07)

Built, tested and rehearsed on a fork. Reviewed only by its author so far. The ordered steps are in `ops/RUNBOOK-V5-V6.md`.

- **`LatchTokenV6`:** v5's token plus a `VAULTS_ONLY` rule, set at launch and kept for good.
  - The check runs on every transfer, whoever sends it, the drop included. That closes the two gaps a rule module would leave: contract-to-contract moves, and drop payouts.
  - Who can hold the coin: a v1 or v2 vault, the coin's curve and pool, the drop, Latch's contracts (Hub, locks, alliances) and the burn address.
  - Vault v2 counts as a wallet for the other rules, as v1 does.
  - `canHold(address)` says whether an address can receive the coin.
- **`LatchPadV6`:** v5's pad, with v5's ext reused unchanged. Changes:
  - **Fee seats:** a vaults-only coin's payees must be vault v2s, which collect with `pullFees(6, …)`.
  - **Pairs:** HYPE, a rule-free Latch coin, or the new LATCH. Any other vaults-only coin is never a pair, because its pool could not hold it.
  - **Pools move a vaults-only coin only with the pad (review 24a M-1):**
    - `LatchTokenV6` lets a vaults-only coin into its Uniswap pool only from the pad, and out of it only to the pad. The new LATCH is held to the same rule in the pools of the coins paired with it.
    - Anyone can open a Uniswap position on a pool, and a position the price crosses fills with the coin. Its owner could then collect the coin to a plain wallet. With this rule the pool pays the coin only to the pad, so such a position can never take it out, and nobody but the pad can swap on these pools.
    - Vaults and wallets trade vaults-only coins on the curve. A vault's `SWAP_V3` on these pools is refused, and the Hub can't buy these coins through their pools.
    - What follows from it (review 24b):
      - The one swap still open to anyone pays the coin to the pad. It pushes the pool's price up for almost nothing, and only the pad's hourly roll brings it back (L-1). Trades are unaffected: they run on the curve. LatchScan leaves such swaps out of prices and charts, and the coin page charts these coins from their curve.
      - Coins pushed or collected to the pad that way stay in the pad for good, outside its books (N-1).
      - A plain wallet's position on these pools can still fill with the coin, but only the pad can collect it, so the wallet loses that side. The coin page says so (N-2).
      - Don't connect a vaults-only coin to the Hub: the Hub's buys and pool moves revert, and its price reads of these pools can be pushed (N-3).
  - **New LATCH pairs (The operator, 2026-12-07: "we need latch pairs for v6"):**
    - The pad records `latchV6` once: the first vaults-only launch that migrates old LATCH. Only old LATCH's steward can launch that.
    - A launch paired with `latchV6` marks its Uniswap pool in `latchPairPool`. `LatchTokenV6.canHold` lets the new LATCH sit in those pools and in the pad's zap.
    - Vaults trade LATCH pairs on the curve (BUY_CURVE with quote = the new LATCH, SELL_CURVE).
    - Wallets trade them through `LatchZapV6`. A buy spends HYPE on exactly the LATCH the coin needs and buys the coin for the caller. A sell is the caller's own sale (`sellFor`: their coins, their loyalty fee, zap only) and the LATCH is sold for HYPE to the caller. `keep` runs roll, buy-and-burn or payout and pays the LATCH tip as HYPE, because a wallet can't take a LATCH tip from the pad.
    - A LATCH-paired coin that wallets can hold has no holder rewards and no loyalty fee, since those pay out in LATCH. A vaults-only coin paired with LATCH keeps them.
    - The launch fee of a LATCH-paired coin goes to Latch's treasury; the coin's pool opens at its first roll.
    - The zap's own LATCH sells pay no loyalty fee: it only sells LATCH it got in the same transaction.
    - `burnLatch` buys the new LATCH with the HYPE sent and burns it (decision G-2, 2026-12-07).
  - **LatchLocks can't hold a vaults-only coin** (review 24 M-1, the operator 2026-12-07). The token implementation names Locks and leaves it out of `canHold`, though it stays on the pad's exempt list. So the new LATCH can't be locked. Uniswap positions were an exception until the pool lock (review 24a M-1, fixed).
  - **Migration window:** the launcher picks 90 to 365 days.
  - **Same trade signatures:** buy and sell keep v5's, so vault v2's trade actions work here.
- **`LatchDropV6`:** v5's drop with these changes:
  - the chosen window;
  - a swap or a holder-drop claim is refused unless the new coin lets that address hold it;
  - `migrateIntoNewVault` makes the holder's vault v2 and swaps into it, in one transaction;
  - `claimTo` lets a listed wallet take its holder-drop share into a vault.
- **Deploy order:** `deploy-v6.mjs` deploys, from one key:
  1. the vault v2 factory, naming the v6 pad's address ahead;
  2. the drop;
  3. the token;
  4. the ext;
  5. the pad.

  It stops if the key's nonce moves.
- **Tests:**
  - `evm/test/v6.test.mjs`: 9 of 9, with the real vault v2 signed by LMS keys and real Uniswap v3.
  - v5's 32 still pass.
  - The ports check passes over the v6 files.
- **Fork rehearsal, 2026-12-08** (`evm/scripts/rehearse-v6.sh`, a private fork of Elysium mainnet at block 19773487). It passed:
  - v5 and BuybackV2 deployed with the real `deploy-v5.mjs` and smoke-tested; BuybackV2's 8 tests passed.
  - Vault v2 and v6 were deployed with the real `deploy-v6.mjs`, and every setting read back correctly. Gas: factory 6,457,413; drop 2,062,822; token 3,906,319; ext 3,944,237; pad 5,248,627. About 21.6M in all, about 0.011 HYPE at 0.5 gwei.
  - The new LATCH was launched by old LATCH's real steward (impersonated) through `latch-v6.mjs`. The gas was 6,586,348.
    - Old circulating supply was 966.8M, so the rate is 0.9309 new per old.
    - The opening price was 1.4163e-7 HYPE, equal to old LATCH's pool price of 1.3184e-7 divided by the rate.
  - The five largest real wallet holders, with 22M to 32.6M old LATCH each, moved with `migrateIntoNewVault` (371,290 gas each).
    - After 30 days each vault held exactly its quote. The release cost 190,770 gas.
    - A swap into a plain wallet was refused with `NotAVault`.
  - A vault sold on the curve (560,955 gas). (That rehearsal also bought from the v3 pool with `SWAP_V3`; since review 24a M-1 the pool refuses it.)
  - A plain wallet's buy on the curve was refused.
  - The fee vault v2 collected with `pullFees` (76,040 gas).
  - After 365 days, the 770M nobody swapped for went to the burn address (112,719 gas).
  - Making a vault v2 cost 240,898 gas.
- **Rerun on the final code, 2026-12-08** (commit f0551be: the pool lock, the burn script, the 180-day window; mainnet state up to block 19901626). It passed:
  - Vault v2 and v6 deployed and read back; the new LATCH launched (6,617,115 gas); the seed buy (857,328).
  - The five largest wallets moved with `migrateIntoNewVault` (377,343 each) and held exactly their quotes after 30 days.
  - Refused: a swap into a wallet; a vault's `SWAP_V3` on the new LATCH pool; a vault sending the new LATCH into that pool; a wallet's curve buy; a wallet's direct sell of a LATCH pair coin and its roll.
  - The LATCH pair: launch (912,489), zap buy (603,909) and sell (338,058), a vault's curve buy in new LATCH, the zap's roll, `burnLatch` (279,838), `burn-latch.mjs` in three burns, and the treasury sweep in new LATCH.
  - After 180 days, the 749.6M nobody swapped for went to the burn address.
- **Found by the rehearsal:**
  - **The drop's 7-day gate:** the drop opens a migration only once the old coin has been on the Hub 7 days. Old LATCH joined on 2026-12-02 08:33 UTC, so the gate opens 2026-12-09 08:33 UTC.
  - **Exit depth at launch:** a sale on the curve is paid only from HYPE buyers have put into it (`quoteSell` caps it at `quoteReserve`).
    - Right after launch that is close to nothing. On the fork, 3.04M new LATCH sold for 0.0045 HYPE, where the opening price says about 0.43 HYPE.
    - Old LATCH's v4 pool holds about 61 HYPE today.
    - The price per coin carries over; the depth does not, until buyers arrive or HYPE is added. This is decision G-5 in the runbook.
    - A seed buy by Latch's fee vault was rehearsed at 1 to 40 HYPE (the table is under G-5). It moves the price by about ((15.3 + seed) / 15.3)².
    - With 1 to 2 HYPE, the five largest holders' first day of release sells near the opening price. Larger seeds mostly pay the first sellers above that price.
    - **The operator chose a 2 HYPE seed (2026-12-08).**
      - The signer v2 page gained "Buy a coin on a Latch curve"; its browser tests now pass 5 of 5.
      - `evm/scripts/seed-buy-v6.mjs` and go-live 10 (`ops/golive/g10-seed.sh`) print the numbers to type, then check and send the signed data.
      - The rehearsal now makes Latch's fee vault with the signer's own HSS code and the G-3 policy, and runs the seed buy every time. The buy cost 897,237 gas.
  - **Fork quirk (rehearsals only):** on hardhat 2.30's fork, a call at the fork block itself runs with chain id 99901, while mined transactions use 31337. Vault salts include the chain id, so the rehearsal mines one local block first. Mainnet is not affected.
- **Not in v6.0, moved later:**
  - turning vaults-only on at a later stage. A wallet that locked coins before the switch could not withdraw them;
  - committed-exit weighting (E-2);
  - BuybackV3 (decision G-2 in the runbook);
  - the site and LatchScan pages for v6.

### 3.6 Order and gates

1. **v5 live** (section 1.1), then a settling period. Council Track P runs alongside it: signed drop lists and findings, the transparency log, the conservation checks.
2. **Vault v2:** build, proofs, two internal reviews, deploy (The operator runs it). Existing v1 vaults keep working.
3. **v6:** build (3 to 4 weeks), two internal reviews, a fork rehearsal with LATCH as the old coin, deploy (The operator runs it).
4. **LATCH migrates** (if F-3 is yes), then v6 is offered to everyone.
5. **Measures:**
   - share of v6 supply held in vaults;
   - share of holders who swapped within 90 days;
   - the committed share per coin.
   - **Council kill rule:** below 10% committed after 90 days, the weighting is dropped in v7.

### 3.7 Decisions for the operator

- **F-1.** Keep the council's demand gate before v6: 10 third-party v5 launches, or 5% of v5 supply in vaults, within 90 days. Or skip it, as with the 30-day gate before Phase 2. Recommended: build vault v2 without waiting, and gate only v6.
- **F-2.** Should vaults-only be a coin's choice? Or should v6 coins always be vaults-only? Recommended: a choice, with LATCH as the example.
- **F-3.** Should LATCH migrate to v6 vaults-only? **Yes (The operator, 2026-12-06).** What follows from it is in 3.5.
- **F-4.** Ship the hot in-browser signer with vault v2? Or offline signing only? Recommended: ship it with a daily limit.
- **F-5.** Council E-2 to E-7 are still open: β, watchtowers, seasons, bug-report rewards, the signed mirror.

### 3.8 What to say, and what not to

**Allowed, once each piece ships:**

- "Any coin on Elysium can move to a Latch coin with rules, and its holders come with it."
- "On a vaults-only coin, a holder's coins can only be held in a Latch vault, which moves them with a hash-based signature (LMS, RFC 8554)." Say these exceptions with it (reviews 24 N-2, 24a M-1 and N-4):
  - A GUARDED vault's owner wallet can also move them after the vault's delay, unless the vault's key steps in. Only a LOCKED vault moves on the hash-based key alone.
  - Coins in the coin's Uniswap pool move only with the pad: the pool takes them only from the pad and pays them only to the pad, so a position someone else opens there can never take them out (24a M-1, fixed). The pool's liquidity is the pad's, locked for good.
  - Fee seats and referrers of a LATCH pair that wallets can hold may be ordinary wallets, and their claims on LATCH fees answer to those keys. The launch page should recommend a vault v2 fee seat.
- "Your coins in a vault don't depend on an ordinary wallet key. Elysium itself still does."

**Never** (council-2 III.7 still holds):

- "quantum-proof", "quantum-safe" or "quantum-resistant";
- "post-quantum launchpad";
- "first";
- "audited" (say "internal reviews");
- "theft-proof";
- any gas figure before a fork measurement.
