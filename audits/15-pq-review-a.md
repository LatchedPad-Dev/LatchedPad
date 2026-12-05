Review A: Latch post-quantum vault (Phase 1 code), independent internal review

Date: 2026-12-03 (UTC). Reviewer: an AI agent (Claude) separate from the one that wrote the code, told to find ways to steal, lock or misaccount funds and to edit nothing. The PoC it wrote is in `audits/poc/15-poc-a.test.mjs` and `audits/poc/15-grind.c`. Machine paths are replaced with `<repo>/` or `<box>/`. What was fixed, and the tests that now cover each finding, follow the report (section "Fixes").

## What I covered and how
I read every in-scope file line by line: LatchLMS.sol, LatchPQVaultTypes.sol, LatchPQVaultFactory.sol, LatchPQVault.sol, LatchCanary.sol, js/lms.mjs, js/signer-core.mjs, signer/signer.js and signer.html, scan/vaults.mjs, vaultView in app/js/pages/scan.js, and vaultPass plus the vaultTokens fill in evm/scripts/runner.mjs. I checked them against RFC 8554 (Algorithms 4b and 6a, Appendix A), paper §3.2 and III.2, and the live Latch contracts the vault calls (LatchLocks, LatchLend, LatchHub, LatchAlliances, LatchPadV4/Base).

For the LMS verifier I went through the inline assembly byte by byte: buffer offsets and overlaps, digit and checksum extraction, the order of children up the tree, the typecode and length checks. I also recomputed the LAUNCH_V4 selector from the V4 struct definitions.

I ran PoCs on `<box>` in my own copy, on a local Hardhat chain only. The PoC file is `audits/poc/15-poc-a.test.mjs`. It uses a small C grinder, `audits/poc/15-grind.c`. All four PoC tests pass. I also rebuilt the signer, and the result matches dist/manifest.json byte for byte (sha256 0139d667…b9a8). Nothing touched a public chain, keys or services.

## Findings (most severe first)

### 1. High: the signer's leaf journal is keyed by vault address, but the one-time key is keyed only by (chain, index). The result is reuse of a one-time key and a forged EXIT.
**Where**
- pq/signer/signer.js:75: `journal = (await loadJournal(vault)) || S.newJournal(vault)`.
- pq/js/signer-core.mjs:29-37: derive() uses only chainId and j, never the policy.
- signer-core.mjs:112-123: newJournal starts at 0, and canSign never refuses when the chain counter (minedNext) is above j.next.
- signer-core.mjs:138-143: restore is a manual button only.

**Defect**
- Paper rule (a) says "record leaf q used under key K". The page records leaves under the vault address instead.
- The same phrase and index with any change in policy gives the same (I, root) but a new vault address. That includes owner, delay, the canary checkbox, GUARDED vs LOCKED, and the typed factory or implementation address. The page then silently builds a fresh journal at leaf 0 and says "Leaves used on this device: 0 of 1024".
- The same happens on any device, browser, profile or private window without that IndexedDB entry. Restore and the chain check are optional, and sign() goes ahead even when the "mined" field shows the chain ahead of the device.
- The paper's claim that "each vault has its own (I, root)… one key, one vault holds by construction" is false for this code. The existing scan-vaults test itself deploys a GUARDED and a LOCKED vault on one key.

**Scenario**
1. The user builds index 0 as GUARDED (vault A), then rebuilds index 0 as LOCKED (vault B) and funds B.
2. A signature on A at leaf 0 is released and does not land: the tx reverts (bytes public in calldata), the deadline passes, or a relayer holds it.
3. Journal B is at 0, so the next signature on B also uses leaf 0 with a different message. If that one also fails or sits unmined, an attacker now holds two W4 signatures on leaf 0 while nextLeaf[key] = 0.
4. The attacker grinds the randomizer C until every digit of a chosen message is at or above the per-chain minimum of the two signatures. They then assemble a valid signature for any vault on that key, for example EXIT to themselves.

**How expensive is the forgery** (exact DP over the checksum, 6,000 random pairs)
- With two leaked signatures: 23% of pairs are forgeable with at most 2^40 SHA-256 calls (minutes on one GPU), 7.5% with at most 2^35, and 33% with at most 2^50.
- With three leaked signatures: median 2^31, and 87% at most 2^40.

