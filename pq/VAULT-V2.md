# Vault v2: the spec

Status, 2026-12-07:
- **Built:** `contracts/v2/` (LatchPQVaultV2 24,030 bytes, LatchPQVaultFactoryV2, LatchHSS with LatchHSSVerifier). It follows PLAN-V5-V6.md 3.1 and council-2 (paper 2, section 3; paper 3, sections 3.2 and 5).
- **Tested:** `test/vault-v2.test.mjs` passes 11 of 11 on a private chain with mocks, with the review fixes (audits/23).
- **Gas:** factory deploy 241k; LMS send 295k; HSS send 557k; hot-key buy 383k; v3 swap 366k.
- **Signers:** `js/signer-v2.mjs`, with two pages built by `scripts/build-signer-v2.mjs`:
  - `signer/signer-v2.*`, the offline cold signer: HSS keys from the 24 words, child trees derived per top leaf;
  - `signer/hot.*`, the hot signer: a random seed kept in that browser only, trades only.
  - The core test passes 3 of 3 against the contracts. The headless page test passes 4 of 4, including signing with the new key after a rotation. The v1 signer is unchanged (sha256 eb02f8a6…).
- **Reviewed:** by the author only (audits/23): 2 medium, 2 low, all fixed with tests. A separate review is still required.
- **Separate review:** done (audits/24, 24a, 24b), every finding fixed.
- **Symbolic proofs of I1 to I6:** done 2026-12-24, on the bytecode live on Elysium. No bug found. What they cover, what they assume and what they leave out is in `proofs/README.md`.

Decisions taken with the recommended defaults:
- F-1: build now.
- F-4: ship the hot signer with limits.
- E-3: watchtower bounties, paid by the owner, with a 14-day acknowledgement window.

Vault v1 is unchanged. A v1 owner moves to v2 with one `EXIT` to the new vault's address.

## 1. What a v2 vault is

A v2 vault is an EIP-1167 clone made by `LatchPQVaultFactoryV2`, with its whole policy in the CREATE2 salt. There is no owner change, no upgrade, no DELEGATECALL and no SELFDESTRUCT.

**Policy (fixed at birth):**
- `alg`, `lmsI`, `lmsRoot`: the cold key. `alg` names the hash-based scheme:
  - 1 = LMS SHA-256 M32 H10 with LM-OTS W4: 1,024 signatures, the same as v1;
  - 2 = HSS (RFC 8554) with two levels of that same tree: about a million signatures.
- `owner`, `delay`: the ECDSA path, as in v1 (GUARDED, 48 hours to 30 days). Zero owner means LOCKED from birth.
- `startLocked`, `lockOnCanary`: as in v1.
- `committed`: a 30-day notice on every value-moving action, whatever signs it.
- `bounty`: HYPE paid to a watchtower per confirmed freeze.
- `freezeHashes`: up to 64 watchtower hashes, each `keccak256(abi.encode(secret, payee))` and each usable once.

**State that can change, and only through signed actions:**
- the cold key (ROTATE);
- the hot key and its limits;
- the live freeze hashes;
- the frozen flag;
- the bounty escrow and the open bounty claims.

## 2. Who can do what

| Signer | Can do | When |
|---|---|---|
| Cold key (LMS or HSS) | every action | at once, except: under COMMITTED every value-moving action waits 30 days; ROTATE always waits max(delay, 7 days, 30 days if COMMITTED) |
| Cold key | safety actions: CLEAR_HOT, ADD_FREEZE, UNFREEZE, ACK_FREEZE, DISPUTE_FREEZE | at once, except ADD_FREEZE waits 30 days under COMMITTED (audits/23 M-1) |
| Hot key (LMS or HSS) | BUY_CURVE, SELL_CURVE, SWAP_V3 only, within the daily limits; proceeds always stay in the vault | at once, unless the vault is frozen. A COMMITTED vault has no hot key: SET_HOT and every hot trade are refused (audits/23 M-2). |
| ECDSA owner (GUARDED) | value actions (the v1 set, trades, launches, BOUNTY_WITHDRAW) | after `delay`, or max(delay, 30 days) under COMMITTED. Not while frozen, LOCKED, or after the canary fires. Never key or watchtower changes. |
| ECDSA owner (GUARDED) | cancel (its own requests only), seal, unlist, clearHot, ackFreeze | at once |
| Anyone | freeze (with a live secret), fundBounty, releaseBounty after 14 days, pulls into the vault, executing a cold-key action once its wait is over | as stated |

