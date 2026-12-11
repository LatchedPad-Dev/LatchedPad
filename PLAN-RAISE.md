# Latch Raise: a presale with a floor (spec, decided 2026-12-07)

The ask: a fundraising presale for real projects at a $0.001 start price. Part of the raise goes to the
trading pool and part to a floor. Holders can redeem for their share of the floor at any time, and every trade and
every redeem pays a fee that raises the floor.

## Decisions

| # | Question | Decision | Why |
|---|---|---|---|
| D-1 | Where the project's money comes from | The raise splits **50% floor, 25% pool, 25% project**. The project's 25% is released linearly over 90 days from the close. No tokens are minted for the team. | A fundraising protocol has to fund the project. Keeping 50% for the floor matches the ask. Team tokens would dilute the floor, so the team is paid in dollars instead. The 90-day release means a team can't take everything on day one. |
| D-2 | Dollars or HYPE | **USDC on Elysium** (0xb47c…0B65, 6 decimals, about $6.6M supply on 2026-12-09) for the raise, the pool and the floor. | The price stays at exactly $0.001 and the floor is worth what it says in dollars. In HYPE, both would move with HYPE. The trade-off (corrected by review 28): Elysium's USDC is a bridged token standing for USDC on HyperEVM (0xb883…630f). It has no blacklist and no pause, but the chain's operator can upgrade its code, and each one is worth a USDC only while the bridge's escrow on HyperEVM can pay it out. |
| D-3 | Fee sizes | **1% on every trade in the token's pool. 3% on every redeem**, which stays in the floor. The whole trade fee goes to the floor: a buy's fee is USDC added to it, and a sell's fee is tokens burned. The pool is run by LatchRaise itself (The operator, 2026-12-09, after review 28 L-1): nobody else can add liquidity to it and there is no protocol fee, so nobody else takes a share. Pools that others make for the token elsewhere, such as on Uniswap, don't feed the floor. | Both fees raise the floor per token, as asked. A 3% redeem fee is enough for holders who stay to see the floor rise, and small enough that the floor is still worth close to its full value to someone who redeems. |
| D-4 | Who can run a raise | **The contracts are open to anyone.** The latchedpad.com Raise page lists only projects we approve. | "Real tokens, not memes" is handled by the listing. The contracts keep Latch's rule of no owner and no admin key. |

## How a raise works

1. **Set up.** A project deploys a raise with: name and symbol, minimum raise (soft cap), maximum raise (hard cap), sale length (up to 14 days), an optional per-wallet cap, and the project's payout address. The price is fixed at $0.001.
2. **Sale.** Buyers send USDC. Nothing is minted yet.
3. **Close.**
   - **If the minimum is reached:** one transaction mints the token (fixed supply, no owner, no tax on transfers) and opens the token's pool inside LatchRaise with 25% of the raise and tokens at $0.001. The pool's liquidity stays there forever: nobody can add or remove any. It puts 50% into the floor and starts the project's 90-day release. Buyers claim their tokens.
   - **If the minimum isn't reached:** every buyer can take their USDC back in full.
4. **After launch.**
   - Anyone can trade the pool (x × y = k) through LatchRaise. Each trade's 1% fee reaches the floor in the same transaction, so there is nothing to collect.
   - Holders can redeem at any time for floor ÷ supply × 97%, and the tokens are burned.
   - Supply counts every token not burned, including the ones in the pool, so the floor can always pay what it shows.

## The numbers at a $100k raise

| | |
|---|---|
| Sold to buyers | 100M tokens for $100,000 |
| Floor | $50,000 |
| Pool | $25,000 + 25M tokens, priced at $0.001 |
| Project | $25,000, released over 90 days |
| Supply | 125M |
| **Floor per token at launch** | **$0.0004** (40% of the presale price) |

- **Trading** adds to the floor. $1M of trading in the pool pays $10,000 in fees, all to the floor. If it is half buys and half sells, $5,000 arrives as USDC (added to the floor) and about 5M tokens are burned, and the floor per token goes from $0.0004 to about $0.00046, a rise of about 15%.
- **The pool and the floor:** a sell's burned fee also leaves its USDC in the pool, so the pool's price rises a little with each round trip. If sellers push the pool's price under what a redeem pays, buying from the pool and redeeming pays, and that buying lifts the pool's price again.
- **A redeem** of 1M tokens at launch pays $388. The 3% left behind stays in the floor, and the burned tokens leave the supply, so the floor per token goes up for everyone who stays.
- **The floor can only go up:** fees add to it, and a redeem takes out less than its share. Tests have to prove this.

## Contracts (built 2026-12-07, own pool 2026-12-09)