**Reproduced**
- PoC test F1 uses the real signer-core keygen, policy, vaultAddress, newJournal and sign.
- The first executePQ on A reverts and leaves nextLeaf at 0. Journal B then signs leaf 0 again.
- To keep the runtime short, the PoC redrew the honest C for B until the pair was forgeable at ≤2^28 (332 draws). The grinder then found a forging C in 14.2M trials (25 s on the shared box).
- The forged EXIT on LOCKED vault B was accepted: the thief took 10 HYPE and 1,000 tokens.

**Fix**
- Key the journal by keccak(I, root), i.e. by (chain, index), not by vault address.
- Refuse to sign on a key with no local journal until the user has read nextLeaf[key] and run restore.
- In canSign, refuse when minedNext > j.next.
- Warn when a different policy is built on an index that already has a journal.
- Better still, bind the policy into the derivation or refuse a second policy per index, and fix the paper's claim.

### 2. Medium: the 8-leaf reserve blocks EXIT and vetoAll too, so funds get stuck in LOCKED vaults and the veto is lost in GUARDED vaults.
**Where:** pq/js/signer-core.mjs:110 and :120-121; signer.js:127.

**Defect**
- canSign refuses every kind once fewer than 9 leaves are left. Its own message says "Move everything out with one EXIT", but EXIT is refused as well, and so is VETO.
- Paper rule (e) says the reserve exists to leave "room for one restore jump and one EXIT".
- restore() adds +8, so a restore with the chain counter at 1008 or more leaves zero signable leaves, even though 16 real leaves remain.

**Scenario**
- LOCKED vault, journal at 1016: the shipped signer can never sign again, so the funds stay put unless the user builds their own LMS tooling.
- GUARDED vault at 1016: a thief with the ECDSA key requests EXIT, and the user's veto is refused, so the funds are taken after the delay.

**Reproduced:** PoC test F2. At next=1016, sign() throws "Only 8 leaves left" for both EXIT and VETO. restore(…, 1008, 0) gives next=1016, and canSign returns false.

**Fix:** Below the threshold, allow only EXIT (all assets) and VETO, or reserve the last leaves for exactly those kinds. Make the warning at 64 say to migrate now.

### 3. Medium: the Atom alert feed can be flushed for almost nothing, so a theft request never reaches the owner.
**Where:** scan/vaults.mjs:125 (`slice(-100)`); LatchPQVault.sol:191-194 (`receive()` accepts 0 wei and emits Received).

**Defect**
- The feed contains only the last 100 non-LeafUsed events.
- Anyone can add Received events with zero-value transfers. One helper contract can emit 100 in a single transaction for well under 1M gas.

**Scenario**
1. A thief with the owner key calls request(EXIT to self).
2. In the same block or the next, they send 100 transfers of 0 wei.
3. Every later poll of /vault/<addr>/feed.xml no longer contains "Owner request". The feed is the only alert channel built, so a feed-reader user never sees it and the thief executes after the delay. The /vault page's pending table still shows the request.

**Reproduced:** PoC test F4 against the real indexer. Afterwards the page shows pending [EXIT], the feed has 100 entries, and none of them is the request.

**Fix**
- Always include every live pending Requested event in the feed, regardless of age.
- Drop Received events below a minimum, or emit Received only for msg.value > 0 (and consider not indexing them in the feed at all).
- Make entry ids unique per log (tx plus logIndex). Today they are tx:name:block, so same-name events in one tx collapse.

### 4. Medium (display): "Signing keys left" counts this vault's LeafUsed events instead of reading the key's counter, so the page overstates the leaves left.
**Where:** scan/vaults.mjs:94 and :103; app/js/pages/scan.js:469.

**Defect**
- leavesLeft = 1024 − (distinct q seen on this vault).
- The chain enforces nextLeaf[key], which is shared by every vault on the key and skips leaves after restore jumps, expired signatures and out-of-order use.

**Scenario**
- Vault v1 used leaves 0, 9 and 500. The key really has 523 left, but the page shows 1021 for v1 and 1024 for v2 on the same key.
- If v1 exhausted the key, LOCKED vault v2 would show "1024 of 1024" while every signature for it reverts with LeafSpent, so its funds are stuck.

