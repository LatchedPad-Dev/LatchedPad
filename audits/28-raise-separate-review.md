# Review 28: Latch Raise (separate review)

Date: 2026-12-09 (UTC). Reviewer: a separate Claude agent, working as an attacker. It did not write this code, and it wrote its findings down before reading the author's review (audits/22). It fixed nothing: the author fixes the findings.

**Scope** (commit 3022728)
- `evm/contracts/LatchRaise.sol` (323 lines) and `evm/contracts/LatchRaiseToken.sol`.
- `evm/scripts/deploy-raise.mjs` and `evm/scripts/rehearse-raise.mjs`.
- Read against `PLAN-RAISE.md` (decisions D-1 to D-4) and `evm/test/raise.test.mjs`.

**How it was checked**
- A line-by-line read of every path that moves USDC or a raise token, with these questions:
  - Does the USDC held still match what is owed, across every raise in the one contract?
  - Can the floor per token drop?
  - How is supply counted, and which way does rounding go?
  - Can the pool be pre-created or its price set by someone else?
  - Can collect or redeem be manipulated?
  - Is the close and refund state machine sound?
  - Can anything reenter?
  - What happens if USDC is frozen?
  - Can the deploy script put the wrong thing on mainnet?
- Proofs of concept: `audits/poc/28-raise-poc.test.mjs`, 2 of 2 passing on ops-host.
  - The test starts its own private hardhat chain on port 18728 and stops it afterwards. No listener was left on that port.
  - It uses the setup of `evm/test/raise.test.mjs` unchanged: real Uniswap v3 factory, pools and position manager.
- The code on ops-host matched the reviewed commit, file by file:
  - `/srv/latch-raise/evm`: `LatchRaise.sol`, `LatchRaiseToken.sol`, `deploy-raise.mjs` and `rehearse-raise.mjs` all match by sha256, and `raise.test.mjs` matches HEAD.
  - The existing suite passed there, 13 of 13.
  - A fresh compile of the two contracts at 3022728, in an empty folder, gives the same LatchRaise bytecode as the build there: sha256 `dfbc45f64c1681ca28b2fcdfd48a2e2b9b99329cc1a6ca48f941510a92481034`.
- Read-only calls to Elysium (no transactions):
  - the v3 factory's `owner()`;
  - USDC's proxy slots, `l1Address()` and `totalSupply()`;
  - the USDC beacon's `owner()` and `implementation()`;
  - the latest block's gas limit.
- No key file was read, and nothing was sent to mainnet.

## Summary

