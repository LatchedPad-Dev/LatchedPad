Review B: post-quantum vault code (LatchLMS, factory, vault, canary, signer, scan indexer and page, runner vaultPass)

Date: 2026-12-03 (UTC). Reviewer: an AI agent (Claude), separate from the code's author and from review A, told to find ways to steal, lock or misaccount funds and to edit nothing. It reviewed the code as it stood before review A's fixes. Its PoCs are in `audits/poc/16-*`. Machine paths are replaced with `<box>/`. What was fixed follows the report (section "Fixes").

## Summary

I read every in-scope file. LatchLMS was checked line by line against RFC 8554 Algorithms 4b and 6a. The vault, factory and canary were checked against paper §3.2, the invariants in §4 and the Latch contracts the vault calls (LatchLocks, LatchLend, LatchPadV4 `launch`/`claimCreatorFees`, LatchHub, LatchAlliances). For the off-chain side I read the signer core and page, the indexer and page, and the runner. I looked at each part from several angles: a stranger, a thief holding the owner key, a malicious relayer or RPC, and an honest user making ordinary mistakes.

The contracts are in good shape. I found no way to take funds that bypasses the signature or the delay. The serious problems are off-chain:
- the signer can release two signatures on the same one-time leaf, and that turns into a forged EXIT;
- the alert feed can be emptied of a thief's request by anyone.

**How I tested.** I made a private copy on `<box>` and ran PoCs against local Hardhat only:
- `16-reviewB-signer.test.mjs`: 5 cases, all pass.
- `16-reviewB-scan.test.mjs`: 2 cases, all pass.
- `16-reviewB-forge2.mjs`: end-to-end forgery; log in `16-forge2.log`.

The forgery-cost numbers come from an exact dynamic-programming calculation, `16-forge.py`. I checked it against Monte Carlo on loosened floors: 8.03e-3 vs 8.09e-3, and 1.98e-3 vs 1.95e-3.

Nothing was broadcast to any public chain. No key file or live service was touched.

## Findings, most severe first

### 1. HIGH: the signer can release two signatures on one leaf of one key, and that is enough to forge an EXIT that empties the vault

**Where:**
- `pq/js/signer-core.mjs:30-36`: the key depends only on chain and index.
- `pq/js/signer-core.mjs:113-118`: an expired, unmined in-flight leaf is dropped and signing moves on.
- `pq/js/signer-core.mjs:139-143`: restore jumps 8.
- `pq/signer/signer.js:75`: the journal is keyed by vault address.
- `pq/signer/signer.js:111-128`: the in-memory journal is never re-read before signing.
- `pq/signer/signer.js:147-160`: the journal can be exported but there is no import.
- `pq/contracts/LatchPQVault.sol:239-244, 254-260`: a leaf is consumed only when the deadline is live and the action succeeds.

**Defect.** The honest-signer assumption (paper §4.1 H, "no two released signatures share a leaf") is not enforced. Paper rule (d) assumes "at most one released-but-unmined signature". But rule (b), as coded, lets the signer move on once a deadline passes unused. Every send that expired or reverted therefore leaves a released signature on a leaf that is still spendable on chain. Nothing bounds how many there can be. A reverted `executePQ` also publishes the signature in its calldata.

Four ordinary ways to reach a second signature on such a leaf:
- **(i) Same index, different policy.** Policy here means LOCKED vs GUARDED, delay, owner or canary flag. The page defaults to LOCKED; the paper's default is GUARDED. Each policy gives a different vault address with the same (I, root), so a new journal starts at leaf 0. This also breaks the paper's "one key, one vault by construction" (§3.2.6).
- **(ii) Restore after skipped leaves.** If 8 or more sends failed or expired, restoring on a new device sets the next leaf to on-chain counter + 8, which was already released.
- **(iii) Lost journal.** A new browser, profile or cleared storage starts at 0. The exported journal cannot be imported, and the chain check is optional.
- **(iv) Two tabs.** Each tab signs from its own stale copy of the journal.

**Consequence.** With two LMOTS W=4 signatures on leaf q, anyone can sign any message whose 67 digits are each at least the smaller of the two signatures' digits. They do this by grinding the randomizer C, at one SHA-256 per try. Over 400 random pairs, the exact cost was:
- 7% of pairs: 2^35 tries or fewer;
- 20%: 2^40 or fewer, which is minutes on one GPU;
- 30%: 2^45 or fewer;
- median: 2^61.

The forger chooses kind, payload, deadline and vault (any vault on that key). A relayer handed the second signature can simply withhold it and grind.

