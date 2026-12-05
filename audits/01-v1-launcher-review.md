# Security review of Latch contracts

Internal review run by an AI reviewer (Claude, separate agent from the builder), 2026-11-30. Report copied unedited below. Fixes were applied after it; later files in this folder re-check them.

---

## Security review of LatchToken.sol and LatchPad.sol

I read both contracts, `test/pad.test.mjs`, `test/Mocks.sol`, `scripts/compile.mjs` and `scripts/deploy.mjs`. I edited nothing. I did not compile, run the tests or fork the chain. There is no `node_modules` in the folder, so I could not check which OpenZeppelin version is installed; the review assumes OZ v5.1 as you said.

Overall: the curve is solvent, and I found no reentrancy or access-control hole that lets anyone steal HYPE from it. The serious problems are the token rules themselves: a launcher can build a token buyers can never sell, while the creator still can. The buyback can also be drained by anyone once a swapper is set.

### Findings, most severe first

**1. HIGH: the lock-up can be set to never end, which makes a token buyers can't sell.**
- Where: `LatchToken._validate` (L85-93) never checks `unlockTs`. `_check` L126 blocks sending during the lock-up unless the sender is a venue.
- Why it's one-way: on a buy the sender is the pad, which is a venue, so buys pass. On a sell (`padPull`, L161-164) the sender is the buyer, so sells revert. Lock-up is the only rule that treats buys and sells differently. Hours, weekdays, open time, max per transfer and lots apply the same way to both.
- Scenario: launch with LOCKUP and `unlockTs = 2^64-1`. Buyers can buy but can never sell or even move their tokens. Their HYPE stays in `hypeReserve`. The creator (finding 2) and any creator-chosen venue (finding 4) can still sell into the curve and take that HYPE.
- Fix:
  - In `_validate`, require `unlockTs <= block.timestamp + MAX_LOCK` (for example 30 to 90 days). `launched` isn't set until after `_validate` runs, so use `block.timestamp`.
  - Apply the lock-up to the creator's and venues' sells to the pad too (finding 2).
  - The UI must show the unlock date and a countdown prominently, and treat anything far off as a red flag.

**2. HIGH: creator privileges allow a rug the rules seem to prevent.**
- Where: `_check` L120 (`if (from == creator) return 0;`) and L138 (`to != creator` skips the wallet cap).
- Background: the creator gets no allocation; the pad holds the whole supply. So the only effect of these exemptions is on tokens the creator buys from the curve.
- Scenario: the creator launches from a contract (which then becomes the creator) and buys in the same transaction at the floor price, with no wallet cap. Buys from the pad still face max-per-transfer and lots, but the creator can repeat them in a loop. The creator can then sell at any time: during the lock-up, outside trading hours, on closed days, in any size, in any amount regardless of lots. Combined with finding 1, this drains buyers. Even without a lock-up, the creator alone can trade while the market is "closed" to everyone else.
- Fix:
  - Remove the creator exemption. At minimum, don't apply it when `to == pad`.
  - Apply the wallet cap to `to == creator` when `from == pad`.
  - If an exemption is needed, limit it to before the first trade, or to transfers not involving the pad.

**3. HIGH once a swapper is set: anyone can drain the buyback pool through price manipulation.**
- Where: `LatchPad.buyback(uint256 minOut)`, L210-218.
- Problem: anyone can call it, the caller picks `minOut`, and it sends the whole `buybackPool` in one swap.
- Scenario: in a single transaction, an attacker:
  1. Buys the platform coin in the Montra v4 pool, pushing its price up. v4 flash accounting means this needs no capital.
  2. Calls `pad.buyback(0)`, so the swapper buys the coin at the inflated price.
  3. Sells the coin back.

  The attacker keeps most of the pool, minus pool fees. This needs no mempool or ordering, so a private sequencer doesn't help.
- Fix (pick one or more):
  - Make `buyback` owner- or keeper-only.
  - Have the swapper ignore the caller's `minOut` and enforce its own floor from a TWAP or oracle.
  - Limit how much HYPE goes out per call or per block.

  Also have the swapper consume all of `msg.value` or revert: the pad has no `receive()`, so the swapper can't hand change back.

