Review C: re-check of burnLeaf and the signer changes made after reviews A and B

Date: 2026-12-04 (UTC). Reviewer: an AI agent (Claude), separate from the code's author, told to break `LatchPQVault.burnLeaf`, the factory's leaf counter and the signer's journal handling, and to edit nothing. Scope: `pq/contracts/LatchPQVault.sol` (burnLeaf, `_checkPQ`, `_verifyPQ`), `LatchPQVaultFactory` (`consumeLeaf`, `nextLeaf`), `pq/js/signer-core.mjs` (`canSign`, `burnArgs`, `restore`) and `pq/signer/signer.js`, at commit b5124b7. PoCs: `audits/poc/17-rvC-chain.test.mjs` and `audits/poc/17-rvC-page.e2e.mjs`, run on a private copy against local Hardhat. Nothing was sent to any public chain. Fixes follow the findings.

## Findings

### 1. HIGH: anyone who saw a signature before it was mined could burn it first, cancelling it
- **Where:** `burnLeaf` had no deadline check, so it accepted signatures that could still run.
- **Effect:** a signature for `executePQ` or `vetoAll` is public in the mempool. Copying it used to be harmless (it could only run the same action). With burnLeaf, a copier sends burnLeaf with the same values ahead of it; the leaf is used and the real call reverts `LeafSpent`.
  - GUARDED: a thief holding the owner key requests a drain, then burns every veto as it appears. After the delay the thief executes. PoC RVC-1 did this five times in a row and drained the vault.
  - LOCKED: a griefer burns every `executePQ`; after about 1,000 tries the key is used up and the funds stay in the vault. PoC RVC-2.
- **Fix:** burnLeaf now requires `deadline < block.timestamp`. `executePQ` and `vetoAll` require `deadline >= block.timestamp`, so in any block a signature can run or be burned, never both. A reverted or withheld signature is burned after its own deadline (at most 24 hours from the signer).
- **Tests:** `vault.test.mjs` "burnLeaf cannot front-run a live veto" (the burn reverts `BadDeadline`, the veto locks the vault) and the burnLeaf test now checks the refusal before the deadline. Re-running the reviewer's RVC-1 and RVC-2 against the fixed contract: both attacks fail (the burn reverts).

### 2. HIGH: two tabs in one browser profile could sign the same leaf twice
- **Where:** only Sign took the per-key lock and re-read storage. The first chain read on a new device and Restore wrote the journal from the tab's own memory.
- **Effect:** two tabs that built the key before reading the chain both started at leaf 8 (RVC-4); two tabs restoring from a stale journal both reached leaf 17 (RVC-5). Both pairs verified on chain. Two W4 signatures on one leaf allow a forgery (review B).
- **Fix:** every read-modify-write of a key's journal (key build, first chain read, Restore, Burn, Sign) runs under one lock per key and starts from storage (`withJournal` in `signer.js`). A tab that finds the key already set up by another tab takes the stored journal.
- **Tests:** `pq/test/signer-tabs.e2e.mjs`, adapted from the PoC with the assertions reversed: the second tab refuses with "Leaf 8 is still in flight", and a stale tab's Restore lands on leaf 26 and refuses while leaf 17 is pending. Note: the original RVC-5 reported "ok" against the fixed page only because its regex matched "Leaf 8" inside the refusal text; both tabs refused.

### 3. LOW: Restore dropped a pending signature without burning it
- **Fix:** `restore(vault, onchain, local, key, inflight)` keeps the pending signature while the chain has not passed its leaf, so it still runs or is burned before the next signature. Tested in `signer.test.mjs`.

### 4. LOW: the chain read trusted whatever chain the RPC served
- **Fix:** the page compares `eth_chainId` with the key's chain and reads nothing on a mismatch; it reads the deployment for the key's chain; and it takes no leaf counter from a read that found a code, implementation, address or policy mismatch. Tested in `signer-tabs.e2e.mjs` by answering `eth_chainId` with 99901.

### 5. LOW: the leaf counter field carried over between keys
- **Fix:** building a key clears the read counter and the restore field. Checked by reading; the Sign gate then requires a fresh chain read.

### 6. INFO: Burn used the tab's in-memory journal
- **Fix:** Burn re-reads storage under the lock, and gives burn data only after the deadline (`burnArgs(j, nowSec)` throws before it).

## Checked and sound (reviewer)
- burnLeaf hashes exactly the message `executePQ` and `vetoAll` verify; a burn needs a real released signature on that tuple.
- A signature for vault A cannot be burned at vault B on the same key (the vault address and chain id are in the message). RVC-3 showed this; against the fixed contract its unexpired signatures stop at `BadDeadline` first, and `vault.test.mjs` covers the wrong-kind and wrong-leaf cases after the deadline.
- The `live` guard covers burnLeaf; implementations and uninitialised clones revert `NotLive`.
- `consumeLeaf` is callable only by factory vaults and only moves forward.

## Results after the fixes
- pq unit: 26 of 26. Page e2e: 9 of 9 (signer 3, two tabs 3, scan 3).
- Signer rebuilt: sha256 `40482fe4b176a9674d43ef1eefe809787e6367f633d9abd6d1e87b8abe778d8b`, 86,714 bytes, set in `pq/dist/manifest.json` and `app/js/config.js`.

## Still open
- A signature whose action reverts now waits for its deadline before its leaf can be burned; the signer stays blocked on that key until then. Short deadlines (the page allows 0.1 to 24 hours) keep the wait short.
- Two devices restoring at once (not two tabs) remain the user's responsibility, as stated in review B.
