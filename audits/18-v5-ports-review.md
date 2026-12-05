# Review 18: the v5 contracts and the egress-ports change

Date: 2026-12-04 (UTC). Reviewer: an AI agent (Claude), separate from the code's author. Read-only: no contract, script or test was changed.

**Scope**
- The v5 contracts at commit e6dd817, diffed against V4:
  - `LatchPadV5.sol`, `LatchPadV5Base.sol`, `LatchPadV5Ext.sol`
  - `LatchTokenV5.sol`, `LatchRulesV5.sol`
  - `LatchBuybackV2.sol`, `LatchLendV2.sol`, `LatchZap.sol`, and how they use `LatchDrop.sol`.
- The egress-ports refactor (`git diff f49f92e e6dd817 -- evm/contracts pq/contracts`), including the ported call sites in `pq/contracts/LatchPQVault.sol`.
- `evm/scripts/check-ports.mjs`, `scan/dropwallets.mjs`, and `snapshot` in `scan/server.mjs`.

**How it was run**
- Everything ran on ops-host. The `/tmp/v5` and `/srv/latch-pq` copies were checked byte-identical (md5) to the local files under review.
- PoCs ran on the private mainnet fork (127.0.0.1:18559, chain 31337) with throwaway keys. Each one is wrapped in `evm_snapshot` / `evm_revert`, so the fork is left as it was found. Nothing was sent to Elysium or to any public RPC.
- `node --test test/v5.test.mjs`: 22 of 22 pass.

## Verdict

The egress-ports refactor keeps the old behaviour at every pad site. The vault ports are also faithful, with one small change at `LEND_DEPOSIT` (N-2). I found no theft path and no way around the coins' rules in the v5 pad, the token, or the new wallet test.

The real problems are next to the pad, not in it:
- **LendV2 (M-1).** Its own notice tells lenders to move shares "into their own Latch vault". No vault from the deployed factory can ever withdraw them, so the funds are locked. Proven on the fork.
- **BuybackV2 (L-1, L-2).**
  - Its 1% price guard is measured from the price inside the caller's own transaction, so it does not protect the buyback against a sandwich. At today's fees the attack costs more than it gains (PoC).
  - Its lockers' half is reverted together with a failed swap.
- **The port checker (L-3).** It misses many ways of moving value. INV-10 is therefore a naming convention that the checker enforces, not a proof that value only leaves through the ports.
- **The Zap (N-1).** The Zap exception that v5 adds for "a buyer's vault" cannot be used by the deployed LatchZap.

## Findings

### M-1. Shares moved into a Latch vault with `LatchLendV2.transferShares` can never be withdrawn (locked funds)

- **Where:**
  - `evm/contracts/LatchLendV2.sol:12-13` (the notice) and `:131-136` (`transferShares`).
  - `pq/contracts/LatchPQVault.sol:83` (`LEND` is immutable), `:336-342` (`LEND_DEPOSIT` / `LEND_WITHDRAW` only call `LEND`).
  - `pq/scripts/deploy-pq.mjs:21` (`LEND` = the live v1 LatchLend `0x41bf…B086`).
  - `evm/test/v5.test.mjs:497-515`.
- **What goes wrong:**
  - LendV2's notice says a lender can move shares "for example into their own Latch vault, without withdrawing".
  - A vault reaches a lender pool only through `LEND_WITHDRAW`, which calls `ILend(LEND).withdraw(...)`. `LEND` is the v1 LatchLend, fixed in the vault implementation's bytecode. No vault action calls `withdraw` on any other address.
  - So shares that land in a factory vault on LendV2 can only be withdrawn by `msg.sender == vault`, and the vault can never make that call. The HYPE behind them is stuck for good. Nobody can recover it: LendV2 has no admin, and the vault has no general-purpose call.
  - The v5 test "the vault can withdraw them" impersonates the vault address (`tc.impersonateAccount`, v5.test.mjs:510-513). Its comment claims "a real vault does it through its own LEND_WITHDRAW action", which is not true for this factory.
  - `ops/DEPLOY-PQ.md:78` does say "switching needs a new factory". But nothing in LendV2 stops anyone from deploying it against the current one.