**4. MEDIUM: extra venues can be any address, including the creator's own wallets.**
- Where: `initialize` L78-81, `_check` L126 and L138.
- Problem: venues are exempt from the lock-up when sending and from the wallet cap when receiving. The tests even use an ordinary wallet as a venue ("extra venues may hold past the cap"). A launcher can name an insider or a CREATE2 address they control: it can buy past the cap and sell during the lock-up. Duplicates and `address(0)` are also accepted.
- Fix:
  - Restrict extra venues to an allowlist of known pools or pairs that the pad owner registers. At least require the address to have code and reject duplicates and zero.
  - The UI should label each venue and flag ordinary wallets and unverified contracts.

**5. MEDIUM: a huge supply can make the curve overflow and trap the first buyer's HYPE.**
- Where: `quoteBuy` L114, `quoteSell` L124 and `tokensForHype` L135 compute `v * tokenReserve`. `launch` L94 puts no upper bound on `supply`.
- Scenario: a griefer sets `supply ≈ floor((2^256-1) / virtualHype)`.
  - The first buy fits.
  - Rounding up adds up to `T` to the product, so `(V+R)*T` then exceeds 2^256.
  - Every later quote, sell and buy reverts with an overflow panic.
  - The first buyer's HYPE is locked forever.
- Fix: require something like `supply <= 1e36` (10^18 whole tokens), or `supply * maxVirtualHype <= type(uint256).max >> 32`.

**6. MEDIUM (centralisation): the owner controls the buyback funds and ownership changes in one step.**
- Where: `setSwapper` L221 and `setOwner` L227.
- Problem: the owner can point the swapper at any contract at any moment, then call `buyback`, and take the whole `buybackPool`. `setOwner` takes effect immediately and accepts `address(0)` or a typo, which would freeze the swapper setting forever. The deploy script hands ownership over in one step.
- Fix: two-step ownership (OZ `Ownable2Step`), a timelock or delay event on `setSwapper`, and a non-zero check.
- Checked and sound: the owner cannot touch curve reserves or creator fees.

**7. LOW: settings that brick trading are accepted without checks.**
- Where: `_validate`.
- Accepted settings that brick trading: wallet cap (`capStart`/`capEnd`) below one lot, max per transfer below one lot, lot larger than the supply, open time in the far future, or a one-hour-a-week window.
- Impact: buys fail as well as sells, so no user funds are trapped. Only the launch fee is lost.
- Related: the creator can send amounts that aren't whole lots. The holder can then never sell the remainder.
- Fix: validate in `_validate` that `lot <= maxTx`, `lot <= capStart`, `lot <= supply`, and bound `openTs`. Do the same checks in the UI.

**8. LOW: buys and sells have no deadline, and buy slippage depends on the UI.**
- Where: `buy` L146-160, `sell`/`sellTo` L162-170.
- Problem: a buy will pay up to `msg.value`, so a loose amount from the UI can be sandwiched. Neither buys nor sells have a deadline, so a delayed transaction can still execute much later.
- Fix: add a `deadline` parameter, and have the UI send a tight `msg.value` / `minHypeOut`.

**9. LOW: the creator is whoever calls `launch`.**
- Where: `launch` L99-100.
- Problem: launching through a shared contract (Multicall3, a router, a smart-wallet module) makes that contract the creator. Anyone who can make it call `claimCreatorFees(attacker)` takes the fees, and tokens it holds are exempt from the rules. The creator can never be changed, so a lost key loses its fees for good.
- Fix: document this, or take an explicit creator parameter with a two-step way to change it.

**10. LOW: sending to `address(0)` is allowed.**
- Where: `sellTo` and `claimCreatorFees` accept `to == address(0)`.
- Impact: the HYPE is burned.
- Fix: revert when `to` is zero.

