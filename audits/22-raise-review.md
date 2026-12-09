# Review 22: Latch Raise (author's review)

Date: 2026-12-07 (UTC). Reviewer: the code's author (Claude), in the same session that wrote it. **This is not a separate review.** The reviewer knows what the code is meant to do and may share its blind spots. A separate review is still needed before mainnet (PLAN-RAISE.md, status 3).

**Scope**
- `evm/contracts/LatchRaise.sol`: create, contribute, close, claim, refund, the project's release, collect, the floor and redeem.
- `evm/contracts/LatchRaiseToken.sol`: a fixed-supply ERC20 with `burn`, minted once to LatchRaise.
- `evm/scripts/deploy-raise.mjs` and `evm/scripts/rehearse-raise.mjs`.

**How it was checked**
- `evm/test/raise.test.mjs`: 13 of 13 against real Uniswap v3 (factory, pool, position manager) on a private hardhat chain. The tests include both token orderings, with salts chosen so the token sorts before and after USDC, and a seeded random run where the floor per token never drops and the contract holds exactly what it owes.
- `scripts/rehearse-raise.mjs`: 16 of 16 on a private fork of Elysium with the real USDC and Uniswap v3.
- `deploy-raise.mjs`: dry run and deploy on the fork with a throwaway key.
- A line-by-line read of every function for the points below.

**What holds**
- **Funds:** the contract's USDC always equals the floors, plus the project shares not yet paid, plus the contributions of open or failed raises. No function pays out more than one of these.
- **Floor per token never drops:**
  - a redeem pays the floor per token less 3%;
  - collect adds USDC and burns tokens;
  - claims and trades move tokens without changing supply.
- **The pool's price is fixed at the close:** it is created, set to $0.001 and funded in one transaction, so nobody can trade in between. If a pool already exists at the token's address, the close reverts (`PoolTaken`). Its price is never accepted.
- **Admin:** none. No owner, no upgrade, no pause, no way to move a floor. The project's address can only claim what has been released and move that right to a new address.
- **State:** a raise is either closed or refunded, never both. A refund needs the raise to be under its minimum, or not closed within 30 days of its end.

## Findings

### L-1: someone who sees a close in the mempool can make it revert

- **What:** the token's address comes from the raise id, the caller and the salt, so anyone who sees the close transaction can work it out. They can create the USDC pool for that address first, and the close reverts with `PoolTaken`. The attacker gains nothing: they can't set the price that is used, and no funds move.
- **Effect:** only a delay. The caller retries with a new salt, and each attempt costs the attacker a pool creation. If closes were blocked for 30 days, refunds would open and every buyer would get their USDC back.
- **Kept:** the Raise page (not built yet) must send each close with a fresh random salt. A retry costs little.

### L-2: USDC's issuer can freeze or upgrade USDC, and all raises sit in one contract

- **What:** if USDC froze the LatchRaise address, every floor, project share and open contribution would be stuck. An upgrade to USDC could change its behaviour.
- **Effect:** this risk comes with choosing USDC (D-2). A deposit is checked by the balance it actually adds, so a fee on transfer would be refused.
- **Kept:** say so on the Raise page.

### L-3: trades outside the contract's pool don't feed the floor

- **What:** anyone can open another pool for the token (another fee tier, v4, another exchange). Fees from those pools go to whoever provides their liquidity.
- **Effect:** the floor rises only with trading in the 1% pool and with redeems. The post and the page say "trades in the pool" for this reason.

### I-1: tokens sent straight to LatchRaise are lost but still count in supply

They can't be redeemed or recovered. They stay in the supply, so the floor's share for them is never paid out. Holders lose nothing on their own redeems. Unclaimed buyer tokens and the pool's tokens are counted in supply the same way, which is intended: the $0.0004 floor at a $100k raise is $50,000 ÷ 125M tokens.

### I-2: anyone can open a raise with any name and project address

The contract is open (D-4). The site's listing must stay curated, and a raise's page should show its id, project address and terms read from the chain.

### I-3: fees reach the floor only when someone calls collect

Anyone can call it. The site should call collect before showing a redeem quote, or show the fees not yet collected. Redeem is never worse for waiting: collect only raises the floor.

### I-4: the wallet cap is per address

One buyer can use several wallets. The cap stops a single wallet from filling a raise by accident. It doesn't prevent sybils.

### I-5: precision

The starting price for the token-first ordering is `sqrt((2^192) / 1e15)`, which truncates. The error is far below one part in a billion, and the test checks the pool's price against $0.001 in both orderings. Leftover tokens from the mint's rounding are burned, and leftover USDC goes to the floor.

## Verdict

No way for anyone to take funds, move a floor, or lower the floor per token was found. 3 low and 5 informational findings; nothing to change in the contracts. **A separate review is still required before mainnet.**