- **Scenario:** LendV2 is deployed (any `locks` address works for deposits). A user follows the notice: they deposit 10 HYPE, then call `transferShares(token, myVault, shares)`. The 10 HYPE can never leave.
- **PoC:** `audits/poc/18-lendv2-vault.mjs`, on the fork against the rehearsed treasury vault (made by the rehearsed factory):
  ```
  LendV2 deployed at 0xb3e4729b1b50132990b2491a4f7efb68b13ffcdd (locks 0x55322952f89652732DcE7E11cb6146e36Fcb376c)
  vault 0xD9143C7b6BAcCD92e8E625d1aB7c9482c41725C0: factory.isVault = true
  after transferShares: LendV2.sharesOf(LATCH, vault) = 1000000000000000000000000, worth 1 HYPE
  vault.LEND() = 0x41bf3438D408398bcAE9789F87fCC9df6e21B086 (the live v1 LatchLend; has transferShares selector: false)
  vault.LEND() == LendV2 ? false
  LEND_WITHDRAW (kind 9) calls ILend(LEND).withdraw(...): it can never reach 0xb3e4…: ... The 1 HYPE is stuck.
  ```
- **Severity:** Medium (permanent loss of user funds), if LendV2 is deployed before a vault factory wired to it. While LendV2 stays undeployed it has no impact, but the notice and the test claim something false.
- **Fix:** do not deploy LendV2 until a vault implementation with `LEND = LendV2` exists, and deploy them together.
  - Until then, change the notice to say vaults from the current factory cannot use LendV2.
  - Optionally, make `transferShares` refuse a recipient whose code hash is the current vault clone hash.
  - Replace the impersonated test with one that drives a real vault through `executePQ(LEND_WITHDRAW)`.

### L-1. BuybackV2's price guard is measured inside the caller's transaction, so the buyback can be sandwiched by whoever calls `buy()`

- **Where:** `evm/contracts/LatchBuybackV2.sol:124` sets `limit = sqrtPrice() * 0.995`, read from the pool at that moment. `:35` claims "One buy can move LATCH's price at most about 1%".
- **What goes wrong:**
  - `buy()` is open to anyone, and it takes the pool's spot price at call time as its reference.
  - A contract can do three things in one transaction:
    1. buy LATCH on the Montra pool, which raises LATCH's price in HYPE;
    2. call `buy()`, which then swaps up to about 1% past the raised price;
    3. sell the LATCH back.
  - The guard caps how far the buyback itself moves the price, not the price it pays. No block ordering or MEV access is needed, because the attacker is the caller.
- **PoC:** `audits/poc/18-buyback-sandwich.mjs`, on the fork against the rehearsed BuybackV2, the real Montra pool and the real hook. Rows are by buyback HYPE balance and front-run size:
  ```
  buyback balance 7.8765625 HYPE: plain buy() spends 0.5907421875 HYPE for 1656496.81 LATCH (2804094 LATCH/HYPE)
    front-run      1 HYPE: ... 1.58% fewer per HYPE · attacker net -0.0502 HYPE
    front-run     20 HYPE: ... 25.73% fewer per HYPE · attacker net -1.0384 HYPE
    front-run    100 HYPE: ... 69.2% fewer per HYPE · attacker net -5.5248 HYPE
    front-run   1000 HYPE: ... 98.77% fewer per HYPE · attacker net -58.5510 HYPE
  buyback balance 50 HYPE: plain buy() spends 0.46875 HYPE (halved 3 times)
    front-run   1000 HYPE: buyback spends 3.75 HYPE (the halving no longer bites) ... 98.77% fewer per HYPE · attacker net -55.61 HYPE
  ```
- **Reading the PoC:**
  - The buyback can be made to pay almost any price. A large enough front-run also switches off the halving, so it spends its whole slice.
  - Today the attack costs more than it gains. A round trip through Montra's hook costs about 5% of the front-run. The pool has about 120 HYPE of in-range depth, and the buyback's slice is under 4 HYPE.
  - Profit is roughly δ·(forBuy − f·R): δ is the price move, f the per-side fee, R the pool depth. It turns positive if the hook's dynamic fee drops below the slice-to-depth ratio. That ratio is about 0.4% today. Until then the attack is griefing that costs the griefer about 5.5% of their front-run.