- `evm/contracts/LatchRaise.sol` handles the sale, refunds, close, each token's pool (buy and sell, with quotes, a minimum out and a deadline), the project's release and the floor with redeem. The floor lives here: it is a per-token balance, and only tokens this contract created can be redeemed. No owner, no admin.
- `evm/contracts/LatchRaiseToken.sol` is a fixed-supply ERC-20 minted once at close. It has no owner and no fee, and anyone can burn their own tokens. It records which raise made it.
- The Hub's floor isn't reused: it is HYPE-only, has no redeem fee and can't be upgraded.

Closing costs about 0.63M gas and a trade about 75k. Deploying LatchRaise costs about 2.8M gas.

Before 2026-12-09 the pool was a Uniswap v3 position (commits 3022728 to 0abb592). Review 28 found that anyone could add liquidity next to it and take most of the fees, so the pool moved into LatchRaise. That also removed the salt, `PoolTaken`, `collect` and the protocol-fee trust.

## The Raise page and the listing (from reviews 22 and 28)

- **Trading:** the page trades through LatchRaise's `buy` and `sell`. It takes the minimum out from a fresh quote less a small default slippage, uses a short deadline, and warns when a trade moves the price by more than a few percent: the pool is a quarter of the raise, so a small raise has a thin pool (review 28b R-2). It sets a minimum trade of $0.01, because the fee rounds up and dust trades pay far more than 1% (R-6). It approves exact amounts, never unlimited ones (R-5).
- **Other pools:** link only LatchRaise's pool, and say that pools others make, such as on Uniswap, don't feed the floor. A token's address can be predicted before the close, so such a pool can exist, at any price, from the first block (R-3). `poolPrice` is a spot price that one trade moves: nothing should use it as a price feed (R-8).
- **The pool's USDC** stays in the pool for good and leaves only through sells. It isn't part of the floor, so the floor per token is a lower bound on what backs a token (R-4).
- **USDC:** say it is Elysium's bridged USDC, whose value depends on the bridge's escrow on HyperEVM, and that the chain's operator can upgrade the token (review 28 L-2; the operator kept USDC on 2026-12-09).
- **Listing:** identify a listed raise by its id and project address, never by its name; escape the name and symbol, which anyone can choose.
- **Closing:** close at the end of the sale, and tell buyers to claim right away: whoever closes can trade the new pool first in the same transaction.
- **Project's share:** moving it takes two steps. The new address has to accept, so a mistyped address can't lock it. A raise can't be called off once it is open.

## Status

1. Contracts and tests: done.
   - `node --test test/raise.test.mjs` passes 12 of 12 on a private chain.
   - The tests include a seeded random run of 300 steps. After every step, the floor per token never dropped (checked exactly) and the pool's k never dropped. Every 10 steps the contract held exactly what it owed, in USDC and in each token.
2. Fork rehearsal: done.
   - `node scripts/rehearse-raise.mjs` passes 15 of 15 on a fork of Elysium with the real USDC.
   - `scripts/deploy-raise.mjs` dry-ran, deployed and refused a second deploy on a fork with a throwaway key.
3. Reviews.
   - The author's review (`audits/22-raise-review.md`): 3 low, 5 notes, no contract changes.
   - The separate review (`audits/28-raise-separate-review.md`, 2026-12-09, on the Uniswap design): no high or medium, 3 low, 9 notes. No way was found to take USDC, reach another raise's money or lower a floor per token.
   - Fixed after review 28:
     - L-1: the pool moved into LatchRaise, so every trade fee reaches the floor.
     - L-2: USDC kept and disclosed; the deploy script checks its bridge origin.
     - L-3: the deploy script refuses a second deploy and any build but the pinned one; `ops/golive/r1-raise.sh` stages it into `/srv/latch` by sha256.
     - N-5: a two-step project move that refuses LatchRaise's own address.
     - N-6: the random test checks the floor per token exactly.
     - N-2 to N-4 went with the Uniswap pool. N-1 (whoever closes can trade first) still holds and is in the page rules, with N-7 and N-8.
   - The separate recheck of the own pool (`audits/28b-raise-recheck.md`, 2026-12-09, at 93f7f9c): no high, medium or low findings, 8 notes, PoCs 3 of 3. The pool's math, the floor per token, solvency and the fixes for review 28 hold. Answered: the page rules above (R-1 to R-6, R-8), and `r1-raise.sh` now dry-runs on a temporary copy so the dry run changes nothing in `/srv/latch` (R-7). No contract changes.
4. Mainnet: The operator runs `ssh ops-host bash /srv/latch-staging/r1-raise.sh` (dry run), then with `--send`. Do it before go-live part 1 or after part 2, not between them. Then the Raise page and its listing, and the posts.

## Things to say and not to say

- **Say:** how the floor works, the floor per token at launch, and that it rises with fees and redeems.
- **Never:** promise returns, call the floor a guarantee of the presale price, or say "risk-free".
- **For projects:** a presale with redemption may count as a securities offering in some places. Each project checks this with its own lawyer.
