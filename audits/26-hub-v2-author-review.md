# 26 · Hub v2, Locks v2, Alliances v2 and vault v2's HUB_REDEEM: author review

Date: 2026-12-09. Written by the code's author. This is not the separate review: The operator's release gate needs a second,
separate internal review of the same files before the mainnet deploy.

Files:
- `evm/contracts/LatchHubV2.sol`, `LatchLocksV2.sol`, `LatchAlliancesV2.sol`;
- `pq/contracts/v2/LatchPQVaultV2.sol` (kind 31 HUB_REDEEM);
- `evm/scripts/deploy-v6.mjs`, `rehearse-latch-v6.mjs`;
- `pq/js/signer-v2.mjs`, `pq/signer/signer-v2.{html,js}`;
- `scan/latcher.mjs`, `scan/server.mjs`;
- `app/js/hub.js`, `app/js/pages/connect.js`, `app/connect.html`;
- `ops/apply-v6.sh`, `ops/golive/g11-scan-v6.sh`, `ops/golive/g12-latchers.sh`.

The operator's decisions (2026-12-09): floor loans only (no lender loans, so no auctions and no liquidations), and Hub v2 takes
v6 vaults-only coins (buybacks on the v6 curve, lock NFTs held only by vaults).

## What Hub v2 changes from the first Hub

It answers the two red flags in audits/25 that the first Hub, which can't change, keeps.

1. **Prices (audits/25 point 1).**
   - A Uniswap v3 coin's hourly snapshot is the pool's time-weighted average tick over min(30 minutes, the age of the
     oldest observation), and at least 5 minutes of history. Connecting raises the pool's observation slots to 48.
     A swap in the same transaction as the snapshot moves that average by a fraction of the swap's own move.
   - Every snapshot is clamped to ±10% of the one before. The buyback band and the alliance band use the median of the
     last six.
   - A Montra (v4) pool has no price history. Its snapshot is the spot price, clamped and medianed as above. This is
     acceptable only because nothing on Hub v2 lends against market prices: what a pushed v4 price can change is the
     timing of a buyback, which still buys only within 3% of the median and with a minimum of 90% of the median price.
   - A curve coin's snapshot is the v6 pad's curve price, and none is taken in a second in which the curve traded. A
     pump in one block and a snapshot in the next pays the curve's fee twice and carries the position across a block;
     the clamp and the median apply as for v3.
   - There are no lender loans. Floor loans are priced from the floor, never from the market, and are never
     liquidated, so a pushed snapshot can't take anyone's lock.
2. **Who connects a token (audits/25 point 2).**
   - `connect(token)` is open to anyone, but only for a coin of Latch's v4, v5 or v6 launcher, and only with its own
     launch pool against WHYPE (the token's `pool()`), checked against the Uniswap v3 factory. The launcher's own
     record (`curves(token).creator != 0`) has to agree the coin is its own, so a token posing as a Latch coin fails.
   - A v6 vaults-only coin is connected with its curve (kind 3) and no pool of it can be chosen by anyone, its
     creator included.
   - Every other token, and a Latch coin paired with something other than HYPE, is connected only by its recorded
     creator (`creator()` or `owner()`) with `connectV3`/`connectV4`.

## Checked

- **Curve buybacks.** `_buyCurve` spends at most 0.5% of the curve's depth (virtual plus real quote) a buyback, asks
  the pad for `tokensForQuote` and `quoteBuy`, pays exactly the quote plus fee, and keeps the rest. The pad pays the
  coins to `msg.sender` (the Hub), which a vaults-only coin allows because the Hub is in the pad's exempt list.
  Rehearsal and `hubv2.test.mjs` test 3: the burn equals what was bought, and the Hub's HYPE equals the pot.
- **HYPE in.** `receive()` takes HYPE only from WHYPE (unwraps), the v4 PoolManager (Montra settlements) and the v6
  pad (curve change). Anything else reverts (test 6), so no stray HYPE sits outside the accounting.
- **Locks v2.** No lender pool, no auctions, no liquidation: `borrow` requires `fromLenders == 0`; `maxBorrow` and
  `debts` return zero for lenders. `_update` refuses to move a lock NFT to an address that can't hold its coin
  (`canHold`), so a vaults-only coin's lock lives only in vaults; `list` refuses such a lock (it could only sell to a
  vault, and a marketplace sale to a wallet would be stuck). For a token without `canHold` the call fails and any
  holder is allowed, as on the first Locks.
- **Vault v2 HUB_REDEEM (kind 31).** Approves Hub v2 for exactly the amount, redeems with the signed minimum, resets
  the approval to zero. The floor's HYPE returns to the vault. It is value-moving: under COMMITTED it waits 30 days
  like every other such kind, and a hot key can't use it (hot keys are limited to BUY_CURVE, SELL_CURVE, SWAP_V3).