- **Severity:** Low, unproven as a profit; Medium if the hook fee falls under the slice-to-depth ratio.
- **Fix:** take the reference price from something the caller cannot move in the same transaction.
  - One option: a stored price that `buy()` updates only after a delay, or a TWAP (time-weighted average price) where the hook offers one.
  - Another: refuse `buy()` when the spot price differs from the last stored price by more than X%.
  - Also, do not let the halving loop size the buy against the price read in the same transaction.

### L-2. BuybackV2: a failed swap also cancels the lockers' half, and a dead pool leaves all the HYPE stuck

- **Where:** `evm/contracts/LatchBuybackV2.sol:118-121` (lockers are paid first) and `:137` (`if (got == 0) revert BadSwap()`).
- **What goes wrong:**
  - The lockers' half goes out first through `notifyReward`.
  - If all eight swap attempts fail (the hook refuses, the pool is paused or migrated, or LATCH's pool key changes), `buy()` reverts. That undoes the lockers' payment as well.
  - The contract has no other way out ("Nobody can take HYPE or LATCH out of here"). If the Montra pool becomes permanently unusable, both halves stop for good and the HYPE is stuck.
  - The comment at `:117` handles a refused `notifyReward` gently: it is caught and the HYPE waits. The reverse case is not handled.
- **Scenario:** Montra's hook starts refusing swaps from contracts, or LATCH moves to a new pool. Every `buy()` reverts, so lockers stop receiving anything even though their half needs no swap.
- **PoC:** none; this is a trace of the lines above.
- **Severity:** Low (liveness).
- **Fix:** when no swap succeeds, keep the lockers' payment and only skip the buy. For example: `if (got == 0) { emit BuySkipped(...); return; }`, which keeps `lastBuy` so the pace holds. Whether a pool-migration path is wanted is a product decision; if it is not, say so in the notice.

### L-3. `check-ports.mjs` misses many ways to move value, so INV-10 is a naming convention rather than a check

- **Where:**
  - `evm/scripts/check-ports.mjs:13-14`: the port and transfer name lists.
  - `:43`: only Yul `call` is checked.
  - `:54-64`: only member calls are checked.
  - `:36`: any function with a port's name counts as a port.
  - `evm/package.json`: the `ports` file list. `pq/scripts/check-ports.mjs` is the same file.
- **What goes wrong:** the checker reports `OK` for a contract in which every function moves value outside a port:
  1. `payable(to).sendValue(x)` (OpenZeppelin `Address`);
  2. `Address.functionCallWithValue(to, data, x)`;
  3. an external function pointer to `IERC20.transfer` (the call is through an Identifier, not a MemberAccess);
  4. a library in a file not passed to the checker (only the listed files are walked, imports are not);
  5. assembly `callcode` with value;
  6. assembly `create` / `create2` with value;
  7. `delegatecall` to any code;
  8. `selfdestruct(to)`;
  9. `approve`, `forceApprove` or `permit`, after which someone else pulls the tokens;
  10. ERC-1155 `safeBatchTransferFrom`.

  On top of that:
  - Any function named `_egressToken` and so on is accepted whatever its body does. INV-10 says nothing about who may call a port, or with which arguments.
  - The `transferFrom(x, address(this), …)` inflow rule trusts the second argument only. It would also accept a pull from an arbitrary `x` that has approved this contract.
  - v5 value movers outside the listed files are never checked. Run on `LatchZap`, `LatchBuybackV2`, `LatchLendV2` and `LatchDrop`, it lists 11 FAIL sites.
- **PoC:** `audits/poc/18-ports-evasion.mjs` writes `poc/PortEvasion.sol`, which has the ten evasions above plus a fake port, and an imported `poc/PayLib.sol`. It then runs the real checker:
  ```
  port    poc/PortEvasion.sol:37  _egressToken  .transfer
  OK: 1 site(s); every one is a port or an inflow.
  checker exit code 0; functions a..j each move value outside a port and none is listed as FAIL above
  ```
  And on the v5 contracts it does not cover:
  ```
  FAIL    contracts/LatchZap.sol:96  buy  .transfer   … (11 sites) …
  FAIL: 11 value-moving site(s) outside the egress ports.
  ```
- **Impact:** no bug in today's code depends on this; the current pad and vault sites were read by hand (see "checked and sound"). The risk is to the future: a later change could add an outflow that CI waves through while the docs say INV-10 is enforced.
- **Severity:** Low (tooling, and a claim the tool does not back).
- **Fix:**
  - Flag `delegatecall`, `callcode`, `create`, `create2`, `selfdestruct`, `sendValue`, `functionCallWithValue*`, `approve`, `forceApprove`, `increaseAllowance`, `permit`, `safeBatchTransferFrom`, and any call whose callee is not a MemberAccess (function pointers).
  - Walk every source in the compiler output, not only the targets, so that imported libraries are covered. Skip only `@openzeppelin` files known to be needed.
  - Fail if more than one definition of each port exists.
  - Either add Zap, BuybackV2, LendV2 and Drop to the list, or narrow the WRITEUP wording to the pad and the vault.

### N-1. The Zap exception v5 adds "for a buyer's vault" can't be used by the deployed LatchZap; contracts can now zap for themselves

- **Where:**
  - `evm/contracts/LatchPadV5.sol:38-40`, `:270-281`: `to != tx.origin && msg.sender != zap`.
  - `evm/contracts/LatchZap.sol:91`: `pad.buyFor(coin, out, got, msg.sender, deadline)`.
  - `LatchZap.sol:30-33`: "delivered to the signer".
  - Tests: `evm/test/v5.test.mjs:131`, `:486-495`, `:569`.
- **What goes wrong:**
  - LatchZap has no `to` argument. It always buys for its own `msg.sender`, and a vault cannot call the Zap (it has no general-purpose call). So no vault ever receives coins through the Zap.
  - The tests deploy the pad with an EOA (`zapAcct`) in place of the Zap and call `buyFor(..., vault, ...)` from it directly. This covers the pad's check, not the deployed path.
  - The parity fuzz's statement that "the vault buys through the Zap" (v5.test.mjs:569, WRITEUP 4.4) also rests on that EOA.
  - The one real change: a contract that calls `zap.buy` now gets the coins itself. V4 reverted that, because `to` was not `tx.origin`. LatchZap's "delivered to the signer" no longer holds. This is harmless, since a contract could already `buy` from the pad directly.
- **Severity:** Note (a feature that does not work as described, and test coverage that rests on a stand-in).
- **Fix:** either give LatchZap a `to` argument for the vault use case and test it against the real Zap, or drop the vault wording from the pad and WRITEUP. Update LatchZap's notice either way.

### N-2. Two ported calls lost a check that the old high-level calls had (unreachable today)

- **Vault, `pq/contracts/LatchPQVault.sol:336-339`:**
  - The old code was `ILend(LEND).deposit{value: amt}(token)`, a high-level call. It reverted if `LEND` had no code, or returned fewer than 32 bytes.
  - The port is a low-level `call`. If `LEND` had no code, `LEND_DEPOSIT` would now quietly send `amt` HYPE to a codeless address.
  - `LEND` is immutable and has code, so this cannot happen with the deployed wiring. The other vault ports (`SEND_HYPE`, `SEND_ERC20`, `SEND_NFT`, `EXIT`, `LAUNCH_V4`) behave exactly as before.
- **Pad, `evm/contracts/LatchPadV5Base.sol:308-312`:**
  - `_egressToken` treats "success with empty return data" as a good transfer, including when the token has no code.
  - The sites it replaced were `LatchToken(token).transfer` at `LatchPadV5.sol:191` and `:306`, and `IERC20Q(c.quote).transfer` at `LatchPadV5Ext.sol:269`. All were high-level calls, which revert on a codeless target.
  - Coins are clones and quotes must be pairable (WHYPE, LATCH or a Latch coin), so a codeless target cannot occur.
  - In the other direction, a coin returning `false` now reverts `PayFailed` where V4 ignored the bool. That is stricter, and LatchToken never returns false.
- **Fix (cheap):**
  - In the vault: `if (LEND.code.length == 0) revert` before the call, or keep the high-level call and route its value through the port.
  - In `_egressToken`: `ok = s && (r.length == 0 ? token.code.length > 0 : abi.decode(r, (bool)))`.

### N-3. Drop snapshots: v4/v5 is chosen by the caller and not recorded in the root; the launch page never asks for v5

- **Where:** `scan/server.mjs:374-375`, `scan/dropwallets.mjs:9`, `:17`, `app/js/pages/launch.js:189`.
- **What goes wrong:**
  - `pad` comes from the request body, and the Merkle root does not encode which pad the list was built for.
  - The launch page posts no `pad`, so any v5 launch made from today's page uses a v4 list, which leaves out vault holders. A v5 list used on a v4 launch includes vaults. They can still claim, because claims from the drop pass every rule, but the v4 coin then treats the vault as a venue.
  - If the factory's `isVault` read fails, the vault is quietly dropped (`.catch(() => false)`), and its share goes to the other holders.
  - `isPlain` accepts only the `0xef0100` prefix, while v5 tokens accept any `0xef01…` designator (harmless today).
- **Fix:**
  - Send `pad: "v5"` from the v5 launch page.
  - Store the pad kind in the drop file, and have the page check it against the pad it is about to launch on.
  - Make a failed `isVault` read fail the whole snapshot (return 503) instead of dropping the holder.

### N-4. INV-10 wording overstates what the ports cover in the vault and the pad

- **What goes wrong:** value also leaves through calls that are not ports.
- **Vault:**
  - `LOCK_WITHDRAW(id, to)` sends a lock's tokens from LatchLocks straight to any `to` (`LatchPQVault.sol:322-324`).
  - `LOCK` approves LOCKS and the lock pulls the tokens (`:326-329`).
  - `LOCK_LIST` sells the lock NFT (`:333-335`).
  - `HUB_SET_STEWARD` redirects a coin's Hub fees (`:351-353`).
  - `CLAIM_FEES` calls an arbitrary `pad` (`:343-346`).
- **Pad:** `_addLiquidity` approves the position manager, which pulls the coin and the quote (`LatchPadV5Ext.sol:234-235`, `:241-248`). `padBurn` destroys coins.
- **Assessment:** all of these are intended and needed. But the comments at `LatchPQVault.sol:381-382` and `LatchPadV5Base.sol:297-300` say "every call that moves value out … is one of these". Reviewers who rely on that sentence would skip these paths.
- **Fix:** reword the comments and the WRITEUP to "every direct transfer". Then list the indirect exits: approvals and calls into Latch's contracts that pay a chosen `to`.

### N-5. The parity fuzz uses a stand-in vault

- **Where:** `evm/test/v5.test.mjs:35-37` (VAULT_IMPL is a codeless address), `:539`, `:569`.
- **What goes wrong:**
  - The vault in INV-13 is a clone of a codeless "implementation", so it accepts every call. Its buys come from the EOA standing in for the Zap; its sells and sends are impersonated.
  - The fuzz therefore shows that the token's wallet test treats a vault exactly like a wallet. I agree, and checked it by reading.
  - It does not exercise a real vault. A real vault's `receive` checks `_state`. A real vault also cannot buy or sell at all: it can only `SEND_ERC20`, `LOCK`, and so on.
- **Fix:** add one end-to-end case with a factory vault driven by `executePQ` (`SEND_ERC20` of a v5 coin, a holder payout received as HYPE). The PQ test helpers already sign LMS.

Minor: several v5 files keep V4 titles and notices ("the v4 launcher", "LatchTokenV5 … The v4 edition"). `LatchPadV5.sol:15` still says a stage moves up "the moment" its market cap reaches it, although `STAGE_HOLD` requires 10 minutes.

## Checked and sound

- **Egress refactor, pad (each site against V4):**
  - **WHYPE `deposit`** (launch `:179`, buy `:291`, `_send` fallback `Base:289`) and **`settle`** (`Ext:59`):
    - high-level calls became `_egressNative(..., gasleft(), bubble=true)`;
    - the callees have code: `whype` by deployment, `latchManager` checked in the constructor;
    - revert data is bubbled exactly, and the `settle` return value was ignored before too.
  - **Coin transfers** (`_openDrop :191`, buy `:306`, `_payPool Ext:269`): `bubble=true`, so `RuleRefused`, `OverWalletCap` and the other rule errors still reach the buyer.
  - **Buy refund `:309` and treasury HYPE `Ext:286`:** same gas (all), same revert (`PayFailed`). Return data is no longer copied, which closes a return-data bomb that `.call` used to allow.
  - **`_send`:** the soft 50,000-gas stipend is unchanged. A refused HYPE payment still falls back to WHYPE, and soft payments still return false.
  - **`_payPool`:** the spare-balance decrement still happens before the transfer.
  - **Ordering:** checks-effects-interactions and the shared `nonReentrant` lock are unchanged at every site.
  - **Memory:** the assembly in `_egressNative` and `_egressToken` writes past the free-memory pointer only right before `revert`, which is allowed under `memory-safe`. `""` maps to the zero slot (size 0).
  - **Gas:** `g = gasleft()` passed to `call` is capped to 63/64 by the EVM, the same as `.call`.
- **Egress refactor, vault:**
  - `SEND_HYPE` and `EXIT`: the HYPE path is the same `.call{value}` with return data copied, as before.
  - `SEND_ERC20` and `EXIT`: tokens still go through `safeTransfer`.
  - `SEND_NFT` and `EXIT`: `transferFrom(address(this), to, id)`, with the argument order checked.
  - `LAUNCH_V4`: the same low-level call as before.
  - Everything runs under `live` (no reentry). The only difference is N-2.
- **Wallet test (`LatchTokenV5.sol:210-220`, `LatchRulesV5.sol:16-27`):**
  - The two copies are identical.
  - The 2-byte `extcodecopy` read is correct (the top 16 bits after `shr(240)`).
  - A clone of the vault implementation that the factory did not make cannot be initialised (`init` only accepts the factory), so it cannot be used by anyone.
  - A factory vault has no general-purpose call: `CLAIM_FEES` reaches an arbitrary address, but only with the fixed selector `claimCreatorFees(address,address)`, under the vault's reentrancy lock. So a vault cannot act as a DEX or router that lets others get around BUY/SELL rules. Each rule's kind for a vault matches an EOA's.
  - The deploy script ties `VAULT_CLONE_CODEHASH` to the factory's implementation and checks the treasury vault's code hash. The 0xef01 broadening rests on the WRITEUP's EIP-3541 probe; I did not re-run it.
- **Payouts and treasury:** a vault holder's `receive` costs well under the 50,000 stipend. Paying the treasury vault works: `receive` does not take the `live` lock, so `claimCreatorFees` into a vault does not trip `Reentered`.
- **`pqCommit`:** emitted only, never read. **`movePayee`:** not present in V4 or V5 in this repo.
- **Zap exception:** it cannot be used to push coins into a third party's wallet, because LatchZap only buys for its own caller. The `zap` address is predicted from the deployer's nonce and checked after deploy.
- **LendV2 `transferShares`:**
  - It only moves the share count. Value per share is unchanged and no accrual is needed.
  - It refuses zero, self and `address(0)`, and is under `nonReentrant`.
  - The inflation guards (1e6 virtual shares, +1 asset) are the same as v1.
- **BuybackV2:**
  - `unlockCallback` accepts only the manager while the buyback's lock is held.
  - The delta signs and the `spent <= hype` check are correct.
  - The raw `extsload` word is truncated to the 160-bit sqrt price correctly.
  - Gas griefing of the `try` calls is not feasible: under EIP-150, making `notifyReward` run out of gas would leave too little for the swap.
  - The hourly `burn` snapshot cannot be gamed within the hour. A 7-day minimum lock rules out just-in-time capture of `notifyReward`.
- **LatchDrop with v5:**
  - `from == drop` skips every rule and the time checks (`LatchTokenV5.sol:280`, `:320`), which fixes review 14 findings 1 and 2.
  - The pad-to-exempt bypass is limited to the launch block (`:279`), which fixes review 14 finding 6.
- **Tests:** `node --test test/v5.test.mjs` on ops-host: 22 of 22 pass, in 64 s.

## PoC files

| file | what it shows | run on |
|---|---|---|
| `audits/poc/18-lendv2-vault.mjs` | M-1: LendV2 shares moved into a real factory vault, whose LEND is v1 | fork 127.0.0.1:18559, reverted |
| `audits/poc/18-buyback-sandwich.mjs` | L-1: one-transaction sandwich of `BuybackV2.buy()` against the real Montra pool | fork, reverted |
| `audits/poc/18-ports-evasion.mjs` | L-3: ten kinds of outflow, plus a fake port, all pass `check-ports.mjs` | `/tmp/v5` (writes `poc/PortEvasion.sol`, `poc/PayLib.sol`) |
