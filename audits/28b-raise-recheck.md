# Review 28b: Latch Raise with its own pool (separate recheck)

Date: 2026-12-10 (UTC). Reviewer: the separate Claude agent that wrote review 28, working as an attacker again. It did not write the fixes. It fixed nothing.

**Scope**
- Commits 0abb592 (fixes for review 28) and 93f7f9c (the pool moves into LatchRaise), against review 28 (3022728).
- Files:
  - `evm/contracts/LatchRaise.sol` (343 lines; the pool, `buy`, `sell`, the quotes, the close, the two-step project move);
  - `evm/contracts/LatchRaiseToken.sol` (unchanged);
  - `evm/scripts/deploy-raise.mjs`;
  - `ops/golive/r1-raise.sh`;
  - the changes to `evm/scripts/rehearse-raise.mjs`, `evm/test/raise.test.mjs` and `PLAN-RAISE.md`.

**How it was checked**
- A line-by-line read of the new pool and of every function that moves USDC or tokens, for:
  - the pool math and its rounding (k, dust, the 1% rounded up, the uint128 casts);
  - the floor per token and USDC solvency through `buy`, `sell` and `redeem` together, including sandwiches and buying from the pool to redeem;
  - effects across tokens and raises;
  - the recipient and deadline checks;
  - anything new that the move into LatchRaise opened.
- Proofs of concept: `audits/poc/28b-raise-pool.test.mjs`, 3 of 3 passing on ops-host.
  - The test starts its own private hardhat chain on port 18729 and stops it afterwards; the port was free after the run.
  - The existing suite also passed there, 12 of 12, and port 18560 was free afterwards.
- Code on ops-host:
  - `/srv/latch-raise/evm` matches 93f7f9c by sha256, file by file: `LatchRaise.sol` `fb9a9bde…`, `LatchRaiseToken.sol` `fb119a8c…`, `deploy-raise.mjs` `af1176f2…`, `rehearse-raise.mjs` `a0916a5e…`, `raise.test.mjs` `29c41926…`.
  - The staged files in `/srv/latch-staging/raise` match the sums in `r1-raise.sh`, as does `/srv/latch-staging/r1-raise.sh` itself (`7136318d…`).
  - A fresh compile of the two contracts at 93f7f9c, in an empty folder, gives LatchRaise bytecode sha256 `fd1decdcb1a405d87ee265ff0d35bc0b83d6974d3239e835de195047933137d6`. That equals `RAISE_SHA` in the deploy script, so the pin is reproducible.
- No key file was read; I didn't open `with-deploy-key.sh` past checking that it passes its arguments on. Nothing was sent to any chain except the private test chain.

## Summary

No high, medium or low findings. The pool is sound, and the fixes for review 28 work. Eight notes follow.

| Review 28 item | Status at 93f7f9c |
|---|---|
| L-1 (fees shared in the pool) | **Fixed.** Only `close` sets a pool's reserves, and only `buy` and `sell` change them. Nobody else can add liquidity, and there is no protocol fee. Each trade's 1% reaches the floor in the same transaction. Pools made elsewhere (Uniswap) still don't feed the floor, and PLAN D-3 now says so. |
| L-2 (bridged USDC) | **Disclosed.** The deploy script checks `l1Address()` against HyperEVM's USDC, and D-2 and the page rules describe the bridge and upgrade risk correctly. |
| L-3 (deploy script) | **Fixed.** A second deploy needs `--again`, and the bytecode is pinned and reproducible. `r1-raise.sh` stages by sha256 and refuses `--send` once a record exists. See R-7 for one small point. |
| N-1 (closing and buying first) | **Still holds**, and is in the page rules. See R-1. |
| N-2, N-3 (salt, collect timing) | Gone with the Uniswap pool: there is no salt and no collect. |
| N-4 (`Closed` supply) | Gone: nothing is burned at close now, so the reported supply is exact. |
| N-5 (project address) | **Fixed.** `create` and `moveProject` refuse LatchRaise's own address, and the new address must call `acceptProject`. |
| N-6 (inexact floor test) | **Fixed.** The random test cross-multiplies and also checks k. |
| N-7, N-8, N-9 | Unchanged. N-7 and N-8 are in the page rules. |