- **Deploy order.** `deploy-v6.mjs` deploys Hub v2, Locks v2, Alliances v2 first, then the vault v2 factory (its
  implementation names all three), the drop, the token implementation, RuleWalletsOnlyV6, the ext, the pad (exempting
  Hub v2, Locks v2, Alliances v2 and the drop) and the zap. Every address is predicted from the key's nonce, the
  script stops if the nonce moves, and every immutable is read back after each deploy. Hub v2 names the v6 pad ahead
  of time; the pad lands at nonce +8.
- **Old coins' migration gate.** The drop still asks the first Hub (old coins are on it, and the gate needs 7 days
  and six snapshots there). Unchanged.

## Known limits (stated, not fixed)

Review 27 (the separate review) took limits 1 and 4 further, and they are now fixed: v4 and v5 coins can't be connected to Hub v2 at all and stay on the first Hub, and a coin on both Hubs opens on the one its link names. Its fixes are listed at the end of audits/27.

1. **v5 and v4 coins' rules treat Hub v2 as any other contract.** The v5 launcher is staged unchanged; its exempt
   list names the first Hub's contracts. A v5 coin with a rule that blocks contracts (WalletsOnly, a max wallet, a
   red light phase) can make Hub v2's buybacks, locks or alliance buys revert for that coin. Deposits and the floor
   still work. The Latcher simulates every call first and sends nothing that would revert.
2. **A v6 coin that wallets can hold** is connected with its launch pool, while much of its trading may be on the
   curve. Buybacks buy from the pool.
3. **Vault v2's LEND kinds (8, 9)** still point at the first Hub's lender pool (LatchLendV2), whose new lending the
   site keeps closed (audits/25 point 1). A vault can still deposit there by signing it.
4. **The first Hub stays.** Tokens already connected there stay there (old LATCH among them). The connect page opens
   each token on the Hub it is on, and sends new connections to Hub v2.
5. **v4 Montra prices** are spot prices (point 1 above).

## Tests

- `evm/test/hubv2.test.mjs`: 6 of 6 (connect rules; v3 TWAP against a pump; curve buybacks; vaults-only locks with
  floor loans, HUB_REDEEM and withdraw; an alliance of two vaults-only coins; HYPE and coins refused to wallets).
- Regression on the same build: vault v2 and signer v2 15 of 15, signer v2 pages 5 of 5, v6 17 of 17, v5 33 of 33.
- `pq/test/signer-v2.test.mjs` test 5 (new): the signer's Hub v2 payloads decode to the vault's argument lists,
  LOCK_BORROW never asks lenders, and none of the new kinds is a hot kind. 5 of 5.
- Fork rehearsal (`scripts/rehearse-v6.sh`, a private fork of mainnet, throwaway key): passed. `deploy-v6.mjs`
  deployed Hub v2, Locks v2, Alliances v2, the vault v2 factory, the drop, the token implementation,
  RuleWalletsOnlyV6, the ext, the pad and the zap at their predicted addresses, read every setting back, and used
  33.4M gas for the ten (Hub v2 4.94M, Locks v2 3.32M, Alliances v2 1.64M). Then, with the new LATCH and its real
  holders' vaults: the new LATCH can be held by the three Hub v2 contracts and not by the first Locks; anyone
  connected it to Hub v2 with its curve; a deposit, three hourly snapshots and a buyback that bought on the curve and
  burned all it bought; a vault locked a quarter of its LATCH (LOCK), couldn't send the lock to a wallet (SEND_NFT),
  borrowed from the floor (LOCK_BORROW) and redeemed at the floor (HUB_REDEEM).
- The Latcher against that fork (throwaway report and gas keys, deleted after): it connected a v5 coin paired with
  HYPE to Hub v2, left the two LATCH-paired coins to their creators (connect reverts in simulation, nothing sent),
  took hourly snapshots (the v5 coin's from its pool's 30-minute average), ran Hub v2 buybacks and ended a finished
  lock.

## Found and fixed while testing (predates Hub v2)

- **Latchers on coins paired with the new LATCH.** Rolls, buy-and-burns and payouts tip the caller in the pair token.
  For a coin paired with the new LATCH that tip is new LATCH, which only vaults can hold, so the Latcher's plain gas
  wallet made the call revert (seen on the fork: PAIR's buy-and-burn). `scan/latcher.mjs` now runs those three
  through the v6 zap's `keep(coin, job)`, which sells the tip for HYPE to the caller. On the fork the same buy-and-burn
  then succeeded. The runbook's line that the tip "stays in the gas wallet" is corrected.
