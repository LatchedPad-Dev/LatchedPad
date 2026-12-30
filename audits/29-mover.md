# Review 29: wallet phase 4, the move-in (LatchVaultMover)

Date: 2026-12-20 (UTC). Reviewer: a Claude session started by the session that built phase 4. It did not write this code, and it fixed nothing: the author fixes the findings. This is an internal review, not an outside audit.

**Scope** (commit 20355a0)
- `pq/contracts/v2/LatchVaultMover.sol` (67 lines): `moveIn(PolicyV2, tokens, amounts)`, payable, and a `receive` that reverts.
- Read for context: `LatchPQVaultFactoryV2.sol`, `LatchPQVaultV2.sol` (state, `init`, `receive`, `_addFreeze`) and `LatchPQVaultV2Types.sol`.
- The signer's new `pol` code: `pq/signer/signer-v2.js` (the end of the file, `#polshow`), `pq/signer/signer-v2.html`, and `pq/js/qrlink.mjs` (`unpack`).
- The wallet's Move in: `app/wallet.html` section `#wm`, `app/js/pages/wallet.js` lines 507-635, and what they call in `app/js/chain.js` (`send`, `ensureChain`, `policyV2`, `policyWords`) and `app/js/config.js` (`MOVER`).
- The deploy pieces: `evm/scripts/deploy-mover.mjs` and `ops/golive/m1-mover.sh`, read against `evm/scripts/deploy-raise.mjs` and `ops/golive/r1-raise.sh`.
- The tests: `pq/test/mover.fork.mjs` and `pq/contracts/test/MockMover.sol`.
- The plan: `PLAN-WALLET.md`, "Phase 4 design" (M-1 to M-6), and W-5/W-6.

**How it was checked**
- A line-by-line read of every path that moves HYPE or a token, with these questions:
  - Can anyone spend another wallet's approval to the mover?
  - Can a token callback or a reentry redirect funds, or take the HYPE of the call in progress?
  - Can a front-run or griefing deploy of the vault break the move or send funds elsewhere?
  - What do fee-on-transfer coins, coins with no return value and addresses with no code do?
  - Can HYPE be left in the mover?
  - Does the mover's vault address always equal `factory.vaultAddress(P)`, and does the vault's `receive` revert unless the vault is live?
  - On the page: is the address checked against the factory, the chain and the factory in the code, the approval amounts and the gas reserve? What can a malicious code or paste make the page do?
  - Can the deploy put the wrong thing on mainnet, or change anything else on the box?
- `sha256sum` of the two staged source files in this checkout matches the list in `m1-mover.sh`: `LatchVaultMover.sol` `4c3fc116…`, `deploy-mover.mjs` `a9aada0b…`.
- **Not done here:** this checkout has no `pq/build` and no `node_modules`, so I did not compile the mover, check `MOVER_SHA` (`bad7d131…`) or the build file's sum (`4d8550ef…`), or run any test. The 7/7 for `mover.fork.mjs` is the author's result. No chain was called, no key file was read, and nothing was sent.

## Summary

| ID | Severity | Where | Finding |
|---|---|---|---|
| M-1 | medium | `wallet.js:532-534` | Pasting the signer's Policy box skips the chain check that the `pol` code has. A policy built in the signer for the testnet or the local chain makes a mainnet vault whose cold key was made for another chain. If that vault is LOCKED, the released signer can't sign for it, so what was moved in can't be moved out with the released tools. |
| L-1 | low | `wallet.js:522-530`, `538-543` | A code or Policy box from someone else is taken as "your vault". The `vault` in a `pol` code only proves the code agrees with itself. The only guard is the user comparing 42 characters with the signer's screen. Moving into a vault that already exists, the usual shape of this trick, gets no extra warning. |
| L-2 | low | `wallet.js:592-635` | The move reads `M.P` and `M.vault` live, across several awaited wallet prompts, while Read and Scan stay enabled. A code read during the approvals changes the vault the move goes to, after the coins were checked against the old one. |
| L-3 | low | `m1-mover.sh:34-35` | `--send` copies `LatchVaultMover.sol` into `/srv/latch/contracts/v2/`. That folder is compiled as a whole by `evm/scripts/compile.mjs`, and the mover's import `./LatchPQVaultV2Types.sol` doesn't exist there. As far as the repo shows, the next compile in `/srv/latch` then fails. |
| L-4 | low | `config.js:117-119`, `wallet.js:520` | The page shows Move in and has users approve `MOVER` without checking the code at that address. The vault v2 factory and implementation have pinned code hashes; the mover has none. A wrong address typed into `MOVER_LIVE` would get every user's approvals. |
| G-1 | The operator's decision | `wallet.js:520`, PLAN-WALLET M-6, W-6 | Once `MOVER_LIVE` is set, Move in shows to everyone who opens `/wallet.html`. M-6 and W-6 say the wallet stays for the operator's own vault until the phase 0 proofs are written. "Not promoted" is not the same as "not available". |

