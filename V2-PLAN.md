# LatchPad v2 · agreed spec (2026-12-01)

v2 launches every coin straight into its own Uniswap v4 pool on Elysium, run by a Latch hook. It is deployed beside v1; TEST and every v1 coin keep working as they are.

## Decisions (The operator)

| | |
|---|---|
| Market | **Pool from launch.** No bonding curve. `launch()` creates the coin and its v4 pool in one transaction; the starting liquidity is locked in the hook for good. DEX sites see the coin from its first block. |
| Pair | **Anything Latch:** HYPE, any coin launched on Latch, or Latch itself (`0x6940e31950470d61731a79bd0c9aa556b4aa8ef4`). Fees arrive in the pair token, and holder rewards are paid in it. |
| Fee | **Creator's choice, 0.1% to 3%** of every buy and sell, set at launch, only ever lowerable. |
| Latch's cut | **0.1% of volume**, taken from the fee, to a Latch treasury that pays for the watcher (payout gas) and expenses. |
| Holder rewards | Paid **every 30 minutes** to holders of **at least 1% of the supply held outside the pool**, who held at least that **for the whole half hour**. Dropping below at any point in a window sits you out for that window. |

## Defaults (adjustable by the creator at launch)

After Latch's 0.1%, the rest of the fee splits **30% creator · 50% holder rewards · 20% Snowball**.

- **Creator:** claimable at any time.
- **Holder rewards:** each window's pot is shared by the qualifying holders, pro rata to their balance. If nobody qualifies, it rolls into the next window.
- **Snowball:** added to the coin's locked pool liquidity at each payout, so the pool deepens with volume.

## How the rewards work on-chain

- **Threshold.** 1% of circulating supply, where circulating supply is the total minus the pool, the hook and the burn address. It is fixed for each window at the window's start.
- **Eligibility.** The token keeps a set of accounts currently at or above the threshold; at most ~100 can be, since each holds 1%. Each entry records when the account last rose above the threshold. Any transfer that drops an account below removes it for the current window.
- **Excluded:** the pool, the hook, the burn address, Latch's treasury and the creator's wallet. The creator already earns their fee share.
- **Payout.** `payout()` can be called by anyone every 30 minutes; the watcher calls it automatically. It pays each qualifying holder their share directly, pays the caller a small tip, adds the Snowball share to the pool, and opens the next window.

## Rules

The token still checks its seven rules (max per transfer, wallet cap, opens at, hours, days, lock-up, lots) inside every transfer, so they hold in the pool and in every wallet. A coin with **whole lots** can't sit in a v4 pool, since most swap amounts would be refused, so v2 either excludes lots or rounds swaps to lots; this is decided during the build.

## Shipping

1. Contracts: LatchPadV2, LatchHookV2 (Uniswap v4 hook: fees, locked liquidity, Snowball) and LatchTokenV2 (rules, rewards set, payouts).
2. Tests: the full v1 suite carried over, plus pool, fee, payout, eligibility, rollover and Snowball tests. Fork tests move to Foundry's anvil, because Hardhat's fork engine crashes on Elysium.
3. Two internal security reviews, then an **external audit** before mainnet, since the hook holds locked liquidity.
4. Site: the v2 launch flow (fee rate, pair, split); on coin pages, the pool chart, your rewards, your 1% eligibility and a Pay out button. A v1/v2 switch on the launch page.
5. Watcher: switches from opening v3 pools to calling `payout()` every 30 minutes for every v2 coin, funded by Latch's 0.1%.

Estimate: about a week to build and test, then the audit.