**Reproduced:** PoC test F3.

**Fix:** Compute leaves left as 1024 − nextLeaf[key], from LeafUsed max(q)+1 per key or from a factory read. Also show which other vaults share the key.

### 5. Low: owner requests are shown by kind only; the payload is never decoded on the page or in the feed.
**Where:** scan/vaults.mjs:88 and :111; scan.js:471.

**Defect:** The paper (§3.2.8) requires notices "with the decoded action". The page and the feed show only, for example, "SEND_ERC20".

**Scenario:** An owner who often requests SEND_ERC20 to themselves cannot tell a thief's SEND_ERC20 or EXIT-to-attacker apart from their own request, so they don't veto.

**Fix:** Decode the payload per kind and show recipient, token and amount.

### 6. Low: runner vaultPass checks only that the address is some factory vault, not that it is Latch's.
**Where:** evm/scripts/runner.mjs:232-238.

**Defect**
- The comment says "a look-alike address is refused". In fact anyone can deploy factory vaults with arbitrary policies, and can grind lmsI or freezeHead to give the CREATE2 address a chosen prefix and suffix (32 bits is cheap).
- An address-poisoned LATCH_VAULT that points at an attacker's factory vault passes isVault, and the treasury's swept tokens and HYPE are forwarded there daily.

**Fix:** Pin the expected keyOf (or lmsRoot) and policy in config and check them.

### 7. Low: the signer accepts a GUARDED policy with owner = 0x000…0, which the factory can never deploy.
**Where:** pq/js/signer-core.mjs:53-56; signer.js:100.

**Defect:** `!owner` is false for the zero-address string, so policy() returns owner 0 with startLocked false. The factory's valid() rejects it with BadPolicy.

**Scenario:** The page then says "fees can already be sent to this address". Fees or HYPE sent to that counterfactual address, or a launch payee set to it, are lost for good.

**Reproduced:** Node check: policy() accepted it. The repo's vault.test shows deploy reverting with BadPolicy for owner zero.

**Fix:** Run the same valid() checks in policy(), and simulate deploy(P) before showing the address.

### 8. Low (conditional): the indexer reads to the chain head with no confirmation depth and never re-scans.
**Where:** scan/vaults.mjs:53-75.

**Defect:** If a reorg moves a Requested tx into a block range already scanned, the event is never fetched, and the page and feed miss a pending theft request. This matters only if Elysium can reorg; I did not establish that it can.

**Fix:** Lag a few blocks behind the head and re-scan a trailing window.

### 9. Informational
- **runner.mjs:239-241, :305:** vaultPass forwards the treasury's entire balance of every swept quote, not the amount swept. LATCH is a pairable quote, so any LATCH the deploy key holds for other uses would go into the vault every day.
- **signer.js:144:** the freeze text says a code cancels "once", but code #n lets its holder derive and use codes 1..n, so it allows n freezes. Harmless (freeze only cancels).
- **Tests that prove less than they claim:**
  - vault.test.mjs:373 hard-codes the selector 0x96401e4b rather than deriving it from the V4 ABI. I recomputed it from LatchPadV4's Launch struct, and it is correct.
  - The action tests use MockLatch's fallback, so they prove the selector and sender, not the real contract semantics. I checked every interface signature against the live contracts by hand, and all match.
  - signer.test's check of rule (e) tests only SEND_HYPE, which hides finding 2.
  - No test covers two journals on one key, which hides finding 1.

