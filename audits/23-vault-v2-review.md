# Review 23: vault v2 and its signers (author's review)

Date: 2026-12-07 (UTC). Reviewer: the code's author (Claude), in the same session that wrote it. **This is not a separate review.** The reviewer knows what the code is meant to do and may share its blind spots. A separate review is still needed before a v2 vault holds anyone else's money (pq/VAULT-V2.md, section 9).

**Scope**
- `pq/contracts/v2/`: LatchPQVaultV2, LatchPQVaultFactoryV2, LatchHSS and LatchHSSVerifier, LatchPQVaultV2Types.
- `pq/js/signer-v2.mjs`, the signer core.
- `pq/signer/signer-v2.*` (the offline cold signer) and `pq/signer/hot.*` (the hot signer in the browser).
- `pq/scripts/build-signer-v2.mjs`.

**How it was checked**
- `pq/test/vault-v2.test.mjs`, 11 of 11 on a private chain with mocks of the pad, WHYPE and a Uniswap v3 pool.
- `pq/test/signer-v2.test.mjs`, 3 of 3: the signer core against the contracts.
- `pq/test/signer-v2-pages.e2e.mjs`, 4 of 4: the built pages in headless Chromium against the contracts.
- `pq/test/lms.test.mjs`, 3 of 3, against the RFC 8554 test vectors.
- A line-by-line read of every vault function, the factory's leaf counter and the signers' journal handling, against the invariants I1-I6 in VAULT-V2.md section 6.

**What holds**
- **Leaves:** a leaf is spent in the factory's counter before the action runs, per key and not per vault. Two vaults made from one key share one counter. An HSS top leaf can sign only one child (`ChildMismatch`).
- **Signatures:** each is bound to the chain, the vault, the action's hash and a deadline. A signature for one vault fails on another.
- **Hot key:** only BUY_CURVE, SELL_CURVE and SWAP_V3. Proceeds stay in the vault, and the daily HYPE limit and the per-token sell share are enforced by the vault. A v3 swap checks the pool's address against the factory's CREATE2 address before paying it in the callback.
- **Watchtowers:**
  - a freeze needs the preimage of a stored hash, and the hash binds the payee;
  - each secret works once;
  - a claim is paid once, on ACK or after 14 days without a dispute;
  - escrow and open claims are reserved, and no action can spend them (a check after every action).
- **Rotation:** waits max(delay, 7 days, 30 days if COMMITTED), and is undone by a freeze or a veto in between.
- **ECDSA owner:** cannot touch keys or watchtowers (kinds 22-29 are refused). It can cancel only its own requests. That restriction was found while building, before this review: cancel used to accept a cold-key request too.

## Findings

### M-1: under COMMITTED, a stolen cold-key leaf could take the bounty escrow at once (fixed)

- **What:** ADD_FREEZE, freeze and ACK_FREEZE ran at once in every vault. With one stolen leaf for each step, a thief could:
  - add a freeze hash of their own;
  - freeze the vault with its secret and themselves as payee;
  - acknowledge the claim.
  The escrow was paid out the same block, which COMMITTED promises cannot happen without 30 days' notice.
- **Fix:** under COMMITTED, ADD_FREEZE is no longer a safety kind. It waits 30 days like any other change, and the owner can veto it. Test 7 checks the queued add and that the thief's code is refused before it runs.
- **Left:** in a vault without COMMITTED, a stolen cold key can still take the escrow at once this way. In such a vault a stolen cold key can move everything at once anyway, so this adds nothing.

### M-2: under COMMITTED, the hot key could spend HYPE without notice (fixed)

- **What:** a COMMITTED vault let its hot key buy with HYPE up to the daily limit. A buy on a curve or pool the thief controls is a way to take HYPE out. So a stolen hot key could drain the daily limit every day, with no 30-day notice.
- **Fix:** a COMMITTED vault has no hot key. SET_HOT is refused under COMMITTED, and so is every hot trade if a hot key was set before COMMITTED was turned on. The cold page refuses to sign SET_HOT for a COMMITTED vault. Test 7 checks both.

### L-1: the cold page could not sign after a rotation (fixed)

- **What:** the page derived the vault's address and the signing key from one key number. After a rotation the vault expects the key for the new number, but the address comes from the first key. So the page either showed the wrong vault or signed with a key the vault no longer accepts. Every signature failed until the user found a workaround, and nothing warned them.
- **Fix:**
  - a "Signing key number" field, kept separate from the number that makes the address;
  - the journal, the counter read and restore use the signing key;
  - "Check" reads the factory's `keyOf(vault)` and warns "THE VAULT SIGNS WITH ANOTHER KEY";
  - a rotation to the current or the first key number is refused.
  The page test 4 rotates to number 5, runs the rotation after 7 days, rebuilds with signing key 5 and sends from the same vault.

### L-2: the hot page had no way to replace a key and did not check that the vault uses it (fixed)

- **What:** a browser kept one seed per vault forever. If the computer was compromised, the only way to get a new hot key was to clear the site's storage by hand. And "Read the chain" did not say when the vault's hot key was a different one, for example after the cold key set another browser's key. Trades then failed with no clear reason.
- **Fix:**
  - "Replace this key", behind a confirm box, makes a new seed;
  - "Read the chain" compares the vault's `hot()` root with this browser's and says when they differ.

## Notes

- **N-1: a payee that refuses HYPE.** A claim to a payee contract that refuses HYPE cannot be paid, and the claim and its reserve stay open. The owner can DISPUTE it to return the reserve to the escrow. Watchers should be plain addresses; the page accepts any address.
- **N-2: the hot key's sell share applies each day.** A 20% share sells at most 20% of a token's holding per day, but over several days the holding shrinks geometrically, and the proceeds stay in the vault. Owners who want less should set a lower share or clear the key.
- **N-3: a stolen cold key under COMMITTED.** The owner has 30 days to see the request and act: freeze, veto, or rotate (the rotation also waits 30 days). Value can't leave sooner, but it is a race with someone who holds the same key. The watchtowers and the canary are there for this case.
- **N-4: no v4 pool swaps.** The hot key cannot trade today's LATCH, whose pool is Uniswap v4 with Montra's hook. This is listed in VAULT-V2.md section 9.
- **N-5: the page clock.** The pages sign deadlines by the computer's clock. If it is far off, signatures arrive already expired (`BadDeadline`), and the journal moves on, so the leaf has to be burned. An offline machine should have its clock set before signing.