| ID | Severity | Where | Finding |
|---|---|---|---|
| L-1 | low | `close` (full-range position), `collect`; PLAN D-3 and its fee numbers | The floor gets only the fees its own full-range position earns. Two ways that share shrinks inside the 1% pool itself: a concentrated position (for example, the project's) or the factory owner's protocol fee. In the PoC, a position a tenth the floor position's size took 84% of the USDC fees. |
| L-2 | low | PLAN D-2; audits/22 L-2 | Elysium's USDC is not Circle's token: it is a bridged token behind an upgradeable beacon. It has no blacklist and no pause. The real risks are an upgrade by the beacon's owner, and the escrow on HyperEVM that backs it. The spec and the planned page wording describe the wrong risk. |
| L-3 | low | `deploy-raise.mjs` | Nothing stops a second `--send` from deploying a second LatchRaise and overwriting `deployments/99901-raise.json`. The build check compares file times, not bytecode. The script isn't staged where its header says to run it. |

The notes (N-1 to N-9) follow the findings.

**What holds.** I found no way to take USDC from the contract, to reach another raise's money, or to lower a floor per token. In detail:
- **USDC accounting:** the contract's USDC is exactly the sum of three things, across every raise:
  - every floor;
  - every unpaid project share;
  - every open or failed raise's contributions.
  The only extra is USDC sent to the contract directly.
  - `contribute` checks the balance it actually gains (line 164).
  - `close` moves `raised` into floor + pool + project. The mint's unused USDC goes to the floor (line 204), and the mint can't take more than `toPool`.
  - `collect` credits what the position manager actually sent.
  - `redeem` pays at most the floor; `claimProject` pays at most `projectTotal`; `refund` pays at most `contributed`.
  - Floors are keyed by token, and `raiseOf` admits only tokens this contract made. Project shares and contributions are keyed by raise id.
  - PoC 28-2 runs three raises side by side: one token first, one token second, and one that fails and refunds while the other two trade. It checks the full balance every six steps and at every state change, and checks that one raise's trades, redeems and collects never move the other raise's floor.
- **Floor per token never drops:**
  - **Redeem:** it pays `out = floor(F·a·0.97/S) ≤ F·a/S`, so `(F − out)/(S − a) ≥ F/S` holds exactly in integers.
  - **Collect:** it only adds USDC and burns tokens.
  - **Supply:** nothing can mint, so supply only falls. Anyone can burn their own tokens, which only raises the floor per token.
  - **Rounding:** it goes against the redeemer. A 1-wei redeem pays 0 and is refused; the smallest redeem that pays 1 base unit pays no more than its share.
  - PoC 28-2 checks this after every step by cross-multiplying (`F₁·S₀ ≥ F₀·S₁`), not through `floorPrice`, which rounds to 1e-6 USDC per token.
- **Supply counting:** at close, the supply is the buyers' tokens plus the pool's tokens, and the mint's leftover tokens are burned (line 203). From then on, every token not burned counts, wherever it sits: in wallets, in the pool, owed to the position as fees, or unclaimed in LatchRaise. So the floor can pay every redeem. That is why the floor per token at launch is 40% of the presale price, as the spec says.
- **Pool set-up:**
  - The pool is created, priced and funded in one transaction (lines 190-199). Only the factory, the new pool, the position manager, USDC and the new token run code in between, so nobody can trade in between.
  - A pool that already exists at the token's address (initialized or not) stops the close with `PoolTaken`. Its price is never used.
  - Both orderings price at $0.001: the test checks both, and so does PoC 28-2.
  - USDC sent ahead to the pool's future address does no harm. The pool lands there, and v3 counts only balance changes, so the donation sits unused (PoC 28-2).
  - The ticks (±887,200) are the full range at spacing 200. The starting prices for both orderings are inside Uniswap's bounds, and the liquidity is far under the per-tick limit even at a $1B raise.
- **Strangers and the position:** these change nothing (PoC 28-2):
  - the position manager lets anyone add liquidity to the floor's position (`increaseLiquidity` has no owner check);
  - a stranger can send LatchRaise their own position NFT;
  - anyone can send USDC or raise tokens to LatchRaise.
  LatchRaise never approves anyone for its NFT and has no function that removes liquidity, so the position stays put.
- **Reentrancy:** every function that moves value is `nonReentrant`, and each one updates its state before it transfers.
  - LatchRaiseToken is a plain OpenZeppelin ERC20 with no hooks.
  - Elysium's USDC is a bridged token with `transferAndCall`. LatchRaise only uses `transfer` and `transferFrom`, and it has no `onTokenTransfer`, so a `transferAndCall` into it reverts.
  - The position manager mints with `_mint`, not `_safeMint`. `onERC721Received` only answers the position manager.
- **State machine:**
  - **Contributions:** they need `start ≤ now < end`. Reaching the maximum sets `end = now`, so the close can follow in the same block and contributions stop.
  - **Close and refund don't overlap:** close needs `end ≤ now ≤ end + 30 days` and at least the minimum. Refund needs `now ≥ end` and either below the minimum or `now > end + 30 days`.
  - **Final states:** CLOSED and FAILED are final, and `claim` and `refund` each need their own state.
  - **No refund griefing:** a refund that finds nothing to pay reverts, which also undoes its switch to FAILED. So only someone with money in a raise can flip it.
- **USDC freezes:** Elysium's USDC has no blacklist or pause (L-2). Every payout is pulled by the wallet it belongs to, so a wallet that can't receive blocks only itself. A pool that couldn't pay out would stop only its own raise's `collect`; redeems don't touch the pool.
- **Gas:** the close takes about 5.8M gas. Elysium is an Arbitrum Orbit chain, which allows 32M per transaction.
- **Deploy addresses:** USDC `0xb47c…0B65` is the address in the brief. The factory `0x1707…7a9f` is the one in `deployments/99901-hub.json` and `deploy-v3b.mjs`. The position manager `0xF025…da6f` is the one in `deployments/99901-pair.json`, `deploy-v3b.mjs` and `deploy-snowball.mjs`. The script also checks:
  - chain id 99901;
  - USDC's decimals and symbol;
  - the 1% tier's spacing;
  - that the position manager's factory is this factory;
  - that `KEY_FILE` is refused off a fork.
  It then reads back the wiring and constants.

## Findings

### L-1 (low): the floor gets only the fees its own position earns, even in its own pool

- **Where:** `close` gives the floor a full-range position (LatchRaise.sol:53-54, 197-199); `collect` (276-285) collects only that position's fees. PLAN D-3 says "All trade fees go to the floor". Its numbers say "$1M of trading pays about $10,000 in fees", with about half reaching the floor as USDC.
- **What:** a Uniswap v3 pool is open to every liquidity provider, and fees are shared by the liquidity at the current price. The floor's position is spread over the whole price range, so it is thin at any one price. Anyone can add a narrow position in the same 1% pool and take most of each trade's fee:
  - The project is the obvious candidate: it gets 25% of the raise in USDC and has every reason to.
  - So is any market maker.
  - So, separately, is the Elysium v3 factory's owner (0xa9ae…da8d). It can call `setFeeProtocol` on the pool and take up to a quarter of every fee.
  The author's L-3 covers other pools and fee tiers. These two cases are inside the contract's own pool.
- **Exploit path** (PoC "28-1", passing):
  - **Setup:** a $100k raise, so the floor's position holds $25,000 and 25M tokens over the full range. An outside LP adds at most $2,500 and 2.5M tokens in a band from 2% under the price to 4% over it.
  - **Trading:** ten $300 buys, each sold back, pay $30.00 of fees on the USDC side.
  - **Result:** the floor collects $4.91 (16%); the outside LP collects $25.09.
  - **Protocol fee:** after `setFeeProtocol(4, 4)` by the factory owner, five more rounds put $3.75 of USDC fees in the pool's protocol balance.
  - **Other tiers:** anyone can also open the same pair on the 0.05% tier.
- **Impact:** no funds are lost, and the floor per token still never drops. But the floor's growth from trading can be a small fraction of what the spec and the posts promise. The project can redirect most of it to itself without breaking any rule.
- **Suggested fix:** the contract can't stop other LPs in a v3 pool. The options:
  - **Say what is true:** the floor gets the fees earned by the liquidity the raise put in the pool. Replace D-3's "all trade fees" and the $1M example with that. Have the page show the fees actually collected, not a projection. This is the minimum.
  - **Ask projects not to compete with their own floor:** for listed projects (D-4), the listing could require that the project's address holds no position in the pool. That can only be checked off-chain.
  - **If the promise must hold on-chain:** it needs a pool where only LatchRaise can add liquidity, such as a Uniswap v4 pool with a hook that refuses other LPs. That is a redesign, not a fix to this contract.
  - **On the protocol fee:** it is a trust in the factory owner. Name it on the page with the factory owner's address.

### L-2 (low): Elysium's USDC is a bridged token; D-2 describes the wrong risk

- **Where:** PLAN-RAISE.md D-2 ("USDC's issuer can freeze balances"); audits/22 L-2 ("if USDC froze the LatchRaise address ... say so on the Raise page"); the deploy script's USDC check (deploy-raise.mjs:36-37).
- **What:** the read-only calls show that `0xb47c…0B65` on Elysium is an Arbitrum standard-gateway token:
  - It is a beacon proxy. The beacon is `0x659f…625e`, its owner is `0xce4c…42b9`, and its implementation is `0xbd08…efd6`.
  - `l1Address()` is `0xb883…630f`, USDC on HyperEVM.
  - It has no `isBlacklisted` and no `paused`.
  - Its supply is about $6.65M.
  What follows:
  - Circle can't freeze LatchRaise's balance on Elysium; nobody can, as the token stands.
  - The beacon's owner (the chain's owner, it appears) can replace the token's code for every holder at once. That could add a freeze, a pause or anything else.
  - Each Elysium USDC is worth a USDC only while the bridge's escrow on HyperEVM can pay it out. Circle can freeze that escrow, and the bridge's own security applies.
