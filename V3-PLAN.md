# Latch v3 · plan (2026-12-02, revised)

v3 has two parts:

1. **The Latch Hub.** Every post-launch feature, for **any token on Elysium**: coins launched on Latch v3, coins already launched on Latch v1/v2 (TEST, TEST2), and tokens launched elsewhere (LATCH on Montra, or any ERC-20). A token is **imported** with one transaction, and then its holders get locks, the marketplace, the floor, loans, buybacks and alliances.
2. **The v3 launcher.** It gives launches hookedpad-level customization through a **rule library**: every rule is its own small module, and a coin picks its modules at launch. It deploys beside the live pads; nothing already launched changes.

The operator runs every mainnet command; nothing is broadcast without his go-ahead.

---

## Part 1 · The Latch Hub (imports and post-launch features)

### Importing a token
- **`import(token, pool)`** can be called by anyone, once per token. It records the token and its main DEX pool, which can be Uniswap v3 or a Montra/Uniswap v4 pool and must be checked on chain to actually hold the token. The import creates the token's vault.
- **Steward:** the token's verified creator, meaning the creator recorded by a Latch pad, or the token's `owner()` if it has one. The steward is needed only for alliance agreements. Everything else works without one, so imports can't be squatted.
- **Funding.** Coins launched on v3 fund their vault automatically from fee buckets. Imported tokens are funded by **deposits**: anyone (usually the creator, sending creator fees, as the operator does for LATCH) sends HYPE and picks the split:
  - **holder rewards**: paid to locked positions;
  - **buyback and burn**: paced buys from the token's pool;
  - **floor**;
  - **alliance pot**.

  A v1/v2 creator can send their claimed creator fees straight in.

### Features (the same for imported and v3 tokens)

**Locks: lock & earn**
- Lock 7 days to 1 year, and get an NFT for the position.
- The vault's holder rewards are paid to locks, with no 1% minimum, weighted **1x at 7 days rising to 2x at 1 year**.

**Locked Position Marketplace**
- Buy and sell lock NFTs at a fixed price or in a falling-price auction. The lock, its end date, unclaimed rewards and any loan carry over to the buyer.
- 1% fee: half goes to that token's holder rewards, half to the Latch treasury.

**Rising Floor**
- The floor treasury pays **floor ÷ circulating supply** per token on redemption. Circulating supply excludes the burn address, the DEX pool and the curve.
- Redeemed tokens are burned: sent to the dead address if the token can't burn itself.
- Fees and deposits only ever raise the floor.

**Lending (hybrid) against a lock**
- **Floor tranche:** up to 50% of the lock's floor value, lent from the floor treasury. It can never be liquidated; if it's unpaid at unlock, just enough tokens are redeemed into the floor to clear it.
- **Lender tranche:** up to 30% of the value above the floor, lent from a HYPE **lender pool** where depositors earn interest.
  - Price is the lowest of the last 6 hourly pool snapshots.
  - Liquidation sells the lock at auction on the marketplace.
  - Per-token cap: at most 20% of the lender pool.
- **Repaid through earned fees:** a lock's rewards automatically repay its loan.

**Buybacks** work like the LATCH buyback wallet: paced buys from the token's own pool. The buyer chooses at deposit what happens to the bought tokens: burned, or added to holder rewards.

**Token Alliances**
- Stewards of 2–5 tokens sign an agreement on chain. Their alliance pots form one **shared treasury** that buys back every member token hourly, then burns or holds the tokens as agreed.
- A member can leave after 30 days.
- An imported token and a v3 coin can be allied.

### What an imported token can't get
- **Transfer rules.** A token's code is fixed when it's deployed, so rules can't be added to a token launched elsewhere.
- **Fee buckets on its own trades.** Its trades don't happen on Latch, so the money comes from deposits instead.
- **The Snowball, for v4-pool tokens** (such as LATCH). Their deposits buy back and burn instead. v3-pool tokens get the Snowball.

---

## Part 2 · The v3 launcher with a rule library

### How rules work
- The coin's token calls each of its chosen **rule modules** on every transfer. A module is a small contract with fixed settings; a coin can have up to 8 of them.
- Modules and settings are fixed at launch. The only exception is the **loosen-only** option (below): any later change can only make the coin freer, never tighter, so holders can't be trapped.
- New modules can be added to the library later, for new coins. The size limit on one contract stops mattering, so the library can grow past hookedpad's.

### Coverage of hookedpad's categories

**Who can hold**

| Rule | What it does |
|---|---|
| Max per wallet | Have today |
| Rising max per wallet | Have today |
| Allowlist | Only listed wallets can hold, fixed at launch |
| Blocklist | Listed wallets can never hold, fixed at launch |
| Holder-gated | Buyers must hold X of a chosen token, such as LATCH |
| Wallets only | No contracts can hold, apart from Latch's own and the pool |
| No dust | A balance must be 0 or at least X |

**When you can sell**

| Rule | What it does |
|---|---|
| Lock-up | Have today |
| Sell cooldown | Wait N minutes after a buy |
| Holder vesting | Each buy unlocks over N days |
| Graduated sell cap | Sell at most X% of your balance per day |
| Conviction cap | The daily cap grows the longer you've held |
| Anti-dump cap | One sell can be at most X% of the pool or curve depth |

