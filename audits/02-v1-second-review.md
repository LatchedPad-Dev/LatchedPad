# Independent contract audit

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-12-01. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

# Security audit: LatchPad.sol and LatchToken.sol (Elysium mainnet)

**Verdict:** I found no critical or high issues. I found no way to steal pad HYPE, make one token's curve insolvent through another token, or bypass the transfer rules. There is one medium design flaw: the buyback's "sandwich-resistant" claim (LatchPad.sol:18-21) is false. I reproduced it with an offline Python model of the exact contract math, and three consecutive buybacks are already profitable to sandwich. Fix it before deploy, because nothing can be changed afterwards.

I edited nothing, sent no transactions and read no key files. Node is not installed in this environment, so I could not compile the contracts or run the test suite.

---

## Findings

### M-1 (Medium): consecutive buybacks can be sandwiched for profit
**Where:** LatchPad.sol:147-153 (`buybackQuote`), :218-232 (`buyback`), the design claim at :18-21, and the test at pad.test.mjs:299-313.

**Why it happens:**
- The protections only stop a buyback in the same block as a trade, and two buybacks in the same block.
- Nothing stops buybacks in back-to-back blocks while one holder sits on a position.
- Each buyback can spend up to 0.5% of depth. Because price scales with v² (v = depth, virtual plus real HYPE), that moves price about 1%.
- So one buyback stays under the 2% round-trip fee, but several stack up.
- The test only covers a single buyback.
- Anyone can call `buyback`, so the attacker runs them himself.
- Nobody is paid to call `buyback`, so pools tend to build up until someone is motivated to drain them, which is exactly this attacker.

**Attack sequence:**
1. Block N: buy with A HYPE.
2. Blocks N+1 to N+k: call `buyback(token)` once per block, with no trades in between.
3. Block N+k+1: sell everything.

Closed trading hours make it easier. Burns skip the rule check (LatchToken.sol:151), so buybacks still run while nobody can trade.

**Numbers** (same math as the contract: ceil-div, 1% fee, 0.5% cap, 0% creator share):
- **Setup:** depth 50 HYPE (30 virtual + 20 real), pool 3 HYPE, attacker buys with 50 HYPE.

| Buybacks in a row | Attacker profit (HYPE) |
|---|---|
| 1 | -0.63 |
| 2 | -0.25 |
| 3 | +0.12 |
| 5 | +0.88 |
| 7 (pool empty, 3.5 spent) | +1.61 |

- That is about 46% of the pool.
- A larger case: depth 100, pool 10, attacker buys with 100 HYPE. It takes 11 buybacks, the pool spends 11 HYPE, and the attacker nets +6.24 HYPE.

**Who loses:** the attacker's buy raises the price, so the buybacks burn fewer tokens. Long-term holders get less from the buyback, and that difference is what the attacker keeps.

**Fix (before deploy):**
- Limit buyback spend over time, not per block. For example, enforce a minimum interval per token based on `block.timestamp` (say 10–60 minutes), and/or cap total spend per rolling window so that the total price impact in a window stays under the round-trip fee.
- Add a test that runs several buybacks in a row.

### L-1 (Low; makes M-1 and griefing worse): `block.number` is not Elysium's own block number
**Where:** LatchPad.sol:152, :165, :195, :229.

**The issue:** on Arbitrum Nitro and Orbit chains, Solidity's `block.number` returns a block number taken from the parent chain, roughly L1. It stays the same across many Elysium blocks. The chain's real block number comes from `ArbSys(0x64).arbBlockNumber()`.

**Consequences:**
- **Same-block rule becomes a time window.** "Not in the same block as a trade" really means "not in the same parent-block window as any trade", which is about 12 seconds if the parent number is Ethereum's.
- **Buybacks can be blocked cheaply.** One tiny trade per window does it, for gas plus about 2 wei. A minimum buy costs about 1 wei plus a 1 wei fee, then sell it back. Pool HYPE has no exit other than buyback, so it stays unspent for as long as the griefing continues.
- **"Once per block" becomes once per parent block.** That slows M-1 down but does not stop it.
- **The tests cannot see this.** The hardhat tests, including the fork run in go-live.sh, give every transaction a new `block.number`, so they never model this behaviour.

**What to check:** compare `block.number` returned from an `eth_call` on Elysium against `eth_blockNumber`.

**Fix:** base the spacing on `block.timestamp` (this fits the M-1 fix) or on `arbBlockNumber()`.

### L-2 (Low): a huge `capEnd` makes the wallet-cap math overflow
**Where:** LatchToken.sol:93 (validation), :119 (math), :146 (check).

**The issue:** `capEnd` has no upper limit. If `(capEnd - capStart) * el` overflows, the check panics.

**Scenario:**
- A creator launches with `WALLET_CAP`, `capStart = 1e18`, `capEnd = 2^255` and `rampSecs = 3600`.
- In the launch block, `el = 0` (seconds since launch), so buys succeed. The creator can launch and buy in one transaction from a contract.
- From the next second on, every buy and every wallet-to-wallet transfer reverts with Panic 0x11, permanently. `el` is capped at `rampSecs`, so the multiplication keeps overflowing.
- Sells still work because `to == pad` short-circuits before `_capAt`, so nobody is trapped. But the coin becomes unbuyable and holders cannot move it between wallets. The `wouldRefuse` and `capAt` view functions also panic.

**Fix:** require `capEnd <= supply` in `_validate`, or do the math with `Math.mulDiv`.