**What holds.**
- **The pool's math:**
  - A buy pays `out = floor(T·net/(U + net))`, so `(U + net)(T − out) ≥ U·T`. A sell pays `out = floor(U·net/(T + net))`, so k only grows. Fees are taken before the trade and never enter the reserves.
  - `out < T` (or `< U`) always holds, so a reserve never reaches zero. The 25% seed is at least $250, so U ≥ 1 from the start.
  - The 1% rounds up, so the smallest trade that gets anything is 2 USDC base units (half of it is fee). A 1-unit buy and sells under about 1e15 wei get 0 and are refused with `Slippage`.
  - Splitting a trade never beats making it whole (28b-1).
- **The uint128 casts** (lines 176, 293-294, 312-313) can't truncate on Elysium:
  - USDC's whole supply is about $6.65M, roughly 6.7e12 base units, far below 2^128 (3.4e38).
  - A token's supply is at most 1.25e30.
  - A pool's reserves are bounded by those totals.
  A USDC with a supply near 2^128 could truncate `p.usdc`. The amount is pulled in full first and only the pool's record would fall short, so the payer would lose and the contract would hold a surplus. `SafeCast` would make this explicit; it isn't needed for this USDC.
- **Floor per token:**
  - A buy adds its fee to the floor and doesn't change supply.
  - A sell burns its fee and doesn't touch the floor.
  - A redeem pays `out ≤ F·a/S`.
  - Nothing mints.
  All three only raise `F/S`, so any mix of them does too. 28b-2 checks `F₁·S₀ ≥ F₀·S₁` after every step of a dump, an arbitrage, a sandwich, 90 random steps and the exits.
- **Solvency:** the USDC held is exactly the sum of three things, plus anything sent straight to the contract:
  - every floor and every pool's USDC;
  - every unpaid project share;
  - every open or failed raise's contributions.
  Each token held is exactly its pool's reserve plus the unclaimed claims, plus anything sent straight to the contract. `buy` checks that the USDC arrived in full. `sell` puts `tokensIn − fee` in the reserve and burns `fee` from tokens it has just received. The floor pays only redeems, and a pool pays only sells, so neither can reach the other's USDC. 28b-2 checks both balances every nine steps and at the end.
- **Across tokens and raises:** pools and floors are keyed by token, and only `close` creates them. `buyQuote` and `sellQuote` refuse a token without a pool (`UnknownToken`, including USDC and random addresses), and `redeem` refuses a token without a raise. In 28b-2, no step on one token moved another token's floor or pool, and a raise that failed refunded while two others traded.
- **Buying to redeem when the pool is under the floor:** this pays, as intended. In 28b-2, $50 bought tokens that redeemed for $63.85. Both sides of that move help holders: the buy adds 1% to the floor and lifts the pool's price, and the redeem raises the floor per token. The pool's USDC can leave only through sells, and the floor's only through redeems.
- **Pulls and recipients:**
  - **Pulls:** `buy`, `sell`, `redeem` and `contribute` pull only from `msg.sender`, never from an address the caller names. An approval to LatchRaise can only be spent by its owner.
  - **Recipients:** `to` can't be zero or LatchRaise itself, which would strand tokens or USDC where nothing accounts for them.
  - **Deadlines:** a deadline in the past reverts with `Expired`.
  - **Reentrancy:** every value-moving function is `nonReentrant`; the token has no hooks, and Elysium's USDC `transfer` has none.
- **The two-step move:** only the current project can start a move, and only the named address can take it. Calling `moveProject` again replaces the waiting address, and the move clears it. `acceptProject` can't be called for a raise with nothing waiting, because the zero address can't call.
- **Deploy script:** it checks four things before sending, and reads the wiring and fees back after:
  - the pinned bytecode, checked before any chain call;
  - the chain id;
  - that a record already exists (unless `--again`, which keeps the old record under a dated name);
  - USDC's decimals, symbol and `l1Address()`.
  `r1-raise.sh` checks every staged file by sha256 before copying anything. It copies the sources before the build, so the build-time check holds, and it refuses `--send` once `deployments/99901-raise.json` exists.

## Notes