**Fair launch**

| Rule | What it does |
|---|---|
| Opens at | Have today |
| Max per transfer | Have today |
| Whole lots | Have today |
| Sniper fee | Up to 25% at launch, falling to the normal fee |
| Anti-bundle | One buy per wallet per N seconds |
| Block-zero protection | No buys for the first N seconds apart from the creator's own buy |
| Launch-window cap | A tiny max per wallet for the first N minutes |
| Sliding max per transfer | The max per transfer grows over time |
| Chapters | Supply sells in chapters, each opening at a set time |
| Creator vesting | The creator's own buy vests |

**Where it trades**

| Rule | What it does |
|---|---|
| Venue lock / DEX-only | Coins move only through the curve, the pool and Latch contracts |
| Curve-only | No Uniswap pool; the Snowball becomes burns |
| App-only | Trades only through named routers |
| Pool opens at | The DEX pool opens at a set time |
| P2P-only | Coins move between wallets and the curve, never through a pool |

**When it trades**

| Rule | What it does |
|---|---|
| Trading hours | Have today, plus a time zone |
| Trading days | Have today |
| Red light, green light | Open and closed periods alternate on a fixed cycle |
| Market sessions | Several open sessions per day |

**Physics in tokens**

| Rule | What it does |
|---|---|
| Breathing cap | The max per transfer rises and falls on a cycle |
| Momentum | The max buy grows with the last hour's volume |
| Polarity | Buys and sells alternate by period |
| Gravity | The max sell shrinks as the price falls from its high |

**Who gets paid** (fee buckets, all on the launch sliders)

| Bucket | What it does |
|---|---|
| Creator | Have today |
| Holders | Have today |
| Burns | Have today |
| Snowball | Have today |
| Floor | Feeds the Rising Floor |
| Lockers | Pays locked positions |
| Alliance | Feeds the alliance pot |
| King of the Hill | The biggest buy each hour wins the hill pot |
| Last buyer | If no buy for N minutes, the last buyer wins the pot |
| Buyer rewards | The last hour's buyers share a pot, pro rata |
| Tithe | A fixed address, such as a charity or the dev wallet |
| Referrals | The site passes a referrer, who earns a share |

**Linked tokens**

| Rule | What it does |
|---|---|
| Alliances | Through the Hub |
| Reactive split | Part of the fee buys a partner coin |
| Holder-gated by partner | Must hold the partner coin to buy |

**Custom**

| Option | What it does |
|---|---|
| Loosen-only | The creator can relax rules after launch, never tighten them |
| DAO-loosen | Holders vote to relax rules |
| Custom module | A creator's own rule contract, shown as "unreviewed" on the site |

### Left out
- **Rules that need true randomness** (jackpots, plague, arcade, IQ test). Elysium has no randomness source, and anything Latch drew itself could be biased.
- **Rules that depend on other apps** (social trading, other launchpad apps).
- **AI-written hooks.** They need a backend model service. The site can later offer an "describe it" helper that picks and fills modules from the library.

---

## Contracts

| Contract | Job |
|---|---|
| LatchHub | Imports, vaults, deposits and splits, buybacks, slow-price snapshots |
| LatchLocks | Lock NFTs, boosted rewards, marketplace, loans, liquidation auctions |
| LatchFloor | Floor treasuries, redeem, floor-tranche loans |
| LatchLend | Lender pool: deposits, interest |
| LatchAlliances | Agreements, shared treasuries, hourly buybacks |
| LatchPadV3 | Curve, fee buckets (12), sniper fee, pool at launch, Snowball, burns, payouts, pot games; routes buckets to the Hub |
| LatchTokenV3 | Calls its rule modules; holder rewards list; counts Locks as a holder |
| Rule modules (~35) | One small contract per rule family |

No contract has an owner or an admin key. Nothing in the Hub holds funds it can be told to give away.

## Order of work, each phase tested and reviewed before the next

1. **Hub phase:** Hub, Locks, Marketplace, Floor, Lending and Alliances, with tests on a local chain against real Uniswap v3, and v4 for LATCH-style pools.
   - First to go live: **import TEST, TEST2 and LATCH**.
   - Their holders can lock, trade locks, redeem against the floor, borrow, and ally right away.
2. **Launcher phase:** LatchPadV3 and LatchTokenV3, plus the rule library and every v2 test carried over. Each rule gets tests: passes when it should, refuses when it should, and can't trap funds.
3. **Two internal reviews** per phase, with fixes and tests for every finding.
4. **Site:**
   - Import page.
   - Coin page panels: Locks, Market, Floor, Loans, Alliance, pots.
   - Lend page.
   - Launch page: the rule library grouped by hookedpad's categories, plus all the sliders.
5. **Runner:** buybacks, pot games, snapshots and liquidation watching.
6. **Local staging click-through** of everything, then **deploy commands for the operator** (dry run, then `--send`). Then TEST3 with a full rule set, and the three imports.