### L-3 (Low): deployment safety in deploy.mjs and go-live.sh
**Where:** deploy.mjs:16, 24, 42-44; go-live.sh step 4.

- **Launch fee not pinned on mainnet.** `LAUNCH_FEE` comes from the environment and is not fixed to 0.1 on chain 99901. go-live.sh passes 0.1 explicitly. But running deploy.mjs by hand with a wrong value would permanently deploy it at the site's addresses: the values are immutable and nonce 0 would be used up. go-live step 4 prints `launchFee` but never checks it, and does not read min/max virtual at all. deploy.mjs's own read-back only compares against the same environment-derived value.
  - **Fix:** on 99901, require `LAUNCH_FEE === "0.1"` and assert all five parameters in step 4.
- **The site addresses depend on this key's first two transactions.** If either deploy transaction is mined but reverts, or any other transaction goes out from that key first, the site's addresses become unreachable for good and the site needs an update. viem estimates gas before sending, which mostly prevents this. Make sure nothing else ever signs with that key.
- **Block gas.** You describe Elysium blocks as about 2M gas, and the script expects about 3.3M for two deploys. On Arbitrum-style chains the parent-chain data cost is counted as gas, and the hardhat fork rehearsal does not include it.
  - **Fix:** run `eth_estimateGas` for both deploys against the real RPC first.

---

## By design, but real users can lose money (info)

- **Holders can be stuck for long periods.**
  - A lock-up of up to 90 days, plus trading limited to 1 hour a week (hours and weekdays in UTC), can keep holders from selling.
  - When a lock-up ends there is a first-come race to sell.
  - Before opening, anyone can trigger buybacks that spend the 0.1 HYPE seed, which slightly raises the opening price.
- **Tokens sent straight to the pad are lost.** The wallet-cap exemption for the pad lets these transfers through, but they are never credited to the curve. HYPE force-sent via selfdestruct is also stuck. The pad has no receive function, so a plain HYPE send reverts.
- **Some HYPE stays in the curve forever.** HYPE spent by buybacks stays as reserve, and part of it can never be withdrawn (about V·burned/(S−burned)). It backs nothing once every holder has sold.
- **Creator fees are tied to the launching address.** A launcher contract that cannot call `claimCreatorFees` loses its fees.
- **Buys name an exact token amount, and `msg.value` is the maximum spend.** Any slack the site adds is what a front-runner can take.
- **A creator can snipe their own launch.** Launch and buy can happen in one transaction. The wallet cap is per address, so it does not stop Sybil wallets.
- **Event name overlap.** `LatchToken` declares its own `Initialized(address,address,uint256,uint32)` event next to OpenZeppelin's `Initialized(uint64)`. Indexers that decode events by name could confuse them.

---

## Checked and OK

- **HYPE accounting.** The pad's balance always equals the sum of hype reserves, plus the sum of buyback pools, plus creator fees owed. This holds across launch, buy (including refunds), sell, buyback and claim.
- **No cross-token insolvency.** Each token's curve is accounted separately, and sells are capped at that token's own hype reserve.
- **The curve stays solvent.** The product v·T never decreases (every ceil-div rounds in the pool's favour), so selling all circulating tokens never needs more than the reserve. The cap at :126 is only a backstop.
- **Rounding cannot be farmed.** The smallest buy costs at least 1 wei plus a 1 wei fee, dust sells pay out 0, and the fee rounds up.
- **No overflow at the bounds.** At supply 1e36, depth up to about 1e27 gives v·T of about 1e63.
- **Reentrancy.** Every state-changing entry point except `launch` is `nonReentrant`. HYPE is paid out last, after all state is final. The token makes no external calls. `launch` reentered during a refund touches no shared state.
- **Initializers.** The implementation calls `_disableInitializers`. Each clone is created and initialized atomically, and re-initialization reverts.
- **Rule bypasses.** I found none:
  - `transferFrom`, `padPull`, self-transfers and zero-amount transfers all go through `_update`.
  - The pad only ever sends tokens to the buyer.
  - `padPull` always uses the seller as `from`.
  - The lock-up applies to sells and to wallet-to-wallet transfers.
- **Buy and sell rules are symmetric.** Every rule except lock-up and wallet cap applies to both. Lots must be ≤ max per transfer and ≤ the starting cap. Opening time and lock-up are bounded, and hours and weekdays always leave at least some trading time.
- **Burns skip the rules**, so a rule set cannot block buybacks.
- **Bad addresses cannot brick the pad.** Creator fees are pulled by the creator, so a broken creator address only affects its own fees. `sellTo` and `claimCreatorFees(to)` cover wallets that cannot receive HYPE, and a reverting refund only hurts the buyer who caused it.
- **Deadline and slippage checks are correct**, and `tokensForHype` stays consistent with `quoteBuy`.
- **Gas.** The token list is paged, and the per-transfer rule check costs about 7 cold storage reads.
- **Weekday math is correct** (1970-01-01 was a Thursday).
- **The deploy guards hold:** the mainnet confirmation, the nonce-0 address check, the read-back of `tokenImplementation`, `feeBps` and `maxCreatorShareBps`, and the final address check.

**Files:**
- <repo>/evm/contracts/LatchPad.sol
- <repo>/evm/contracts/LatchToken.sol
- <repo>/evm/scripts/deploy.mjs
- <repo>/evm/scripts/go-live.sh
- Simulation script: (reviewer scratch file)