**Reproduced.**
- `reviewB-signer.test.mjs` cases 1, 2 and 5 show paths (i), (ii) and (iv) each producing two signatures on one leaf. For example: "restored device signed leaf 8 which the first device had released".
- `reviewB-forge2.mjs` runs end to end on Hardhat against the real vault and factory:
  - honest signature 1 on leaf 0 reverts (send larger than the balance), and nextLeaf stays 0;
  - honest signature 2 on leaf 0 is withheld by the relayer;
  - the attacker grinds 2^22.6 tries in 40 s on one core, and the forged EXIT(attacker) succeeds: "attacker gained 25 HYPE; vault left 0".
- Caveat: to keep the run short, the PoC picked a favourable honest randomizer (pair cost 2^25.2). The distribution above is what random pairs give.

**Fix.**
- **Contract:** let a verified signature burn its leaf even when the deadline has passed or the action fails. For example, add a `burnLeaf` that verifies and calls `consumeLeaf` without performing anything, or run `_perform` in a try/catch self-call and consume the leaf either way. Then any released signature can be retired on chain.
- **Signer:**
  - key the journal by (chainId, keccak(I, root)), never by vault address;
  - store the policy with the key and refuse a second policy on the same index;
  - never abandon an expired leaf without burning it, and refuse to sign when next > on-chain counter + 7;
  - add journal import;
  - require an on-chain read before a fresh journal's first signature;
  - update the journal inside one IndexedDB readwrite transaction under `navigator.locks`.

### 2. HIGH: anyone can push a thief's owner request out of the Atom feed; the feed also hides what was requested

**Where:**
- `scan/vaults.mjs:125`: `.slice(-100)` over all events, including Received.
- `scan/vaults.mjs:134`: entry id is `tx:name:block`.
- `scan/vaults.mjs:111`: only the kind name, no decoded action.
- `pq/contracts/LatchPQVault.sol:191-194`: `receive()` emits Received for 0 value from anyone.

**Scenario.**
1. A thief with the owner key calls `request(EXIT(thief))`.
2. In the same block (or before the next poll), anyone sends 100 zero-value transfers to the vault. One contract transaction making 100 calls also works.
3. The feed now holds only "Received" entries, and the request never appears. If the 100 come from one transaction, they all share one Atom id, so a reader shows a single "Received 0 HYPE".

Separately, paper §3.2.8 requires notices "with the decoded action". The entry says only "EXIT", so a thief's EXIT to their own address looks the same as the owner's own request. GUARDED safety rests entirely on this alert (Proposition 2, OFF-4).

**Reproduced:** `reviewB-scan.test.mjs` case 1. Output: "feed entries: 100 mentions the request: false pending on page: [ 'EXIT' ]". The page still lists the request; the feed does not.

**Fix:**
- always include every open pending request in the feed, regardless of the window;
- drop or aggregate zero-value Received entries;
- put the log index in the entry id;
- decode the payload (destination, amounts, token, lock ids) into the entry.

### 3. MEDIUM: the signer refuses EXIT and VETO below 9 leaves, and Restore trusts an RPC's counter without limit

**Where:** `pq/js/signer-core.mjs:121`, and `pq/signer/signer.js:102-104, 154-159`.

**Defect.** `canSign` refuses every kind once fewer than 9 leaves remain. That includes EXIT and VETO, which rule (e) reserves those leaves for.
- **Honest use:** at leaf 1016 the page can no longer build an EXIT, so a LOCKED vault's funds can't be moved without hand-editing the journal.
- **Malicious RPC:** an RPC returning nextLeaf = 1016 triggers "THE CHAIN IS AHEAD … run Restore". Restore takes the maximum of local and chain, so the journal goes to 1024 and stays there. That device can then never sign for the vault, and a GUARDED owner cannot veto.

**Reproduced:** `reviewB-signer.test.mjs` case 3.

**Fix:**
- let EXIT and VETO use the reserved leaves;
- sanity-bound the restore input (show it, compare two RPCs, cap the jump relative to the local journal);
- allow an explicit correction.

### 4. MEDIUM: the signer never checks its computed vault address against the factory, so a mistake loses funds or makes a veto do nothing

**Where:** `pq/signer/signer.js:15-17, 62-74, 86-107, 112`.

**Defect.** The paper (§3.2.7 step 3, OFF-5) requires `eth_call vaultAddress(P)`, a simulated `deploy(P)`, and refusal unless three code hashes match. The page instead:
- takes typed factory and implementation addresses;
- computes the address offline;
- makes the chain check optional;
- compares code hashes only if the user pastes them;
- never reads `factory.implementation()`, never calls `vaultAddress`, and never checks the canary.