- **Impact:** the floors, project shares and open raises all depend on the chain operator and the bridge, not on Circle's blacklist. The page would disclose the wrong risk. No code change is needed in LatchRaise.
- **Suggested fix:**
  - Correct D-2 and the page wording: "Raise uses Elysium's bridged USDC. Its value depends on the Elysium bridge and its USDC escrow on HyperEVM, and the chain's operator can upgrade the token."
  - Optionally, have `deploy-raise.mjs` also check `l1Address()` against HyperEVM's USDC, so a lookalike token with the same symbol can't pass. The address is a constant, so this is belt and braces.

### L-3 (low): the deploy script can deploy twice, and checks the build by time only

- **Where:** deploy-raise.mjs:17-23 (build check), 52-56 (send), 65-66 (writes `deployments/99901-raise.json` unconditionally); header lines 4-5.
- **What:**
  - **Deploying twice:** a second `--send`, for example after a timeout where the first one in fact landed, deploys another LatchRaise. It then overwrites the record of the first. Pages and posts could then point at different contracts, and raises opened on the first would be orphaned from the record.
  - **The build check:** it compares file times only. A `build/LatchRaise.json` copied from another folder, or built from other sources and then touched, passes.
  - **Staging:** the header runs the script from `/srv/latch`. On ops-host that folder has no `LatchRaise.sol`, no `deploy-raise.mjs` and no `build/LatchRaise.json` yet. The script reads the mainnet key from `../keys/` relative to that folder.