- **R-1 (N-1, still holds):** close is open to anyone and now costs about 0.63M gas. A contract can call `close(id)` and `buy(token, …)` in one transaction, before any buyer can claim. Buyers lose nothing (they paid the same $0.001), but whoever closes trades first. The page rule (close at `end`, claim at once) is the right answer.
- **R-2 (thin pools and slippage):** the pool is 25% of the raise, so a $1,000 raise has a $250 pool. `minOut` is the only protection, and the contract has no limit on price impact.
  - 28b-2 sandwiches a $2,000 buy on a pool of about $2,500. The buyer's minimum allowed the move. The front-runner put in $2,000 and got $3,427.64 back. The fees on both legs still went to the floor.
  - On Elysium a third party can't see a transaction before it is sequenced (no public mempool), so this needs the sequencer or a careless minimum.
  - The page should take `minOut` from a fresh quote, minus a small default slippage, with a short deadline. It should warn when a trade moves the price by more than a few percent.
- **R-3 (pools elsewhere, before the close):** the token is made with CREATE from LatchRaise, so its address is known before the close: the next address for LatchRaise's nonce. In 28b-3 a stranger creates and prices a Uniswap pool for that address before the token exists, and the token then lands there. A v3 pool can even be given one-sided USDC liquidity before the token exists. This doesn't touch LatchRaise or the floor. But trackers and aggregators may list such a pool, at any price, from the first block. The page should link only LatchRaise's pool and say that others don't feed the floor (it already says the second part).
- **R-4 (the pool's USDC stays for good):** the pool's USDC is neither floor nor project share. It leaves only through sells, and nobody can withdraw it. That matches the spec ("stays there forever"). It also means `floorPrice` is a lower bound on what the token's USDC backs, not all of it.
- **R-5 (one contract, every approval):** buyers approve LatchRaise for USDC and every raise token. No path spends an approval for anyone but its owner, but the page should approve exact amounts rather than unlimited ones, so that a future mistake can't reach a wallet's whole balance.
- **R-6 (tiny trades):** because the 1% rounds up, trades of a few base units pay much more than 1% (2 base units pay 50%). The page should set a minimum trade (for example $0.01) so dust trades aren't offered.
- **R-7 (`r1-raise.sh` dry run):** the dry run also copies the Raise files into `/srv/latch`. That is harmless, since they are the checked files and nothing is sent. But the dry run changes the live folder, and a later compile there would include the Raise contracts. The header already says not to run it in the middle of the v5/v6 go-live.
- **R-8 (`poolPrice` is a spot price):** one trade moves it. Nothing in LatchRaise reads it, but nothing outside should use it as a price oracle either.

## Proofs of concept

`audits/poc/28b-raise-pool.test.mjs`, 3 of 3 passing on ops-host (`/srv/latch-raise/evm`, private hardhat chain on port 18729, started and stopped by the test):
- **28b-1:** the pool's edges.
  - **Close:** a $10k raise closes to exactly $2,500 and 2.5M tokens at $0.001.
  - **Dust:** a 1-unit buy gets 0 and is refused; a 2-unit buy pays 1 in fee; sells under 1e15 wei are refused. The 1% on 101 wei rounds up to 2.
  - **Refusals:** a zero recipient and LatchRaise as recipient (`BadTerms`), a past deadline (`Expired`), USDC or a random address as the token (`UnknownToken`), a minimum above the quote (`Slippage`) and a zero buy (`NothingToDo`).
  - **Split trades:** ten $100 buys get no more than one $1,000 buy, and the round trip loses.
- **28b-2:** three raises side by side, one of them failing.
  - **Odd amounts:** contributions in odd base units; one buyer leaves a claim unclaimed until the end.
  - **Donations:** USDC and tokens sent straight to LatchRaise.
  - **Trades:** a dump below the floor, then buying to redeem ($50 in, $63.85 out); a sandwich on a thin pool; 90 random buys, sells, redeems and project claims over three tokens; exits.
  - **Checked after every step:** k and the floor per token never drop, and the other tokens' floors and pools don't move.
  - **Checked every nine steps and at the end:** USDC and each token are held exactly.
- **28b-3 (R-3):** the next token's address is predicted from LatchRaise's nonce, a stranger creates and prices a Uniswap pool for it first, the close puts the token at that address, and LatchRaise's own pool is still at $0.001.

Run: `cp audits/poc/28b-raise-pool.test.mjs evm/test/ && cd evm && PORT=18729 node --test test/28b-raise-pool.test.mjs`