**Scenarios:**
- **(a) Wrong implementation address** (for example the testnet one). The resulting address can never be deployed by the factory, so fees naming it as payee, or HYPE sent before deploy, are lost for good.
- **(b) Any policy mismatch.** Examples: the mode select left at its LOCKED default, a different delay or index, or the wrong chain. The page then produces `executePQ`/`vetoAll` calldata for an address with no code. Sending it succeeds as a no-op, so an emergency veto silently does nothing.
- **(c) Chain changed after building the key.** The chain id is read from the select at sign time, not from when the key was built. Switching it after "Build key" yields signatures that fail on chain but still use up a journal leaf, adding to finding 1's skipped leaves.

**Fix:**
- compute the implementation as the factory's CREATE at nonce 1, or read it from the factory;
- require `vaultAddress(P)` to equal the computed address before showing it;
- require code at the vault (or show a clear "NOT DEPLOYED") before producing execute or veto calldata;
- fix the chain id when the key is built;
- make the code-hash check mandatory, canary included.

### 5. LOW: a wrong "mined" value clears the in-flight leaf, so both signatures for a retried action can execute

**Where:** `pq/js/signer-core.mjs:116`; `pq/signer/signer.js:103, 114`.

**Scenario.** The "mined" field is auto-filled from the RPC, or typed by hand. If it says the counter passed q, the in-flight leaf is cleared. The user re-signs a stuck SEND_HYPE at q+1, both deadlines are still live, and a relayer can land both: a double payment.

**Reproduced:** `reviewB-signer.test.mjs` case 4.

**Fix:** do not clear before the deadline unless the vault's Executed or LeafUsed event for exactly that q is seen. With the fix in finding 1, burn the old leaf instead.

### 6. LOW: the page overstates leaves left

**Where:** `scan/vaults.mjs:94, 103`; `app/js/pages/scan.js:469`.

**Defect.** leavesLeft counts this vault's LeafUsed events rather than 1024 − nextLeaf(key). It ignores skipped leaves, restore jumps, and leaves used by another vault on the same key.

**Reproduced:** `reviewB-scan.test.mjs` case 2. The page shows 1023 while the chain has 983 left.

**Fix:** track max(q)+1 per key from LeafUsed events (they carry the key), or read `nextLeaf`.

### 7. LOW: the runner's vault check accepts any factory vault, not just Latch's

**Where:** `evm/scripts/runner.mjs:233-238`.

**Defect.** The comment says look-alike addresses are refused. But anyone can deploy a factory vault with a policy of their choosing. The free `freezeHead` field lets them grind an address matching the first and last 4 hex digits of Latch's vault for about 2^32 keccak. If such an address ever ends up in `LATCH_VAULT`, every daily forward goes to it.

Not reproduced; found by inspection.

**Fix:** pin the expected `keyOf(LATCH_VAULT)`, or the full policy, in config and compare against it.

### 8. Informational

- **INV-7 ("one EXIT moves everything") is false for some assets.** It does not hold for LatchLend shares: `sharesOf` is not transferable, LEND_WITHDRAW pays only the vault, and it reverts or must be split when cash is lent out. It also does not hold for NFTs other than Locks. The page cannot build LEND_WITHDRAW, SEND_NFT or LOCK_LIST, so in LOCKED mode those assets wait for a newer signer.
- **Freeze codes give more than one freeze.** Freeze code #n lets its holder freeze n times, because they can hash forward to codes #1 … #n−1. The page says "once" (`signer.js:144`). Freezes only cancel requests, so no value is at risk, but the text misleads delegation decisions.
- **LAUNCH_V4 selector is correct but not independently tested.** The vault test only asserts the constant against itself. I recomputed it from the V4 `Launch` struct (LatchPadV4.sol:28-31, the base structs, LatchTokenV4.Claims) and got 0x96401e4b, which matches.
- **Unused immutable.** The vault's `WHYPE` immutable is never used.
- **Canary target needs a deploy-time check.** The target is a constructor argument, and vault addresses commit to it through CANARY. Deployers must check it equals the output of `canary-target.mjs`; nothing in the signer checks the canary.

## Checked and found sound

- **LatchLMS verifier.** Matches RFC 8554:
  - exact length 2508, both typecodes at offsets 4 and 2184, and q < 1024 checked before hashing;
  - Q = H(I‖q‖8181‖C‖m);
  - digit extraction (high nibble first) and checksum (shift 4, three digits at shifts 12/8/4);
  - chain steps j = a..14 with H(I‖q‖u16 i‖u8 j‖tmp);
  - Kc with 8080, the leaf with 8282 at 1024+q, and ten levels of 8383 using parity order and node/2.
  The K, chain and node memory buffers do not overlap. Writes are ordered so `calldatacopy` lands after the zeroing `mstore`. A failed staticcall makes the result false.