- **Impact:** no wrong address. The constants are right, and the read-back catches wrong wiring. The risk is a duplicate deployment, or a deploy of a build that isn't the reviewed one.
- **Suggested fix:**
  - Stop if `deployments/<chain>-raise.json` exists, unless a flag such as `--again` is given.
  - Pin the reviewed bytecode: stop unless `sha256(Raise.bytecode)` equals the value for the final commit. At 3022728 it is `dfbc45f6…1034`, and the compile is reproducible.
  - Add the staging of the Raise files to `/srv/latch` to the runbook, with a sha256 check of the two contracts.

## Notes

- **N-1 (close sniping):** close is open to anyone and creates the pool in its own transaction. A contract can close and buy from the new pool in one transaction, before any buyer can claim. So at a sale that fills its maximum (pent-up demand), the first trades go to whoever closes. Buyers paid the same $0.001, so they lose nothing, but they are never first. If this matters, the page or a keeper should close at `end` and buyers should know to claim at once. The contract can't hold a v3 pool closed.
- **N-2 (the salt, with audits/22 L-1):**
  - **No mempool to watch:** Elysium's sequencer is first come, first served with no public mempool, and its feed publishes transactions only after sequencing. So the attack in L-1 needs the salt in advance, not a mempool.
  - **Fixed salts in the code:** the tests and the rehearsal use fixed salts (`keccak256("0x01")`, `"0x07"`). A page that used a fixed salt, or one derived from the id or the time, would let anyone pre-create the pools for the next closes, at about one pool creation each.
  - **The fix:** the page must use 32 random bytes per attempt.