**11. LOW: two small token edge cases.**
- Tokens sent straight to the pad (`transfer(pad, x)`) are not added to `tokenReserve` and can never be recovered.
- With a wallet cap, a transfer to yourself counts the amount twice (`balanceOf(to) + value` at L144 and L115), so a holder near the cap can't self-transfer.
- Fix: when `from == to`, use the current balance.

**12. LOW: names, symbols and the metadata link are unchecked input.**
- `name`, `symbol` and `uri` have no length limit. A very long value can push a launch past the ~2M block gas limit; the tests measured under 1.5M with short strings.
- They are also attacker-controlled text. The site must escape them, allow only `ipfs:` and `https:` links, and warn about impersonated names.

**13. INFO**
- **Events:**
  - `Launched` doesn't include the claims, venues or uri, and the token emits no event when it's set up.
  - `Trade` from `sellTo` doesn't record `to`.
  - `coinBurned` is whatever the swapper reports.
- **Price:** `priceE18` is a spot price anyone can move in one transaction; it is not an oracle. It also returns 0 for unknown tokens instead of reverting.
- **Time:** Arbitrum sequencer timestamps can be off from real time by up to about 24 hours behind or 1 hour ahead. Hours, open-time and unlock boundaries are therefore approximate.
- **Paging:** `tokensPage` pages newest-first by offset, so new launches shift pages and items can repeat. Not a bug.
- **No pause:** there is no emergency stop. This is a design trade-off.
- **Gas:**
  - `creatorShareBps` could share a storage slot with `creator`.
  - `ReentrancyGuardTransient` is available on Cancun and is cheaper.
  - `_check` reads the claims from storage twice per transfer (`capAt` re-reads them).

### Checked and found sound
- **Solvency:**
  - Rounding always favours the pad: buy cost and fees round up, sell payouts round down.
  - `(V+R)*T ≥ V*S` holds after every trade, and `T ≤ S` because tokens only come back through sells. So `gross ≤ R` follows mathematically; the cap at L125 is just a safety net, and the reserve can't go negative.
  - Buying and selling back never pays out more than went in.
  - Each curve's reserve is kept separately.
  - The pad's HYPE balance always equals the sum of curve reserves plus `creatorFeesOwed` plus `buybackPool` (plus any HYPE forced in).
  - Refunds are exact.
  - The fee can't exceed the payout (`feeBps ≤ 500`).
  - Zero fee works.
  - A dust sell only hurts the seller.
- **Reentrancy:** every function that moves HYPE is `nonReentrant` and updates state before external calls. The token is a trusted clone with no hooks. State is final before every external call, so views can't be read mid-trade. The swapper can re-enter only `launch`, which is harmless.
- **Access control:**
  - The implementation's `initialize` is disabled, and each clone is initialized in the same transaction as `launch`, so it can't be front-run.
  - `pad` is set from `msg.sender`.
  - `padPull` can only be called by the pad, and the pad only ever passes the seller.
  - `curves` can only be written by `launch` with a fresh clone, so foreign or malicious tokens are rejected.
- **Rule bypasses:** none through `transferFrom`, `sellTo`, sending to the creator, or sending to the pad. Rules are checked against the sender, and sending to the pad only skips the wallet cap. The only bypasses are the creator and venue exemptions in findings 2 and 4.
- **Rule logic:**
  - Operator precedence in the flag checks is correct (in Solidity `&` binds tighter than `!=`).
  - The hour and weekday maths is correct (Monday = 0, 1970-01-01 was a Thursday).
  - Hours can wrap past midnight.
  - The rising cap never goes down.
- **Loops:** `isVenue` checks at most 4 addresses. `tokensPage` indexing is correct and can't go out of bounds.
- **Storage:** OZ v5 namespaced storage means no slot collisions. The clones can't be upgraded.

### Not verified
- The Montra v4 swapper doesn't exist yet. Finding 3's fix depends on how it is built.
- Elysium's block gas limit and whether its sequencer exposes a public mempool.
- The installed OZ version.
- I did not run the tests.

Files: `<repo>/evm/contracts/LatchToken.sol` and `...\evm\contracts\LatchPad.sol`
