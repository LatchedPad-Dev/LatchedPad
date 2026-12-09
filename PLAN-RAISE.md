# Latch Raise: a presale with a floor (spec, decided 2026-12-07)

The ask: a fundraising presale for real projects at a $0.001 start price. Part of the raise goes to the
trading pool and part to a floor. Holders can redeem for their share of the floor at any time, and every trade and
every redeem pays a fee that raises the floor.

## Decisions

| # | Question | Decision | Why |
|---|---|---|---|
| D-1 | Where the project's money comes from | The raise splits **50% floor, 25% pool, 25% project**. The project's 25% is released linearly over 90 days from the close. No tokens are minted for the team. | A fundraising protocol has to fund the project. Keeping 50% for the floor matches the ask. Team tokens would dilute the floor, so the team is paid in dollars instead. The 90-day release means a team can't take everything on day one. |
| D-2 | Dollars or HYPE | **USDC on Elysium** (0xb47c…0B65, 6 decimals, about $6.3M supply on 2026-12-07) for the raise, the pool and the floor. | The price stays at exactly $0.001 and the floor is worth what it says in dollars. In HYPE, both would move with HYPE. The trade-off: USDC's issuer can freeze balances, and the floor contract would hold USDC. |
| D-3 | Fee sizes | **1% on every trade**, from the pool's 1% fee tier. **3% on every redeem**, which stays in the floor. All trade fees go to the floor: the USDC side is added to it, and the token side is burned. | Both fees raise the floor per token, as asked. A 3% redeem fee is enough for holders who stay to see the floor rise, and small enough that the floor is still worth close to its full value to someone who redeems. |
| D-4 | Who can run a raise | **The contracts are open to anyone.** The latchedpad.com Raise page lists only projects we approve. | "Real tokens, not memes" is handled by the listing. The contracts keep Latch's rule of no owner and no admin key. |

## How a raise works

1. **Set up.** A project deploys a raise with: name and symbol, minimum raise (soft cap), maximum raise (hard cap), sale length (up to 14 days), an optional per-wallet cap, and the project's payout address. The price is fixed at $0.001.
2. **Sale.** Buyers send USDC. Nothing is minted yet.
3. **Close.**
   - **If the minimum is reached:** one transaction mints the token (fixed supply, no owner, no tax on transfers) and creates a token/USDC pool at $0.001 with the 1% fee tier. It adds 25% of the raise as a full-range position that the raise contract holds forever. It puts 50% into the floor and starts the project's 90-day release. Buyers claim their tokens.
   - **If the minimum isn't reached:** every buyer can take their USDC back in full.
4. **After launch.**
   - Anyone can collect the pool's fees into the floor: USDC is added, and tokens are burned.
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

- **Trading** adds to the floor. $1M of trading pays about $10,000 in fees. If about half arrives as USDC (added to the floor) and half as tokens (burned, about 5M), the floor per token goes from $0.0004 to about $0.00046, a rise of about 15%.
- **A redeem** of 1M tokens at launch pays $388. The 3% left behind stays in the floor, and the burned tokens leave the supply, so the floor per token goes up for everyone who stays.
- **The floor can only go up:** fees add to it, and a redeem takes out less than its share. Tests have to prove this.

## Contracts (built 2026-12-07)

- `evm/contracts/LatchRaise.sol` handles the sale, refunds, close, pool seeding, the project's release, fee collection and the floor with redeem. The floor lives here: it is a per-token balance, and only tokens this contract created can be redeemed. No owner, no admin.
- `evm/contracts/LatchRaiseToken.sol` is a fixed-supply ERC-20 minted once at close. It has no owner and no fee, and anyone can burn their own tokens. It records which raise made it.
- The Hub's floor isn't reused: it is HYPE-only, has no redeem fee and can't be upgraded.

Closing costs about 5.8M gas (Uniswap's pool creation is most of it). Deploying LatchRaise costs about 3.1M gas.

**A token's pool can't be made in advance.** The token is created at close with CREATE2, using a salt the closer chooses. Its pool is created and seeded in the same transaction. If someone has already made a pool at that address, close reverts with `PoolTaken` and the closer tries another salt.
- To do this, an attacker would have to see the close transaction before it lands. Elysium's sequencer runs first come, first served, with no public mempool.
- Even then it can only delay closing. After 30 days, buyers can take their USDC back.

## Status

1. Contracts and tests: done.
   - `node --test test/raise.test.mjs` passes 13 of 13 against real Uniswap v3 locally, including both token orderings.
   - The tests include a seeded random run of 300 steps. After every step the floor per token never dropped, and every 10 steps the contract held exactly what it owed.
2. Fork rehearsal: done.
   - `node scripts/rehearse-raise.mjs` passes 16 of 16 on a fork of Elysium, with the real USDC and the real Uniswap v3.
   - `scripts/deploy-raise.mjs` dry-ran and deployed on a fork with a throwaway key.
3. Reviews: the author's review is done (`audits/22-raise-review.md`: 3 low, 5 notes, no contract changes). A separate review is still to do before mainnet.
4. Mainnet: The operator runs `node scripts/deploy-raise.mjs` (dry run), then `--send`. Then the Raise page and its listing, and the posts.

## Things to say and not to say

- **Say:** how the floor works, the floor per token at launch, and that it rises with fees and redeems.
- **Never:** promise returns, call the floor a guarantee of the presale price, or say "risk-free".
- **For projects:** a presale with redemption may count as a securities offering in some places. Each project checks this with its own lawyer.