## 3. Actions

- **Kinds 0-18 are v1's**, with the same payloads, except kind 11: LAUNCH_V4 becomes LAUNCH (version 4, 5 or 6, value, args). The vault calls the pad of that version with that version's fixed selector.
  - The pads and selectors are immutables of the implementation.
  - **v6 constraint:** the v6 pad must keep v5's `buy` and `sell` signatures, so the trade actions work on it unchanged. Its address is precomputed by the deploy script.
- **New kinds:**
  - 19 BUY_CURVE (ver, token, quote, tokensOut, maxIn, deadline);
  - 20 SELL_CURVE (ver, token, tokensIn, minOut, deadline);
  - 21 SWAP_V3 (tokenIn, tokenOut, fee, amountIn, minOut, deadline). HYPE is address 0. The vault swaps against the pool that the Uniswap v3 factory deploys for that pair, and checks the callback comes from that pool.
  - 22 ROTATE (alg, I, root);
  - 23 SET_HOT (alg, I, root, dailyHype, sellBps);
  - 24 CLEAR_HOT;
  - 25 ADD_FREEZE (hashes);
  - 26 REMOVE_FREEZE (hashes);
  - 27 UNFREEZE;
  - 28 ACK_FREEZE (claim);
  - 29 DISPUTE_FREEZE (claim);
  - 30 BOUNTY_WITHDRAW (to, amount);
  - 31 HUB_REDEEM (token, amount, minOut): approves Hub v2 for exactly `amount`, redeems the coins at the Rising Floor, and resets the approval to zero. The floor's HYPE comes back to the vault. Added with Hub v2 (evm/contracts/LatchHubV2.sol), because a vault has no generic call and a vaults-only coin can only be redeemed from a vault.
- **Hub v2:** the implementation's HUB, LOCKS and ALLIANCES immutables are Hub v2, Locks v2 and Alliances v2, deployed first by deploy-v6.mjs. The lock kinds (4 LOCK_WITHDRAW, 5 LOCK, 6 LOCK_BORROW, 7 LOCK_LIST, and the lock ids in 3 EXIT), the Hub and alliance kinds (12 to 18) and 31 HUB_REDEEM act on those. Locks v2 has no lender loans, so LOCK_BORROW's `fromLenders` must be zero, and it refuses to list a lock of a vaults-only coin. Kinds 8 and 9 (LEND_DEPOSIT, LEND_WITHDRAW) keep the first Hub's lender pool (LatchLendV2), whose new lending the site keeps closed.
- **What "value-moving" covers:** every kind except the safety kinds. Under COMMITTED a BUY waits too, because a buy on a pool someone has moved can be a way to take HYPE out, and ADD_FREEZE waits too, because a stolen leaf could add its own hash and collect the bounty escrow at once.

**Hot key limits:**
- `dailyHype`: HYPE plus WHYPE spent per UTC day, across all hot trades.
- `sellBps`: for any other token spent, at most this share of the vault's balance of that token at its first hot trade of the day.
- Proceeds go to the vault. A stolen hot key can lose at most a day's limit to bad prices before the owner clears it, and then the owner clears it.

## 4. Watchtowers

- **Freeze:** `freeze(secret, payee)` needs a live hash. It marks the hash spent, cancels every queued request (cold and ECDSA), sets `frozen`, and opens a bounty claim for `payee` of `min(bounty, escrow)`.
  - The payee is bound into the hash, so copying the secret from the mempool pays the same payee.