The notes (N-1 to N-9) and the test gaps follow the findings.

**What holds.** I found no way, in the contract, to take anyone's funds, to use someone else's approval, or to send the funds anywhere but the vault of the policy the caller passed. In detail:
- **Approvals:** `safeTransferFrom(msg.sender, vault, amounts[i])` (line 54) is the only token call, and `from` is always `msg.sender`. An approval to the mover can be spent only in a call its giver sends, and only into a vault the giver names. The mover holds no allowance, role or balance anywhere, so calling an arbitrary `tokens[i]` with the mover as `msg.sender` gives that address nothing.
- **Destination:** `vault = factory.vaultAddress(P)` (line 45). The factory computes that address from the same `salt(P)` (`keccak256("LATCH-PQVAULT-v2", block.chainid, P)`) and the same implementation that `deploy` uses in `cloneDeterministic`. So the address always equals what `deploy(P)` makes. ABI decoding of calldata rejects dirty bits, and `abi.encode` re-encodes canonically, so two encodings of one policy can't give two addresses. `deploy`'s return value is ignored, but `isVault(vault)` (line 52) would catch any difference.
- **Front-run and griefing deploys:** anyone may call `factory.deploy(P)` first. The vault they make is the same vault, initialized with the same `P` in the same transaction (`deploy` sets `isVault` and calls `init`). The mover then sees code and skips the deploy (`made = false`). Nobody can put other code at that address, or deploy a vault there with a different policy. HYPE sent to the address before the vault exists stays with the vault.
- **Reentry and callbacks:** the mover has no state. A token that calls back into `moveIn` during `transferFrom` moves only its own tokens and its own `msg.value`. Nothing reads `address(this).balance`, so it can't reach the outer call's HYPE (the author's test "a coin that calls back in" shows this). The vault registers no ERC-777 hook, so `tokensReceived` isn't called. The vault's `receive` only emits an event.
- **Odd ERC20s:** OpenZeppelin 5.1.0 `SafeERC20` accepts tokens that return nothing, refuses a `false`, and refuses an address with no code when the call returns no data. A coin that refuses the transfer reverts the whole call, HYPE included. A fee-on-transfer coin delivers less than `amounts[i]` (N-2).
- **HYPE:** `msg.value` is sent to the vault in the same call (line 57), or the whole call reverts (`HypeRefused`). `receive` reverts (line 64), and there is no `fallback`, so a plain HYPE send to the mover fails. Only HYPE forced in without a call can stay (N-1).
- **The vault's `receive`:** it reverts unless `_state == 1` (LatchPQVaultV2.sol:282-285). The implementation has `_state = 2`. A clone is 0 until `init`, which only the factory can call, once, in the same transaction as the clone. So any vault that passes `isVault` is live, and `HypeRefused` can't happen for a vault the factory made.
- **Invalid policies:** `deploy` reverts with `BadPolicy` before anything moves. A policy whose freeze hashes repeat is valid and is counted once by `_addFreeze`, so it doesn't revert.
- **The `pol` code:** it carries public data only: the chain, the vault, the factory and the policy. `unpack` accepts the new type and nothing else changed in it. The signer clears the shown code whenever the key is rebuilt (`hidePol` in `keygen`).
- **The page's outputs:** everything it puts in `innerHTML` goes through `esc`. Error text goes into `textContent`. Shape checks reject a bad policy before any call: `policyV2`'s checks, `getAddress`, and `BigInt` on `bounty`. A huge `freezeHashes` list fails `valid` (more than 64).
- **The page's chain and sends:** `send` switches the wallet to Elysium (`ensureChain`), simulates first, then waits for the receipt. Each approval is mined before the next step. The move itself is simulated before it is signed, so a coin that would refuse it stops the move before the signature. Approvals are for the exact amount, given only when the allowance is short.
- **Deploy script:** it checks the build's bytecode sha256 and the chain id (99901, or 31337 for a fork). It checks that the factory has code and that its `implementation()` is the live one. It refuses `KEY_FILE` off a fork and refuses a second deploy unless `--again` is given. It checks the landed address against the nonce prediction and reads `factory()` back. `m1-mover.sh` follows `r1-raise.sh` step for step: it checks the sums, runs the dry run on a temporary copy, refuses if the record exists, and pauses the runner while the deploy key sends.

## Findings

### M-1 (medium): a pasted Policy box skips the chain check, and a wrong-chain key can lock what is moved in

- **Where:** `readVaultCode`, `wallet.js:532-534`: `if (t.startsWith("{")) return tookVault(policyV2(t), null);`. The paste box invites this (`wallet.html:45`, placeholder "or the signer's Policy box").
- **What:**
  - The signer builds the cold key from the phrase, the chosen chain and the index (`S.coldKey(master, chainId, j)`, `signer-v2.js:65`). It offers Elysium mainnet, the testnet and the local chain (`signer-v2.html:58`).
  - The Policy box (`json(Pol)`) doesn't say which chain the key was built for.
  - A `pol` code carries the chain, and `tookPolMsg` refuses another chain (line 540). The raw paste path doesn't: it computes the mainnet address for whatever policy it is given, with `shown = null`, so there is no automatic address comparison either.
  - The signer signs with the chain the key was built for (`S.sign(…, { chainId: keyChain, … })`, line 220). It refuses to sign if the selected chain changed after the key was built (lines 108 and 207). The vault checks signatures against `block.chainid` (`messageFor`, LatchPQVaultV2.sol:253-255).
- **Failure scenario:**
  1. Someone tries the signer on the testnet first (99801, index 0) and copies the Policy box. LOCKED is the default under W-5.
  2. Later, on the mainnet wallet, they paste that box into Move in. The page shows a mainnet address. It differs from the testnet address on the signer, but nothing on the page says so.
  3. They move in HYPE and coins. The factory makes the vault on mainnet with that policy.
  4. To move anything out, they need a cold-key signature over chain 99901 with the key built for 99801. The released signer can't make one: building the key for 99901 gives a different key. A LOCKED vault has no other path. The funds are stuck until someone writes a special signer build. A GUARDED vault can still be emptied through its owner wallet after the delay.
- **Suggested fix** (any one closes it):
  - Drop the raw Policy paste from Move in, and accept only `pol` codes, which carry the chain.
  - Or have the signer's Policy box include the chain and the vault address, and have `readVaultCode` compare both the way `tookPolMsg` does.
  - Or, on the raw path, ask for the vault address the signer shows, and refuse if it differs from the factory's.
  - Add a test that pastes a testnet Policy box into the mainnet page and expects a refusal.

### L-1 (low): a code from someone else is taken as your vault; a top-up of an existing vault gets no warning

- **Where:** `tookVault`, `wallet.js:522-530`; `tookPolMsg`, lines 538-543.
- **What:**
  - The page learns the destination only from the code or paste it is given.
  - The `vault` in a `pol` code is checked against the factory's address for the policy (line 525). A code someone else made has a matching `vault` too, so this check catches only a disagreement between the signer and the factory, never a substituted vault.
  - The page then says "Check that the signer shows the same address". That is the only guard.
  - M-2 allows topping up an existing vault. The page says so in one neutral line ("This vault exists already: the move adds to it.").
- **Failure scenario:** a scammer posing as support sends a new user "your vault code, paste it in Move in" (the text form starts `LQ1:`). It holds the scammer's existing LOCKED vault. The page shows "LOCKED: only the vault's 24 words can move funds", which reads as the user's own words. The user moves in everything. The pre-filled defaults are every coin at full balance and all HYPE but 0.02. The scammer's words can move it all out. Nothing on-chain can tell these funds were meant for someone else.
- **Suggested fix:** the page can't know whose key it is, but it can make the usual tricks stand out before anything is signed:
  - If the vault already exists and isn't in this browser's saved vaults, say so plainly: "This vault was made before and isn't one of your saved vaults. Only continue if you made it." Ask for an extra tick.
  - For GUARDED policies, if `P.owner` isn't the connected wallet, say which wallet can move the funds.
  - Show the key id as the first thing to compare (the signer prints it in the same `0x12345678…abcdef12` form), and ask the user to type its last four characters before Move in is enabled.
  - Accept only codes that start with `LQ1:` (see M-1), so a pasted JSON block can't carry a vault.

### L-2 (low): the vault and policy are read live during a multi-step move

- **Where:** `wm-go` click handler, `wallet.js:592-635`. It reads `M.vault` for the coin checks (line 618), then `M.P` for the move (line 626). In between are the approval prompts, each awaited. `#wm-read` and `#wm-scan` (lines 545, 548) are not disabled while `M.busy`.
- **Failure scenario:** a user presses Move in, and while the wallet is asking for the second approval they read another code (a second vault, or a wrong one) into the same page. `tookVault` replaces `M.P` and `M.vault`. The move then goes to the new vault. Its coins were checked against the old one, and the success message names the new one. The move only reaches a vault whose code the user read, so nothing goes to a third party. But it may not be the vault they checked before pressing Move in.
- **Suggested fix:** copy `M.P`, `M.vault` and `wallet.account` into locals at the top of the handler and use only those. Disable Read, Scan and Connect while `M.busy`. Recheck before the final `send` that `wallet.account` is still `me`.

### L-3 (low): `m1-mover.sh --send` puts a source into the deploy folder that its compile can't build

- **Where:** `ops/golive/m1-mover.sh:34-35`:
  ```
  mkdir -p $E/contracts/v2
  install -m 644 contracts/LatchVaultMover.sol $E/contracts/v2/
  ```
- **What:**
  - `evm/scripts/compile.mjs` compiles every `.sol` under `contracts/` in one solc run, and stops on any error.
  - `LatchVaultMover.sol` imports `./LatchPQVaultV2Types.sol`. That resolves to `contracts/v2/LatchPQVaultV2Types.sol`, which isn't in `evm/contracts`: there is no `evm/contracts/v2` in the repo. The vault v2 sources live in `/srv/latch-v6/pq` (g9-vault-v2.sh). `findImports` returns "not found".
- **Failure scenario:** after the mover is deployed, the next `node scripts/compile.mjs` in `/srv/latch` fails. That compile could be for a hotfix, a deploy whose script checks the build against the sources, or a rehearsal. Nothing on-chain is harmed, but a go-live step can stop at a bad moment. Raise had the milder version of this (review 28b R-7). Its sources at least compiled.
- **Suggested fix:** keep the mover's source as a record outside `contracts/` (for example `$E/sources/mover/LatchVaultMover.sol`), or don't copy it (the deploy needs only the build file). Update the sums if the script changes. Before staging, check on ops-host whether `/srv/latch/contracts/v2` already exists.

### L-4 (low): the page doesn't check the mover's code before users approve it

- **Where:** `config.js:117-119` (`MOVER_LIVE = null`, to be set by hand from `deployments/99901-mover.json`); `wallet.js:520` (`if (MOVER && PQVAULT2) $("wm").hidden = false;`); approvals at line 624.
- **What:** `PQVAULT2_LIVE` pins `factoryHash` and `implHash`, and `pqvault.js` compares them with the chain. The mover gets a bare address. `deploy-mover.mjs` already records the `codehash`.
- **Failure scenario:** a wrong address goes into `MOVER_LIVE`: a typo, a pasted address of something else, or a later edit of `config.js` that slips through. Every user's approvals then go to that address, and `send` only simulates `moveIn` against it. If the address holds a contract with a payable `moveIn(…)` that pulls approved tokens, that is a drain. If it holds nothing, the simulation fails after the approvals.
- **Suggested fix:** set `MOVER_LIVE = { address, codehash }` from the record. Before unhiding `#wm`, check that `keccak256(getCode(address)) === codehash` and that `factory()` equals `PQVAULT2.factory`. Hide the panel and say why if either fails.

### G-1 (The operator's decision): who can use Move in once it is live

- **Where:** `wallet.js:520`; PLAN-WALLET M-6 ("the move-in isn't promoted publicly before then") and W-6 ("open to others only after [the proofs]"); VAULT-V2.md's phase 0 gate, the symbolic proofs I1-I6, required "before a v2 vault holds anyone else's money".
- **What:** setting `MOVER_LIVE` shows the panel to every visitor of `/wallet.html`, a public page. Move in is the first page flow whose purpose is to put an ordinary user's HYPE and coins into a new v2 vault. Vault v2 already takes other people's coins through v6 (vaults-only coins, `migrateIntoNewVault`), so this may count as decided already. If so, PLAN-WALLET should say it.
- **Options:**
  - Keep the panel behind an explicit switch (for example `?movein=1`, or an allowlist of the operator's wallet) until phase 0 is done.
  - Or record that W-6 is lifted for Move in, and why.

## Notes

- **N-1 (forced HYPE):** HYPE can reach the mover without a call: `SELFDESTRUCT` from another contract, or an Arbitrum Orbit deposit or retryable credited to its address. It stays there for good, because nothing sends it out. It harms only whoever sent it. Not worth a sweep function, which would add an owner or a rule.
- **N-2 (fee coins and the event):** `MovedIn` logs the requested `amounts`, not what arrived (100 vs 99 in the author's fee-coin test). LatchScan and the success message should count the vault's `Transfer` logs or balance change, not the event. The page's message names coins but no amounts, so it isn't wrong today.
- **N-3 (the per-coin check is a different call):** the page simulates `token.transfer(vault, amt)` from the user (line 618). The move makes `token.transferFrom(user, vault, amt)` from the mover, after the vault has code. A coin whose rules look at the receiver's code or `isVault`, or treat `transferFrom` differently, can pass one and fail the other. The final simulation of `moveIn` still stops the move before it is signed, so nothing is lost. But the approvals already given stay (N-4), and a coin can be refused here although the move would have taken it.
- **N-4 (approvals after a failed move):** M-3 says "After the move nothing is left approved". That holds only when the move runs and the old allowance was below the amount. If the move fails or is rejected after the approvals, the exact amounts stay approved. If an allowance was already larger, it stays, less the amount. Only the giver can use these (see "What holds"), so this is wording. The plan and the page could say so, and could offer "remove approvals" after a failed move.
- **N-5 (coins that aren't standard on approve):** the page's `ERC20_ABI.approve` expects a `bool`, and `send` simulates first. With viem, a token whose `approve` returns nothing fails that simulation, so such a coin can't be moved through the page, though the contract would take it. A token that refuses changing a nonzero allowance to another nonzero value (USDT style) fails when an old, smaller allowance exists. Neither loses funds. It matters mostly for outside coins added by address.
- **N-6 (stale balances):** `M.hype` and each coin's `bal` are read once, at Connect (`loadFrom`). The gas reserve check (line 601) uses that figure, and the approvals spend some of it. An account switch in Rabby or MetaMask updates `wallet.account` but not the list. Each case ends in a refused simulation, not a wrong transfer. Refreshing balances at the start of `wm-go` would give clearer messages. Also, `fmtNum(Number(M.hype - GAS_KEEP) / 1e18, 6)` prints a negative number when the wallet holds under 0.01 HYPE.
- **N-7 (defaults move everything):** every coin with a balance is ticked at its full balance, and the HYPE box is filled with all but 0.02. That is the point of the flow, but together with L-1 it makes the most harmful mistake the easiest one. Consider leaving coins unticked, or asking for one confirmation that lists what will move.
- **N-8 (optional fields in a `pol` code):** `tookPolMsg` checks `m.factory` and `m.vault` only if they are present. That is safe, because the page always derives the address from its own `PQVAULT2.factory`. A code without them just loses the cross-check, and L-1 applies either way.
- **N-9 (deploy script vs Raise):**
  - `deploy-mover.mjs` checks the factory's `implementation()`, but not the factory's code hash, which `config.js` already has (`factoryHash 0x8fcf7d2a…`). Adding `keccak256(getCode(FACTORY)) === factoryHash` costs one line.
  - Unlike `deploy-raise.mjs`, it has no "build newer than sources" check. The bytecode sha256 pin covers the same risk better.
  - The sums in `m1-mover.sh` for the source and the script match this commit. Whoever stages should also recompile the mover in an empty folder and compare with `MOVER_SHA`, as review 28b did for Raise. That wasn't possible in this checkout.

## Test gaps

`mover.fork.mjs` covers the main paths well: a vault made and filled, a top-up, someone else's approval, a refusing coin, bad lengths, a bad policy, stray HYPE, a fee coin, a coin calling back in, and the signer-to-wallet page flow. Missing:
- **Wallet refusals:**
  - a `pol` code for another chain;
  - a `pol` code with another factory;
  - a `pol` code whose `vault` differs from the factory's;
  - a raw Policy box from the testnet (M-1).
  Each should show the refusal, and no approval should be asked for.
- **A malicious code:** a policy with HTML in its fields, and one with 65+ freeze hashes. Expect escaped output or a refusal.
- **GUARDED policies:** every test uses `startLocked: true`. A GUARDED vault (owner, 48 h delay) and an HSS (`alg = 2`) policy should be made and filled once each.
- **A front-run deploy:** a stranger deploys `P` after the page has read "doesn't exist yet" and before `moveIn`. The move should land with `made = false`. The top-up test covers the contract path, not the page's message.
- **A callback that lists the user's other coin:** during `transferFrom`, a coin calls `moveIn` listing another coin the user approved. It must revert, or move nothing of the user's, since `msg.sender` is the coin. Only the EOA case (bob) is tested now.
- **Odd tokens:** a token that returns nothing (USDT-style, should succeed in the contract), and an address with no code (should revert with `SafeERC20FailedOperation`).
- **The page's per-coin check:** a `RefuseCoin` ticked in the page should stop with "refuses to move to the vault" before any approval.
- **Approvals after a rejected move (N-4):** the allowance left when the user rejects the final signature.
- **Not run in this review:** none of the above was written or run here, and the existing suite was not rerun.

## Verdict

**The contract: no findings; OK to stage for mainnet.** LatchVaultMover is small, stateless and ownerless. It moves only the caller's own approved tokens and HYPE, only into the factory's vault for the policy the caller passes, and I found no path that changes that.

**The deploy pieces: fix L-3 before staging.** It is a two-line change in `m1-mover.sh`, and the staged sums must be redone after it anyway. Adding the factory code-hash check (N-9) at the same time is cheap. Whoever stages should also confirm `MOVER_SHA` with a fresh compile, which this review could not do.

**The site: not ready to switch on.** Keep `MOVER_LIVE = null` until:
- M-1 is fixed (wrong-chain policies refused);
- L-2 and L-4 are fixed (the move uses what was shown; the mover's code is checked before users approve it);
- the L-1 warnings for an existing vault not in the saved list, and for a GUARDED owner that isn't the connected wallet, are in;
- The operator has decided G-1.

Deploying the mover before then is harmless: without the page, only someone who calls it directly can use it, and only with their own funds.
