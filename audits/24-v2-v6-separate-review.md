# Review 24: vault v2 and the v6 launchpad (separate review)

Date: 2026-12-08 (UTC). Reviewer: a separate Claude agent, working as an attacker. It did not write this code. It read reviews 21 and 23 before starting, so as not to repeat their findings, and it fixed nothing: the author fixes the findings.

**Scope** (commit 62d847a)
- `pq/contracts/v2/`: LatchPQVaultV2, LatchPQVaultFactoryV2, LatchHSS, LatchHSSVerifier, against `pq/VAULT-V2.md`.
- The signers: `pq/js/signer-v2.mjs`, `pq/signer/signer-v2.js` (offline cold page), `pq/signer/hot.js` (hot page).
- `evm/contracts/LatchTokenV6.sol`, `LatchPadV6.sol`, `LatchDropV6.sol`, read against v5 (`LatchTokenV5`, `LatchPadV5Base`, `LatchPadV5Ext`, `LatchDropV5`) and PLAN-V5-V6.md 3.9. Where a v6 coin meets the live Hub contracts (LatchHub, LatchLocks, LatchAlliances), those were read too.
- `evm/scripts/deploy-v6.mjs`, `latch-v6.mjs`, `seed-buy-v6.mjs`, `pq/scripts/make-vault-v2.mjs`, and the go-live wrappers `ops/golive/g8-v6.sh`, `g9-vault-v2.sh`, `g-quiet.sh`.

**How it was checked**
- A line-by-line read of every path that moves value out of a vault v2, and of every path that moves a VAULTS_ONLY coin.
- Proofs of concept: `audits/poc/24-fake-migration.test.mjs`, 4 of 4 passing on ops-host (port 18601, a private hardhat chain). It uses the setup of `evm/test/v6.test.mjs` unchanged: the real vault v2 signed with LMS keys, real Uniswap v3, and the mainnet deploy order. Code on ops-host (`/srv/v6`) matched the reviewed commit, file by file.
  - Run: `cp audits/poc/24-fake-migration.test.mjs evm/test/ && cd evm && PORT=18601 node --test test/24-fake-migration.test.mjs`.
- No key file was read, and nothing was sent to mainnet.

## Summary

| ID | Severity | Where | Finding |
|---|---|---|---|
| H-1 | high | LatchDropV6, LatchDropV5 | Anyone can open a migration of a real old coin on the genuine drop. It blocks the steward's real launch for up to 365 days, can be repeated, and gives phishing pages Latch's own drop to burn holders' coins. |
| M-1 | medium | LatchTokenV6 with LatchLocks | A vaults-only coin locked in LatchLocks is controlled by whoever holds the lock NFT, and any ordinary wallet can hold it. |
| M-2 | medium | deploy-v6 reuses RuleWalletsOnlyV5 | The WalletsOnly rule doesn't count vault v2 as a wallet. With VAULTS_ONLY as well, nobody can buy the coin. |
| L-1 | low | cold and hot signers, `burnLeaf` | A released signature the vault no longer accepts can't be burned, and the key's journal can't move on. |
| L-2 | low | COMMITTED vaults, cold page, seed-buy-v6 | Under COMMITTED, a trade signed on the cold page can never run, and seed-buy-v6 reports success when it only queued. |
| L-3 | low | `migrateIntoNewVault` | Anyone can make it revert by deploying the same vault ahead of it. |

The notes (N-1 to N-9) follow the findings.

**What holds.** I found no way to move a vault v2's funds without its cold key, its hot key inside the limits, or its ECDSA owner after the delay. In detail:
- **Signatures:** each is bound to the chain, the vault, the index, the deadline, the kind and the action's hash. The leaf is consumed before the action runs, per key across vaults. HSS indexes are read from the same bytes that are verified, and the top tree's signature over a child is deterministic in the signer, so it is never made twice with different bytes. I found no cross-algorithm confusion: an HSS top signature signs a 56-byte child key, and a vault message is 32 bytes.
- **COMMITTED (I1):** under COMMITTED, the immediate kinds are CLEAR_HOT, UNFREEZE, ACK_FREEZE and DISPUTE_FREEZE. Of these, only ACK_FREEZE moves value, and only to payees fixed at birth or added after 30 days.
- **ECDSA owner:** it can't request kinds 22 to 29. It cancels only its own requests, and every path it uses checks LOCKED, the canary and frozen.
- **Hot key:** its HYPE limit and sell share are measured as balance changes around the trade. Donating tokens to inflate a day's base costs the donor more than it frees.
- **Escrow (I5):** the escrow and open claims are re-checked after every action, the hot key's included.
- **Uniswap v3:** the swap callback pays only the CREATE2 pool of the swap in progress.
- **VAULTS_ONLY:** the check runs on every non-mint, non-burn transfer. I traced the curve, the pool (swap, mint, collect, flash), the Hub's buyFor and burns, the Alliances' burns, Locks' withdraw and settle, the drop's claims and releases, and the pad's ext. All of them end at a vault, the curve, the pool, the drop, an exempt contract or the burn address. M-1 is the exception, through the lock NFT.
- **Migration math:** the rate, the 30-day release with joins, `Overdrawn` and the sweep keep `paid ≤ amount`, and vests survive the sweep.
- **Deploy script:** deploy-v6's nonce prediction is guarded. The runner is stopped, the script waits until the key has no pending transaction, and it checks the nonce before each deploy and reads every address back.