- **While frozen:** no ECDSA request or execute, and no hot trade. Cold-key actions still work. UNFREEZE is a cold-key action.
- **Paying the claim:**
  - ACK_FREEZE (cold key or ECDSA owner) pays it at once.
  - DISPUTE_FREEZE (cold key only) within 14 days returns it to the escrow.
  - After 14 days with no dispute, anyone can call `releaseBounty`.
- **A payee that can't take HYPE:** its claim can't be paid. The cold key can dispute it within 14 days. After that, the amount stays reserved in the vault.
- **Escrow:** HYPE added by `fundBounty`. It leaves only by a bounty payment or BOUNTY_WITHDRAW, which is a value-moving action. EXIT and SEND_HYPE never touch the escrow or open claims.

## 5. Keys and leaves

- **Leaf counters:** the factory keeps one counter per key id, `keccak256(alg, I, root)`. For HSS the index is q0 × 1024 + q1, and it only moves forward. For each top-level leaf q0, the factory records the first child key used under it, and refuses any other child under that leaf.
- **ROTATE:** when it executes, it changes the cold key, tells the factory (so `keyOf` follows) and cancels every queued request. A rotation itself is queued and cancellable by freeze, as the council asked (I6).
- **The hot key** must differ from the cold key.
- **Messages:** `sha256(abi.encode("LATCH-PQVAULT-v2", chainid, vault, index, deadline, kind, keccak256(action)))`. The deadline is at most 30 days ahead, as in v1. `burnLeaf` works as in v1 for the cold key and the hot key.

## 6. Invariants (council I1-I6), as built

- **I1:** under COMMITTED, no value leaves, and no ECDSA or cold-key trade happens, before the request's time plus 30 days. There is no exception: a COMMITTED vault has no hot key.
- **I2:** under LOCKED, nothing moves without a valid cold-key or hot-key signature on a fresh leaf. The hot key can only trade, and its proceeds stay in the vault.
- **I3:** `freeze` with a live secret succeeds in any state, and spends that secret.
- **I4:** a bounty is paid at most once per freeze, to the payee bound in the hash, and only on ACK or after 14 days without a dispute.
- **I5:** the escrow and open claims leave only through bounty payments or BOUNTY_WITHDRAW.
- **I6:** a rotation takes effect only after its wait, and only if no freeze or veto happened in between.

## 7. Views for v6

- `exitDelay()`: 30 days if COMMITTED, else 0.
- `exitPending()`: true while a value-moving request is queued in the current epoch. v6's committed weighting gives no boost while it is true.

## 8. The signers

- **Cold (offline):** the top tree comes from the 24 words, the chain and the vault number. Each child tree, and the top tree's randomizer for its signature over that child, is derived from the top leaf's number. So a top leaf signs one child with the same bytes on every device, and nothing but the counter needs storing. The journal rules are the same as v1:
  - it is written before a signature is shown;
  - one signature is in flight at a time;
  - restore jumps 8 past the chain's counter;
  - an expired signature is burned before the next one.
- **Rotation:** the new key is the same phrase's key for another vault number.
- **Freeze codes:** code n is derived from the phrase, and its hash binds the watcher named for it when the vault is made.
- **Hot (in the browser):** a random seed made and kept in that browser's storage, with no export and no sync.
  - It signs only BUY_CURVE, SELL_CURVE and SWAP_V3, with deadlines of at most an hour.
  - It keeps its own tally of the day's HYPE. The vault enforces the real limit.
  - Its public key is pasted into the cold signer's "Set the hot key".
  - "Read the chain" checks the vault's hot key is this browser's, and "Replace this key" makes a new seed when the old one may be stolen (audits/23 L-2).
- **After a rotation:** the cold page's "Signing key number" field builds the vault's current key while the vault address stays the one made with the first key, and "Check" warns when the vault signs with another key (audits/23 L-1).

## 9. Not in this version

- Swaps on Uniswap v4 pools (today's LATCH pool is v4 with Montra's hook). The new LATCH's pool type is decided with the v6 pad.
- A stateless emergency key for rotation (council A3, research).
- Done since: the symbolic proofs of I1-I6 (`proofs/README.md`) and a separate internal review (audits/24). Both were required before a v2 vault holds anyone else's money.
