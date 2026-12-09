# Runbook: v5 live, then vault v2, v6 and LATCH's move

Written 2026-12-07. One list, in order. **The operator** runs every mainnet transaction, every host change and both offline steps, from PowerShell on his PC. **Claude** runs file edits, staging, the site build and publish, and release signing, when the operator says the step before is done. Each the operator step is one script on its box, under `/srv/latch-staging`. Each script checks its inputs, does a dry run unless given `--send`, and stops at the first mismatch.

Status of every step is at the end of its line. Done means sent and read back.

---

## All commands, in order (v5 and v6 together)

Each line is one step; the sections below explain each. Nothing on this list sends anything to mainnet until the operator runs a `--send` line or presses send in his wallet. Placeholders in `<angle brackets>` come from the step before.

**Everything is staged (2026-12-08); steps 1 to 18 can run in order.** v5 is `evm-ccde248.tar` (v5 unchanged since review 24's fixes, which review 24a confirmed). v6 and vault v2 are `v6-9941057.tar` (reviews 24, 24a and 24b, every finding fixed; the fork rehearsal passed on this code). LatchScan's v6 files and g11 are staged on web-host.

| # | Who | Step | Section |
|---|---|---|---|
| 0 | Claude | Done 2026-12-08: `evm-ccde248.tar`, `v6-9941057.tar` and g4 to g10 on ops-host; g7, g11 and the scan files on web-host | 1.4, 3.1 |
| 1 | The operator | Top up the deploy key to about 0.1 HYPE | 1.1 |
| 2 | The operator, offline | Make Latch's vault v1 with the signer v1 | 1.2 |
| 3 | The operator | Deploy that vault (g4) | 1.3 |
| 4 | The operator | Load the reviewed v5 code (g5a) | 1.4 |
| 5 | The operator | Deploy v5 and BuybackV2 (g5) | 1.5 |
| 6 | The operator | The runner (g6) | 1.6 |
| 7 | The operator | LatchScan indexes v5 (g7, web-host) | 1.7 |
| 8 | Claude | Site to v5: apply-v5, deploy, sign the release | 1.8 |
| 9 | The operator | Check the staged v6 code (g8a) | 3.2 |
| 10 | The operator | Deploy vault v2 and v6 (g8) | 3.3 |
| 11 | The operator | LatchScan indexes v6 and vault v2s (g11, web-host) | 3.3b |
| 12 | Claude | Site to v6 (apply-v6), the mainnet signer v2 and hot signer, deploy, sign the release | 3.4 |
| 13 | The operator, offline | Make Latch's vault v2 with the signer v2 | 3.5 |
| 14 | The operator | Deploy it (g9) | 3.6 |
| 15 | Claude | Prepare the new LATCH's launch page | 3.7 |
| 16 | The operator | Announce the move, then launch the new LATCH from the steward wallet (not before 2026-12-09 08:33 UTC) | 3.8 |
| 17 | The operator, optional | The seed buy (g10) | 3.8b |
| 18 | The operator, when there is buyback HYPE | Burn the new LATCH with it (G-2) | 3.10 |

The commands themselves, in the same order:

```powershell
ssh ops-host "bash /srv/latch-staging/g4-vault.sh"
```
(step 3; first `Get-Content -Raw "$HOME\latch-vault-policy.json" | ssh ops-host "cat > /srv/latch-vault-policy.json"`, then the same line with `--send`)

```powershell
ssh ops-host "bash /srv/latch-staging/g5a-refresh-evm.sh /srv/latch-staging/evm-ccde248.tar"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g5-v5.sh <Latch's vault>"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g5-v5.sh <Latch's vault> --send"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g6-runner.sh <Latch's vault> --buyback-v2"
```
```powershell
ssh web-host "bash /srv/latch-staging/g7-scan-v5.sh <v5 pad>"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g8a-stage-v6.sh /srv/latch-staging/v6-9941057.tar"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g8-v6.sh"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g8-v6.sh --send"
```
```powershell
ssh web-host "bash /srv/latch-staging/g11-scan-v6.sh <v6 pad> <vault v2 factory> <v6 deploy block>"
```
```powershell
Get-Content -Raw "$HOME\latch-vault-v2-policy.json" | ssh ops-host "cat > /srv/latch-vault-v2-policy.json"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g9-vault-v2.sh"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g9-vault-v2.sh --send"
```
Step 16 is a button on `latch-v6-launch.html` in the steward's wallet. Step 17 is in 3.8b. Step 18:
```powershell
ssh ops-host "cd /srv/latch-v6/evm && KEY_FILE=<key of the wallet holding the buyback HYPE> node scripts/burn-latch.mjs <HYPE>"
```
```powershell
ssh ops-host "cd /srv/latch-v6/evm && KEY_FILE=<key of the wallet holding the buyback HYPE> node scripts/burn-latch.mjs <HYPE> --send"
```

---

## Part 1: v5 goes live (ready once step 0 is staged)

Already done:
- Go-live 1, the canary and vault factory: live on mainnet since 2026-12-05.
- Go-live 2, the signer and site config: done.
- Go-live 3, LatchScan's vault pages: live (`pq.conf` on web-host).

Checked 2026-12-08:
- The archive staged on 2026-12-07 (`evm-v5-migration.tar`) predates review 24's H-1 fix to `LatchDropV5`, so don't use it. Claude staged `evm-ccde248.tar` on 2026-12-08 (v5 as reviewed in 24 and 24a), and `g5a-refresh-evm.sh` now refuses an archive without that fix.
- On 2026-12-07 the deploy key held 0.023 HYPE. Gas was 0.5 gwei.

### 1.1 the operator: top up the deploy key

Bring `0xA37a48C9e395760ffA1d142576d927A4949Acf1f` on Elysium to about 0.1 HYPE (from 0.023 on 2026-12-07, about 0.08 HYPE). That covers both parts at 0.5 gwei:
- Steps 1.3 and 1.5 cost at most about 0.015 HYPE.
- Step 3.3 checks the key holds 1.5 times its gas limits: about 0.03 HYPE at 0.5 gwei, 0.06 at 1 gwei.
- Step 3.6 costs about 0.001 HYPE.
Check the gas price on the day; at 1 gwei, bring it to about 0.13.

### 1.2 the operator, offline: make Latch's vault

1. Copy `pq/dist/latch-vault-signer.html` to a computer, then **turn its internet off**.
2. Check its SHA-256 (PowerShell: `Get-FileHash latch-vault-signer.html`). It must be `EB02F8A66DFA50E0B0FBD6810472283B8EAE4FB7FABBFDC4E2C9DA362A15633B`.
3. Open it and make a vault with these settings (decision D-7):
   - new 24 words;
   - Elysium, index 0;
   - GUARDED;
   - owner: a wallet you control that is not the deploy key;
   - delay 72 hours;
   - the canary box ticked.
4. Write the 24 words on paper.
5. Save the Policy box as `latch-vault-policy.json`, and write down the vault address the page shows.
6. Close the page. Then copy only the JSON file to your PC's home folder.

### 1.3 the operator: deploy that vault

```powershell
Get-Content -Raw "$HOME\latch-vault-policy.json" | ssh ops-host "cat > /srv/latch-vault-policy.json"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g4-vault.sh"
```
Check that the printed address equals the one the signer showed, then:
```powershell
ssh ops-host "bash /srv/latch-staging/g4-vault.sh --send"
```

### 1.4 the operator: load the reviewed v5 code

```powershell
ssh ops-host "bash /srv/latch-staging/g5a-refresh-evm.sh /srv/latch-staging/evm-ccde248.tar"
```
The last line starts with `REFRESHED`.

### 1.5 the operator: deploy v5 and BuybackV2, with that vault as treasury

```powershell
ssh ops-host "bash /srv/latch-staging/g5-v5.sh <Latch's vault>"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g5-v5.sh <Latch's vault> --send"
```
Send Claude the `LIVE` line.

### 1.6 the operator: the runner

```powershell
ssh ops-host "bash /srv/latch-staging/g6-runner.sh <Latch's vault> --buyback-v2"
```

### 1.7 the operator: LatchScan indexes v5

```powershell
ssh web-host "bash /srv/latch-staging/g7-scan-v5.sh <v5 pad>"
```

### 1.8 Claude: the site goes to v5

1. `bash ops/apply-v5.sh`, then `bash deploy.sh`, then `bash release/sign-release.sh`.
2. Check the live site: the launch, coin and migration pages, and preflight.
3. Update WRITEUP.md, the README status list, and the Connect posts.
4. Post the migration teaser, with the live link.
5. Commit, then push to `LatchedPad-Dev/LatchedPad` when the operator says.

---

## Part 2: before v6 (gates)

v6 is built and rehearsed but not reviewed by anyone but its author. These come first:

| Gate | State |
|---|---|
| v5 live and settled (Part 1) | waiting on Part 1 |
| Vault v2: author review (audits/23) | done, 2 medium and 2 low fixed |
| Vault v2 and v6: a separate review | done: reviews 24, 24a and 24b (the recheck, 2026-12-08), every finding fixed in 9941057 |
| Vault v2: symbolic proofs of I1 to I6 (PLAN-V5-V6.md 3.1) | not started. The operator may decide to ship on the reviews alone |
| Site and LatchScan for v6 | built 2026-12-08: launch and coin pages, `ops/apply-v6.sh`, LatchScan's v6 pad and vault v2 pages and feeds, `g11-scan-v6.sh` |
| Announce LATCH's move to holders, with the window, well before it opens | The operator's timing |
| Fork rehearsal of Parts 1 and 3 | passed 2026-12-08 (below) |
| Old LATCH 7 days on the Hub (the drop's gate) | opens 2026-12-09 08:33 UTC |
| The operator's decisions G-1 to G-4 (below) | G-1, G-2 and G-3 decided 2026-12-07. G-4 needs nothing before launch. G-5: the seed buy (3.8b) is optional, and there's no HYPE for it now |

**Decisions for the operator:**

- **G-1. The new LATCH's settings,** in `evm/latch-v6-launch.json`. Defaults:
  - supply 1 billion;
  - vaults only;
  - 90% set aside for old LATCH holders, which is the most the pad allows;
  - a 180-day window (The operator, 2026-12-07: "Shorter window");
  - one stage: a 1% fee, split 30% to Latch's vault v2, 30% to holder rewards, 20% to buy-and-burn and 20% to the Snowball pool;
  - an opening price equal to old LATCH's pool price at launch, divided by the swap rate. The price per coin carries over; the depth to sell into does not (G-5).
- **G-2. The buyback after LATCH moves.** BuybackV2 buys old LATCH on its v4 pool. Once holders move, that no longer helps them. Options:
  - **(a)** Send the buyback HYPE to new-LATCH lockers through `LatchLocks.notifyReward`. The operator first chose this, then dropped it on 2026-12-07: review 24 M-1 showed a lock NFT lets an ordinary wallet control locked coins, so a vaults-only coin can no longer go into LatchLocks.
  - **(b)** A BuybackV3 that buys the new LATCH in its v3 pool. Not built.
  - **(c)** Keep buying old LATCH during the window. Not recommended.
  - **(d) the operator's choice (2026-12-07): burn.** Once LATCH has moved, the HYPE meant for the buyback goes to `LatchZapV6.burnLatch(minLatch, deadline)`. It buys the new LATCH on its curve with all the HYPE sent and sends it to the burn address. It reverts if the curve has moved up past `minLatch`, so a buy placed just before it makes it fail rather than overpay. Send it with `evm/scripts/burn-latch.mjs <HYPE> --send` (from the wallet holding the buyback HYPE): it splits the HYPE into burns of at most 0.5% of the curve's depth, each with a minimum 0.5% under its quote, and stops at the first that would revert (review 24a N-6). BuybackV2 keeps whatever HYPE it already holds (nobody can take it out) and goes on buying old LATCH with it.
- **G-3. Latch's vault v2 policy** (the fee seat):
  - GUARDED, with an owner wallet, 72 hours, canary ticked;
  - COMMITTED is optional (a 30-day notice on every spend). Recommended off for a treasury that pays bills.
- **G-4. Old LATCH's v4 position** is held by Montra's hook. Whether anyone can remove it is still unchecked. Until then it stays as an exit for holders who sell instead of moving.
- **G-5. Depth for the new LATCH at launch.**
  - A sale on the curve is paid only from HYPE buyers have put in. Right after launch that is close to nothing.
  - In the rehearsal, 3.04M new LATCH sold for 0.0045 HYPE. Old LATCH's pool holds about 61 HYPE.
  - Holders who move early keep their share and the price, but cannot sell much until buyers come.
  - Options:
    - **(a)** Latch's vault buys on the new curve at launch. This puts HYPE in, but it also raises the price.
    - **(b)** The G-2 buyback HYPE goes into the new curve.
    - **(c)** Launch as is, and say plainly in the announcement that depth builds with buyers.
  - The 30-day release already spreads out early selling.
  - **(a) rehearsed on the fork, 2026-12-08.** Latch's fee vault bought on the new curve with its cold key (`BUY_CURVE`, 585,436 gas) right after launch. The opening price was 1.5315e-7 HYPE.
    - The v3 pool held only 0.0046 HYPE at launch, so the curve is the only place to sell.

    | Seed (HYPE) | LATCH bought | Price vs opening | Sell 1M (a top holder's first day) | Sell 4.5M (top five's first day) | Sell 30M (a top holder's whole share) |
    |---|---|---|---|---|---|
    | 0 | 0 | 1.00× | 0.005 HYPE (3%) | 0.005 (1%) | 0.005 (0%) |
    | 1 | 6.07M | 1.13× | 0.170 (111%) | 0.738 (107%) | 0.985 (21%) |
    | 2 | 11.4M | 1.28× | 0.191 (125%) | 0.828 (120%) | 1.965 (43%) |
    | 5 | 24.4M | 1.75× | 0.262 (171%) | 1.128 (164%) | 4.906 (107%) |
    | 10 | 39.3M | 2.71× | 0.404 (264%) | 1.722 (250%) | 8.255 (180%) |
    | 20 | 56.4M | 5.26× | 0.780 (509%) | 3.253 (472%) | 14.171 (308%) |
    | 40 | 72.1M | 12.87× | 1.883 (1230%) | 7.557 (1097%) | 28.182 (613%) |

    Each sale figure is net HYPE after the 1% fee. The percentage is that sale's share of its value at the opening price.
  - **What the table shows:**
    - The curve has only 15.3 HYPE of virtual depth, so a seed moves the price by about ((15.3 + seed) / 15.3)². The price goes up 13% at 1 HYPE, 75% at 5 and 2.7 times at 10.
    - A seed adds about its own size in HYPE that holders can sell into. Above about 2 HYPE, the first sellers get well above the opening price, paid out of Latch's HYPE. Latch's vault is left holding coins that fall back as they sell.
    - With 1 to 2 HYPE, the first day's release of the five largest holders sells at about the opening price (107% to 120%). The 30-day release then caps how much can be sold on any later day.
    - A seed adds depth on one side only. Depth on both sides at the opening price would need a v3 position of HYPE and new LATCH. Vault v2 has no action for that today.
  - **2026-12-08:** the operator chose a 2 HYPE seed, then said there's no HYPE for it now. **The seed is optional.**
    - The launch, the move and the 30-day release all work without it.
    - Until a seed or the first buyers arrive, holders who move have almost nothing to sell into on the curve.
    - Step 3.8b can run any time after the launch, with whatever amount is on hand. Fees the vault collects can pay for it later.
    - Without a seed, the announcement should say plainly that selling depth on the new curve builds with buyers.
  - The fork rehearsal still runs a 2 HYPE seed, so the step stays tested.
  - To run the study again: `SEED_STUDY="1,2,5,10,20,40" bash scripts/rehearse-v6.sh` on ops-host.

---

## Part 3: vault v2, v6 and LATCH's move

### 3.1 Claude: stage v6 on ops-host

Claude staged a `git archive` of `evm/` and `pq/` from commit 9941057 at `/srv/latch-staging/v6-9941057.tar` (2026-12-08). Then:

### 3.2 the operator: check the staged code

```powershell
ssh ops-host "bash /srv/latch-staging/g8a-stage-v6.sh /srv/latch-staging/v6-9941057.tar"
```
It compiles vault v2 and v6, and runs their tests, v5's tests and the ports check. It sends nothing. The last line starts with `STAGED`.

### 3.3 the operator: deploy vault v2 and v6 (mainnet)

```powershell
ssh ops-host "bash /srv/latch-staging/g8-v6.sh"
```
The dry run prints every address it will deploy:
- the vault v2 factory, its verifier and implementation;
- the drop, the token implementation, the ext, the v6 pad and its zap (LatchZapV6, for wallets trading coins paired with the new LATCH).

The factory names the pad ahead of time, so the script stops if the key's nonce moves.

The rehearsal of 2026-12-07 (with the LATCH pairs, the zap and the review 24 fixes) used 23.3M gas for the seven contracts, about 0.012 HYPE at 0.5 gwei. The script stops unless the key holds 1.5 times its gas limits (39.5M gas): about 0.03 HYPE at 0.5 gwei, 0.06 at 1 gwei. Check the gas price on the day and top up to match. Then:
```powershell
ssh ops-host "bash /srv/latch-staging/g8-v6.sh --send"
```
Send Claude the `LIVE` line.

### 3.3b the operator: LatchScan indexes v6 coins and vault v2s

The three values are on the `LIVE` line of 3.3 (the v6 pad, the vault v2 factory) and in the record (`deployedAtBlock`).
```powershell
ssh web-host "bash /srv/latch-staging/g11-scan-v6.sh <v6 pad> <vault v2 factory> <v6 deploy block>"
```
The last lines say both services are active and the API answers. It backs up the old files first and says how to go back.

### 3.4 Claude: the site and the v2 signers for mainnet

1. `bash ops/apply-v6.sh`: reads the v6 record on ops-host, checks every address and link on chain, and writes `V6PAD` and `PQVAULT2_LIVE` (with the factory and implementation code hashes) into `app/js/config.js`.
2. Writes the vault v2 factory and implementation into the signer v2's `DEPLOYED` line, as `apply-pq.mjs` did for v1, builds both signer pages (`pq/scripts/build-signer-v2.mjs`), and sets `SIGNER2` to the signer v2's SHA-256.
3. `bash deploy.sh`, then `bash release/sign-release.sh`. Checks the live launch page (the "Who can hold it" option and the migration window), a coin page, and LatchScan's vault page.
4. Sends the operator `latch-vault-signer-v2.html` and its SHA-256.

### 3.5 the operator, offline: make Latch's vault v2

1. Copy `latch-vault-signer-v2.html` to the offline computer, then **turn its internet off**. Check its SHA-256 against the one Claude sent.
2. Make a vault with:
   - **new 24 words** (not the vault v1 words);
   - Elysium, vault number 0;
   - the policy from G-3.
3. Write the words on paper.
4. Save the Policy box as `latch-vault-v2-policy.json`, and write down the address.

### 3.6 the operator: deploy it

```powershell
Get-Content -Raw "$HOME\latch-vault-v2-policy.json" | ssh ops-host "cat > /srv/latch-vault-v2-policy.json"
```
```powershell
ssh ops-host "bash /srv/latch-staging/g9-vault-v2.sh"
```
Check that the address equals the signer's, then:
```powershell
ssh ops-host "bash /srv/latch-staging/g9-vault-v2.sh --send"
```

### 3.7 Claude: prepare the new LATCH's launch

Claude puts the vault from 3.6 in `evm/latch-v6-launch.json` as `feeVault`, then runs `node scripts/latch-v6.mjs` on ops-host. It sends nothing. It:
- reads old LATCH's steward, supply and pool price;
- checks the migration gate;
- simulates the launch from the steward's address;
- writes `dist/latch-v6-launch.html`.

Claude sends the operator that page and the printed summary.

### 3.8 the operator: launch the new LATCH

The launch must come from old LATCH's Hub steward, `0x2bB8312ca9347bbF1c0C2178D62eC2621998f4e5`.
1. Open `latch-v6-launch.html` in the browser that holds that wallet.
2. Check that it sends to the v6 pad, with the launch fee as the value.
3. Press **Send from my wallet**.

Send Claude the transaction hash.

### 3.8b the operator, optional: the seed buy (G-5), any time after the launch

Skip this if there's no HYPE for it; it can run later. For another amount, change `SEED=2` in `g10-seed.sh`. The vault then needs that amount plus 5%.

1. Send **2.1 HYPE** to Latch's vault v2 from any wallet. The pad returns whatever the buy doesn't use to the vault.
2. Get the numbers:
   ```powershell
   ssh ops-host "bash /srv/latch-staging/g10-seed.sh <new LATCH> <Latch's vault v2>"
   ```
   It prints the coin address, pad version 6, the coins to buy and the most HYPE to pay (2.1).
3. **Offline:** open the signer v2. Build the key with your vault v2 words, as in 3.5, and use step 3's "signatures used on chain" from the last check. In step 4, choose **Buy a coin on a Latch curve**, type the four numbers, and sign. Then:
   - copy the transaction data into a file `latch-seed-buy.txt`;
   - export the journal (step 5);
   - close the page.
4. Send the data:
   ```powershell
   Get-Content -Raw "$HOME\latch-seed-buy.txt" | ssh ops-host "cat > /srv/latch-seed-buy.txt"
   ```
   ```powershell
   ssh ops-host "bash /srv/latch-staging/g10-seed.sh <new LATCH> <Latch's vault v2> --send"
   ```
   It checks the data is this buy, for this coin, paying at most 2.1 HYPE, and still affordable. Then it sends it. The last line starts with `LIVE`.

- **If someone buys first:** the price is higher, so the signed buy costs more than 2.1 HYPE. The script stops and nothing is spent. Wait for the signature's deadline, then press "Burn the pending signature" on the page and send that data to the vault. Then run step 2 again and sign new numbers.
- **The signature's deadline** is the page's "Valid for" (1 hour by default, at most 24). Set it long enough to carry the file from the offline computer.
- **On the fork:**
  - the buy took 2.0 HYPE for 9.85M new LATCH, and the price went to 1.23× the opening;
  - the HSS signature run cost 897,237 gas;
  - later, a vault's 3.04M sold for 0.648 HYPE, against 0.0045 HYPE without the seed.

### 3.9 Claude: after the launch

- Check the new LATCH's coin page: wallets see that only vaults can hold it, its chart comes from its curve, and its migration box takes a vault address (showing its key id) or a vault v2 policy (showing its terms in words, `migrateIntoNewVault`).
- Don't connect the new LATCH, or any vaults-only coin, to the Hub (review 24b N-3).
- Check LatchScan lists the new LATCH and shows Latch's vault v2 with its feed.
- Update WRITEUP.md, the README status list and the posts. Sign the release.

### 3.10 the operator: burn the new LATCH with buyback HYPE (G-2)

Whenever HYPE for the buyback has built up in a wallet the operator controls. The dry run prints the plan: how many burns, each at most 0.5% of the curve's depth, and what the first would burn.
```powershell
ssh ops-host "cd /srv/latch-v6/evm && KEY_FILE=<key of the wallet holding the buyback HYPE> node scripts/burn-latch.mjs <HYPE>"
```
```powershell
ssh ops-host "cd /srv/latch-v6/evm && KEY_FILE=<key of the wallet holding the buyback HYPE> node scripts/burn-latch.mjs <HYPE> --send"
```
Each burn is checked before it is sent, with a minimum 0.5% under its quote. If the price moves past one, the run stops and the HYPE not yet sent stays in the wallet.

### Signer pages: a signature the vault can no longer use (review 24 L-1)

If the vault's key changes (a rotation, or the hot key cleared or replaced) while a signature is pending, that signature can't run and can't be burned. After its deadline plus 10 minutes, press **Abandon a pending signature the vault can no longer use** on the signer page. It reads the vault's key from the RPC in step 3 and drops the entry only if the key really changed. The journal keeps its counter past that signature, so it is never signed again. Export the journal after.

---

## What the rehearsal shows

`evm/scripts/rehearse-v6.sh` runs Parts 1 and 3 on a private fork of Elysium mainnet:
- v5 as in 1.5;
- vault v2 and v6 with the real `deploy-v6.mjs`;
- the new LATCH launched as old LATCH's real steward;
- the five largest real wallet holders of old LATCH moving into new vaults v2, collecting after 30 days, and trading from a vault on the curve (the pool refuses a vault's swap since review 24a);
- a LATCH pair: launch, zap buy and sell, the roll, `burnLatch` and `burn-latch.mjs`;
- the fee vault collecting its fees;
- the sweep after the window.

It passed on 2026-12-08 on the final code (commit f0551be), with mainnet state up to block 19901626.
- The opening price matched old LATCH's pool price divided by the rate (0.9309).
- Every holder's vault held exactly its quote after 30 days.
- A swap into a plain wallet and a wallet's buy were both refused.
- The 770M nobody swapped for went to the burn address.

Gas figures and the two things it found (the 7-day gate date and G-5) are in PLAN-V5-V6.md 3.9.

To run it again on ops-host, from `/srv/v6/evm`: `bash scripts/rehearse-v6.sh`. It takes about 10 minutes and sends nothing to mainnet.