## Checked and found sound
- **LatchLMS:** exact length; the leaf index inside the signature equals q, and q < 1024; both typecodes checked; Q = H(I|q|8181|C|m); digits and the checksum with ls = 4; chain hashing layout I|q|i|j|tmp (55 bytes); K buffer (2166 bytes) with no overlap with the chain and node buffers; leaf hash; left/right order up the tree; path offset 2188. This matches RFC 8554 6a. The JS reference (lms.mjs) also matches RFC keygen and signing, including Appendix A x_q derivation and the path.
- **Message and hashes:** message and payload hash bind domain, chainid, vault, q, deadline, kind and keccak(abi.encode(Action)), re-encoded canonically from calldata. VETO uses kind 0xFF with a zero hash, and executePQ refuses kind > 18, so the two cannot be swapped. signer-core's salt, actionHash, message and EIP-1167 address match the OZ 5.1 Clones bytecode.
- **Factory:** consumeLeaf is restricted to isVault, the key is taken from keyOf[msg.sender], leaves only move forward, and a squatter vault on someone else's root cannot advance the counter. init is factory-only and runs once. The implementation and non-factory clones are inert (_state).
- **Vault state machine:** the guardedOwner check also reads the canary live; seal, vetoAll and the canary are one-way into LOCKED; execute checks epoch, readyAt and the 7-day window, and deletes the request before acting; freeze bumps the epoch; one shared reentrancy guard covers every state-changing entry; receive() and onERC721Received work under LatchLocks' 50k-gas payout. No immediate ECDSA path lowers holdings: unlist only cancels a listing, and claimLock refuses listed locks.
- **Calls into live contracts:** every interface the vault uses matches the live contracts (Locks, Lend, Hub, Alliances, PadV4 claimCreatorFees), and proceeds land in the vault. The LAUNCH_V4 selector is correct and fixed.
- **Canary:** the digest binds chainid, the contract and the sender; a zero result from ecrecover is rejected; the target is derived by RFC 9380 hash-to-curve, with a known-answer check in canary-target.mjs.
- **Signer page output:** writes to the page avoid HTML injection except the word list (wordlist-only). The journal is saved before the signature is shown. The deadline cap is 24 hours.

## Fixes (added after the review, by the code's author)

No contract changed. Every fix is in the signer, LatchScan's indexer or the runner, and each has a test.

| Finding | Fix | Test |
|---|---|---|
| 1 | The journal is stored per LMS key (`keyId(P)` = keccak256(I‖root), equal to the factory's `keyOf`) and lists every vault it signed for. A key the device has never seen cannot sign until the chain's `nextLeaf` is read or a restore runs. `canSign` refuses when the chain's counter is ahead of the device. Building a second policy on an index says that both share one key and one counter. | `signer.test.mjs` "one journal per LMS key…" |
| 2 | Below 9 leaves only EXIT and veto may sign; the last leaf too. `restore` near the end of a key stops at leaf 1023, so one leaf is always left. The warning at 64 leaves says to move everything to a vault on a new index. | `signer.test.mjs` "the last leaves are kept for EXIT and veto…" |
| 3 | The feed always carries every live pending owner request, whatever its age. Transfers under 0.001 HYPE are not indexed. Entry ids are `tx:logIndex`. | `scan-vaults.test.mjs` "a thief's request stays in the feed…" (20 zero-value and 105 small transfers after the request) |
| 4 | Leaves used and left come from the key's counter, max(q)+1 over every vault on the key; the page lists the other vaults that share the key. | `scan-vaults.test.mjs` LOCKED vault on the same key shows 1 used |
| 5 | Owner requests are decoded on the page and in the feed: amount and recipient for SEND_HYPE, token, recipient and amount for SEND_ERC20, NFT and id for SEND_NFT, the destination for EXIT and LOCK_WITHDRAW. | `scan-vaults.test.mjs` (EXIT shows "move everything to 0x…") |
| 6 | The runner also requires `keyOf(LATCH_VAULT)` to equal `LATCH_VAULT_KEY`. | `runner-vault.test.mjs` "another factory vault (a different LMS key) gets nothing" |
| 7 | `policy()` refuses a GUARDED owner of 0x0; the page's chain check also calls the factory's `valid(P)` and says not to send anything when it is false. | `signer.test.mjs` "a GUARDED policy with the zero address as owner is refused" |
| 8 | Each sync re-reads the last 64 blocks; inserts are idempotent on (tx, log index). | covered by every indexer test (each sync re-reads) |
| 9 | The runner forwards only what the sweeps brought in (`state.vaultOwed`, per token). The freeze text says code #n allows up to n freezes. | `runner-vault.test.mjs` (the treasury keeps 2 of 9 tokens that were not swept) |

The paper's sentence that each vault has its own (I, root) is wrong for this code: every policy on one phrase, chain and index shares the key. The write-up (`WRITEUP.md`) states it as the code has it.