- **Encodings match between signer and contracts:** message, actionHash, salt and clone address.
- **Leaf counter:** advances only after a valid signature, per key, and only forward. `consumeLeaf` is limited to factory vaults keyed by their own (I, root). A squatter with the same root cannot advance it.
- **Replay:** blocked across vaults, chains and kinds; VETO_KIND cannot pass as an action.
- **Failed actions:** a failed action reverts the whole transaction, so no leaf is consumed without effect, and no inner call swallows a failure.
- **Reentrancy:** one guard covers every state-changing function.
- **`execute`:** checks the action hash, epoch, readyAt, the 7-day window and mode, including a live canary read.
- **Freeze chain:** must be used in order; it only bumps the epoch.
- **Canary:** the digest binds chain, contract and caller, which blocks copied signatures and the free-hash existential forgery.
- **Implementation and rogue clones:** both are inert.
- **Inbound functions:** `pullFees`, `claimLock` (refuses listed locks), `pullCredit`, `receive` and `onERC721Received` only move value in, within the 50k stipend.
- **LOCK:** resets its approval afterwards.
- **LAUNCH_V4:** uses a fixed, correct selector.
- **Thief's immediate powers:** `unlist`, `cancel`, `seal` and `request` let a thief with the owner key take nothing without the delay.
- **Indexer pending state:** Requested, Cancelled, Frozen, Vetoed and non-PQ Executed are tracked correctly on the page.
- **Runner:** forwards only to an address the factory reports as a vault.

## Fixes (added after the review, by the code's author)

Findings 2, 3 (EXIT and veto part), 6 and 7 match review A's and were fixed there (`audits/15`). The rest:

| Finding | Fix | Test |
|---|---|---|
| 1, contract | `LatchPQVault.burnLeaf(kind, payloadHash, deadline, q, sig)`: verifies the LMS signature on its exact message, ignores the deadline, performs nothing, and moves the key's counter past q (`LeafBurned`). Anyone holding a released signature can retire its leaf. | `vault.test.mjs` "burnLeaf: …" (a reverted send and an expired veto are burned; a second signature on the burned leaf is refused with `LeafSpent`; a burn with the wrong kind or leaf is refused) |
| 1, signer | A released signature stays pending until the chain's counter passes it; a deadline passing no longer clears it. The page has a "Burn the pending signature" button that turns it into `burnLeaf` calldata. A device with no record of a key starts 8 leaves past the chain's counter on its first chain read, as a restore does. Signing runs under `navigator.locks` and re-reads the journal from storage first, so two tabs cannot sign from stale copies. The journal is per key (review A). | `signer.test.mjs` "an expired signature is never dropped…"; `signer-page.e2e.mjs` (first leaf is 8 on a fresh device) |
| 4 | The chain check reads `factory.implementation()` and `factory.vaultAddress(P)` and flags any difference from what the page computed. Once the check has found the vault undeployed, the page refuses to sign for it. The chain id is fixed when the key is built. Signing needs the key's counter, from the check or typed. | `signer-page.e2e.mjs` (refuses before deploy; signs after) |
| 5 | With the change above, a leaf clears only when the counter has passed it, and the page says to burn a stuck signature before signing a retry. | `signer.test.mjs` |
| 8 | Freeze text corrected. The other items are recorded in `WRITEUP.md` (EXIT does not move Lend shares or NFTs other than Locks; the page builds SEND_HYPE, SEND_ERC20, EXIT and veto only; the canary target is checked at deploy against `canary-target.mjs`; the unused `WHYPE` immutable is harmless and stays to keep the reviewed bytecode). | — |

**Open after the fixes, stated plainly:**
- **A wrong counter.** A typed or RPC-supplied counter that is too high can still clear a pending signature early (finding 5) or skip leaves (finding 3). Read the counter from two RPCs before restoring or before signing a retry. The last leaf is always kept, and EXIT and veto may use the last 8.
- **Two devices restored at once.** Two devices that are both restored and both hold a pending signature could reach the same leaf. Use one device at a time, and restore only a device that replaces a lost one.
- **The code-hash check** compares against the manifest's hashes, which exist only after the factory is deployed. Until then it shows the hashes for comparison and does not enforce them.
- **Contract change after the review.** `burnLeaf` is a new contract function added after both reviews. It reuses the reviewed verification and counter code; a short re-check of it is advisable before deploy.