## Findings

### H-1 (high): anyone can open a migration of a real old coin on the genuine drop

- **What:** `LatchDropV6.openMigration(token, from, amount, creator, window)` trusts its caller in three ways:
  - the caller is a pad if `token.pad()` returns the caller;
  - `creator` is a plain argument from that caller;
  - `amount` is backed if `token.balanceOf(drop)` says so.

  A contract that is both the "pad" and the "token" passes every check. `canMigrate(from, creator)` then checks the steward against the address the attacker typed in. The drop records `migratedTo[from] = fakeToken` with a deadline up to 365 days ahead, and `canMigrate` returns 6 ("another migration of it is still open") to the real steward until then. `LatchDropV5.openMigration` has the same code, with its fixed 90-day window. Review 21 N-1 saw that a fake pad can make the drop emit events. It did not see that the same call takes the old coin's one migration slot.
- **Exploit path** (PoC test "H-1", passing):
  1. The gate for old LATCH opens on 2026-12-09 08:33 UTC.
  2. From then on, anyone deploys a 15-line contract (`pad()` returns itself, `balanceOf` returns a large number, `transfer` and `canHold` return true). They call `drop.openMigration(self, OLD_LATCH, 1e27, <old LATCH's steward>, 365 days)`. The call can also front-run the steward's launch from the mempool.
  3. The steward's `latch-v6` launch reverts with `CantMigrate(6)` for 365 days. When the year ends, the attacker repeats it in one transaction. The cost is gas.
  4. While the fake migration is open, the genuine drop answers `quoteMigrate`, `migrationLeft` and `migrations` for the fake coin. Its `MigrationOpened` event names the real steward and the steward's real balance. A holder sent there by a phishing page approves Latch's real drop and calls `migrate(fakeToken, …)`. Their real old coins go to the burn address, and they get a vest of a worthless token (the PoC shows alice's 300M old coins burned).
- **Impact:** the v6 go-live (the new LATCH launch, runbook 3.7) can be blocked for good by anyone, at no cost but gas. Any other old coin's migration can be blocked the same way. The drop also becomes a convincing tool for phishing. No vault funds are at risk.
- **Suggested fix:**
  - Give the drop its pad as an immutable and require `msg.sender == pad` in `openMigration`, and in `open` as well. deploy-v6 already predicts the pad's address (nonce + 4) before it deploys the drop (nonce + 1), and reads it back. Do the same in deploy-v5 for LatchDropV5 before v5 goes live.
  - Optionally, `canMigrate` could also ignore a `migratedTo` entry whose token isn't the pad's.
  - Tell the author of the LatchScan indexing: read migrations only from the pad's `MigrationOpened`, never the drop's (this was review 21 N-1, and it matters more now).

### M-1 (medium): a vaults-only coin in LatchLocks is controlled by whoever holds the lock NFT

- **What:** LatchLocks is in every v6 coin's exempt list, so it can hold a VAULTS_ONLY coin.
  - A lock is an ERC721 that any address can hold. A vault creates one with its LOCK action (anyone can connect the new LATCH to the Hub once its pool exists, which makes it lockable).
  - The vault can then send the NFT to an ordinary wallet with SEND_NFT or EXIT `lockIds`.
  - Ordinary wallets also get locks without any vault mistake: through LatchLocks' own market (`list` and `buy`) and its liquidation auctions (`buyAuction`).
  - The wallet then controls the coins with an ECDSA key. It can borrow HYPE against them, sell the position, and at the end `withdraw(id, to)` to any vault. That can be a fresh vault whose LMS key it made a minute earlier.
- **Exploit path:** a thief who takes the ordinary key of a wallet holding a lock NFT calls `withdraw(id, thiefVault)` after the end, or sells the NFT at once on the Locks market. This is the theft VAULTS_ONLY is meant to prevent. The token's own comment says no ordinary key can hold the coin, and PLAN 3.8 allows the claim that every holder's coins "sit in a vault that moves only with a hash-based signature". Neither holds for locked coins.
- **Suggested fix:** for a VAULTS_ONLY coin, leave LatchLocks out of `canHold`. Locks is live and can't change, so the pad's exempt list can stay as it is, and `canHold` would accept exempt addresses other than Locks. The other route is a Locks v2 that mints and moves lock NFTs only to vaults. Until either exists, the site should not offer locks for vaults-only coins, and the claim in 3.8 should name the exception.

### M-2 (medium): the WalletsOnly rule v6 reuses doesn't count vault v2 as a wallet

- **What:** deploy-v6 reuses v5's rule library (`V5.rules`). That library includes RuleWalletsOnlyV5, built with the v1 vault clone hash only. The rule runs its own wallet test (`extcodesize`, `0xef01`, v1 codehash), separate from the token's `_isWallet`. So on a v6 coin with WalletsOnly switched on:
  - a vault v2 can't buy on the curve or the pool, or receive from another vault, because the rule refuses `to`;
  - with VAULTS_ONLY as well, which `_checkSettings` allows, nobody can buy at all. Plain wallets fail `canHold` and vault v2s fail the rule. v1 vaults pass both but have no trade actions.
  - Coins released from a migration still arrive (the drop skips the rules). They can then only be sold into a curve that no buyer can fill.
- **Exploit path** (PoC test "M-2", passing): a WalletsOnly v6 coin sells to a plain wallet, and the vault v2's BUY_CURVE reverts with `RuleRefused(1)`. A VAULTS_ONLY plus WalletsOnly coin refuses both. A launcher can open such a coin with a migration, and the old coin's holders who swap get coins they can only sell for close to nothing. PLAN 3.9 says vault v2 counts as a wallet for the other rules, and for this rule it doesn't.
- **Suggested fix:** deploy a RuleWalletsOnlyV6 that counts both vault clone hashes (or asks the coin's `canHold` / wallet test), and use it in v6's library. Refuse VAULTS_ONLY together with WalletsOnly in `_checkSettings`, since WalletsOnly adds nothing to VAULTS_ONLY there.

### L-1 (low): a released signature the vault no longer accepts can't be burned, and the key's journal can't move on

- **What:** `burnLeaf(hotKey, …)` verifies against the vault's current cold or hot key. A signature released under an earlier key can never be burned. Two ordinary ways lead there:
  - **Rotation:** anyone may call `executeQueued` on a queued ROTATE once its wait is over. If it lands while an old-key signature is in flight, that signature fails with BadSignature, and its burn fails the same way.
  - **Hot key cleared or replaced:** a hot signature in flight when CLEAR_HOT or a new SET_HOT runs can't be burned (`NoHot` or BadSignature).

  The journal then holds `inflight` forever. `canSign` asks for a burn before the next signature, `restore` keeps the inflight entry while the chain counter is below it, and that key can't sign again on that device. This loses no funds, and the one-in-flight rule stops the same index being signed twice. It wedges any other vault that shares the key (two policies from one vault number, or a rotation to a number another vault already uses). It also invites someone to work around it by hand-editing or clearing the journal, which is where index reuse comes from.
- **Suggested fix:** let `burnLeaf` name the key: `burnLeaf(alg, I, root, kind, payloadHash, deadline, sig)`. It burns a leaf of any key, given that key's expired signature over this vault's message. This is safe, because only the key's holder can make such a signature. Alternatively, the pages could offer "abandon this signature" when the chain shows the vault's key has changed, and drop the entry only after the deadline.

### L-2 (low): under COMMITTED, a trade signed on the cold page can never run

- **What:** under COMMITTED, BUY_CURVE, SELL_CURVE and SWAP_V3 are queued for 30 days. Their payloads carry a trade deadline that the pad or the vault checks when the trade runs. The cold page caps that deadline at 24 hours, so a queued trade always fails with `Expired()` after its wait. Each attempt costs a leaf and 30 days. `seed-buy-v6.mjs` doesn't detect it. Against a COMMITTED fee vault, `executePQ` queues the buy and the script prints "LIVE seed buy" with the vault holding 0 new LATCH.
- **Exploit path** (PoC test "L-2", passing): BUY_CURVE from a COMMITTED vault with a 24-hour deadline is queued; 30 days later `executeQueued` reverts with `Expired`.
- **Suggested fix:**
  - The cold page should refuse trades for a COMMITTED vault, or set the payload deadline to the queue's end plus the 7-day execute window. If it does the latter, it should warn that anyone may run the trade at any moment in those 7 days, so `minOut` and `maxIn` must hold for the whole week.
  - seed-buy-v6 should read `committed()` and stop, or read the `Requested` event and say the buy is queued.
  - G-3 recommends COMMITTED off for the fee vault, so the planned seed buy is not affected.

### L-3 (low): `migrateIntoNewVault` can be made to revert by deploying the same vault ahead of it

- **What:** the factory's `deploy` is open to anyone, and `migrateIntoNewVault` requires the vault not to exist yet. Someone watching the mempool can deploy the same policy ahead of it, which costs about 240k gas. The holder's swap then reverts, and they lose the gas. No funds are lost, and the holder can swap again with `migrate(…, vault)`.
- **PoC:** test "L-3", passing.
- **Suggested fix:** in `migrateIntoNewVault`, deploy only when `vaultAddress(P)` has no code, then swap into that address either way. The site's v6 page should fall back to `migrate` when the vault exists.

## Notes

- **N-1: under COMMITTED, a stolen cold key gives a stalemate that never ends.**
  - Review 23 N-3 called it a race. It is more than a race: the holder of a second copy of the cold key can veto every rotation and every exit, and so can the owner.
  - Each veto costs a leaf, and HSS has about a million. Neither side can win, so the funds stay frozen for good, and a thief can hold them for ransom.
  - Without COMMITTED they would be gone at once, so COMMITTED still helps. Owners should know that recovery from a leaked cold key under COMMITTED is not possible, and that freeze codes don't change this: UNFREEZE is immediate.
- **N-2: GUARDED vaults move a vaults-only coin with an ECDSA key.**
  - A GUARDED vault (v1 or v2) moves its coins after the delay on the owner's ECDSA request, unless the cold key or a watcher steps in.
  - The claim in PLAN 3.8 ("moves only with a hash-based signature") is true only for LOCKED vaults. It should say so, along with M-1.
- **N-3: referrers.** A vaults-only coin's fee seats must be vault v2s, but `buyRef` and `sellRef` pay up to half of the creator's share to any referrer address, ordinary wallets included. The fees are paid in HYPE, so the coin itself stays in vaults. Only the claim that the fee seats are behind hash-based keys is affected.
- **N-4: a veto leaves the hot key.** `vetoAll` locks the vault and voids the queue, but the hot key keeps trading. A freeze stops it; a veto doesn't. The cold page's veto should say to send CLEAR_HOT as well, or the veto could clear the hot key itself.
- **N-5: self-harm targets.** `migrate`, `migrateIntoNewVault` and `claimTo` accept any `to` that `canHold` accepts: the drop itself, the pad, the pool, the Hub, Locks or Alliances. Coins sent there are stuck. For example, a vest "to" the drop moves nothing and counts as paid. Only vaults and the burn address are useful targets, and `_migrate` and `claimTo` could refuse the rest.
- **N-6: dead clones.** A clone of the v2 implementation made outside the factory has the v2 clone code hash, but it can never be initialized. It passes `canHold` and the pad's fee-seat check and can never act, so coins or fees sent to it are lost. The pad's payee check could ask `factory.isVault(payee)` instead of the code hash. For `canHold` the code hash is enough, since this only harms the sender.
- **N-7: two drops, two slots.** LatchDropV5 and LatchDropV6 keep separate `migratedTo` maps, so one old coin can have a v5 and a v6 migration open at once. Only its steward can open them (after the H-1 fix). Holders would choose one.
- **N-8: a partial deploy leaves a live factory.** If deploy-v6 stops after the vault v2 factory lands (a later deploy reverts, or the nonce moves), the factory stays on mainnet. Its PAD_V6 then names whatever the deploy key creates at that nonce later; on a re-run, that is the new token implementation. Nothing points users at it unless it is published.
  - The run log should record it as "do not use".
  - The signed manifest should carry only the factory of a complete run.
  - The read-backs could also cover LEND, ALLIANCES and V3_INIT_HASH. They come from the same `deps` object, so the risk is small.
- **N-9: vault v2 can't redeem on the Hub.** Vault v2 has no action for `LatchHub.redeem`. A vault holding a vaults-only coin with a Hub floor can't redeem against that floor, and since only vaults can hold the coin, nobody can. This loses no funds. The site shouldn't show a floor redemption for vaults-only coins.

## Proofs of concept

`audits/poc/24-fake-migration.test.mjs`, 4 of 4 on ops-host, 2026-12-08:
1. **H-1:** a stranger's contract opens a migration of the real old coin naming its steward. The steward's v6 launch reverts with `CantMigrate` at once and after 364 days. A holder's real old coins are burned through the genuine drop for the fake coin. The attacker repeats it after the year.
2. **L-3:** a stranger deploys the vault ahead of the holder, and `migrateIntoNewVault` reverts.
3. **L-2:** a COMMITTED vault's cold-key BUY_CURVE with a 24-hour deadline queues, then reverts with `Expired` after 30 days.
4. **M-2:** a plain wallet buys a WalletsOnly v6 coin and a vault v2 can't (`RuleRefused`). A VAULTS_ONLY plus WalletsOnly coin refuses both.

M-1, L-1 and the notes were checked by reading the code, without a PoC.