- **N-3 (uncollected fees):** fees aren't weighted by time held. If uncollected USDC fees exceed about 1% of the floor (the swap fee, plus price impact), someone can do three things in one transaction and profit: buy tokens from the pool, call `collect`, and redeem. No holder loses their pro-rata share, but long-term holders don't get the fees first. A keeper that collects often keeps the gap small; this extends audits/22 I-3.
- **N-4 (the `Closed` event):** it reports `supply` before the mint's leftover tokens are burned (line 213 vs 203). Indexers should read `totalSupply()` instead. Its `toFloor` field already includes the leftover USDC.
- **N-5 (the project address):** `moveProject` is one step, and `create` accepts any project address, including LatchRaise itself or a contract that can't call `claimProject`. A wrong address locks that raise's project share for good. The share can't be refunded or reach the floor either. A two-step move, or refusing `address(this)` in `create` and `moveProject`, would close the obvious mistakes.
- **N-6 (the random test):** the test checks "the floor per token never drops" through `floorPrice`, which rounds to 1e-6 USDC per whole token, 0.25% of the floor at launch. A small drop could pass. PoC 28-2 shows a cross-multiplied check (`F₁·S₀ ≥ F₀·S₁`) that the suite could adopt.
- **N-7 (name and symbol):** they are free text, 32 and 12 bytes, chosen by anyone. The Raise page must escape them, and must identify a listed raise by id and project address, not by name (with audits/22 I-2).
- **N-8 (no way to cancel):** a project can't call off an open raise. Once the minimum is reached, buyers are in until the close or the 30-day refund. That fits the no-admin rule; the page should say it.
- **N-9 (timestamps):** the 30-day grace and the 90-day release use `block.timestamp`. On an Arbitrum Orbit chain the sequencer sets it, within limits. That is fine at these lengths.

## Compared with the author's review (read after the findings above were written)

- **audits/22 L-1** (mempool front-run of the close): agreed. N-2 adds that Elysium has no public mempool, and that the real risk is a guessable salt.
- **audits/22 L-2** (USDC freeze): the mechanism is wrong; see L-2 here. Elysium's USDC can't be frozen as it stands; it can be upgraded, and its value rests on the bridge.
- **audits/22 L-3** (other pools): agreed. L-1 here adds that most of the fees can go elsewhere inside the 1% pool itself (concentrated liquidity, protocol fee), so wording that says "trades in the pool" still overstates it.
- **audits/22 I-1 to I-5:** agreed. N-3 extends I-3, and N-7 extends I-2.
- **New here:** L-1's same-pool share, L-2's token facts, L-3 (deploy script), and N-1, N-4, N-5, N-6, N-8, N-9.
- **The author's verdict stands:** no way was found to take funds, to move a floor or to lower the floor per token. Nothing here needs a contract change before mainnet. L-1 and L-2 need the spec, the posts and the page to say what is true. L-3 needs a small change to the deploy script and the runbook.

## Proofs of concept

`audits/poc/28-raise-poc.test.mjs`, 2 of 2 passing on ops-host (`/srv/latch-raise/evm`, private hardhat chain on port 18728, started and stopped by the test):
- **28-1 (L-1):**
  - a concentrated LP a tenth the size of the floor's position takes $25.09 of $30.00 in USDC fees; the floor gets $4.91;
  - `setFeeProtocol(4, 4)` by the factory owner diverts a quarter of later fees ($3.75 over five rounds);
  - anyone can create the 0.05% pool for the pair.
- **28-2 (what holds):**
  - **Raises:** three side by side, both token orderings, odd amounts in base units, one failed.
  - **Donations and strangers:** USDC donated to the pool's future address, `increaseLiquidity` on the floor's position by a stranger, USDC, tokens and a stranger's NFT sent to LatchRaise.
  - **Redeems:** dust redeems, and 60 random steps of trades, redeems, collects and project claims across both tokens.
  - **Checked:** the floor per token, exactly, after every step. The USDC held equals the floors, the unpaid project shares and the open or failed contributions, plus the 777 base units donated. The other raise's floor never moves.

Run: `cp audits/poc/28-raise-poc.test.mjs evm/test/ && cd evm && PORT=18728 node --test test/28-raise-poc.test.mjs`
