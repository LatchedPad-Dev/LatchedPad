# 25 · Red flags from an outside read of the project

Date: 2026-12-08. Eight points raised from outside the project, each checked against the code and the chain by the
code's author (not a separate review). What was changed is in the same commit as this file.

## 1. Loan health uses an hourly spot price snapshot (confirmed, closed on the site)

`LatchHub.poke` records the pool's spot price at most once an hour, moved at most 10% from the snapshot before.
`liqPrice` is the lower median of the last six. Anyone can call `poke`, so one transaction can swap the price down,
poke and swap back, for the pool fees. Doing that each hour moves the lower median about 10% an hour after the
first few hours. Lender loans are taken at 30% of the value above the floor and liquidated at 50%, so with no floor
about seven hours of this makes a full loan liquidatable, and fewer with a floor. Floor loans can't be liquidated
(`liquidatable` returns false without lender shares).

The Hub, LatchLocks and LatchLend v1 have no owner and can't change. Done:
- The connect page takes no new lender deposits and borrows only from the floor (`app/js/pages/connect.js`,
  `app/connect.html`), and says why. Withdrawing and repaying stay open. The contracts still accept lender deposits
  sent directly; the page says lending is closed.
- Today no token's lender pool holds HYPE.

Left for a later Hub: snapshots from a time-weighted price (the Uniswap v3 pool's `observe`), or snapshots only the
runner can take, before lending opens again.

## 2. Anyone can connect a token to the Hub first and choose its pool (confirmed, warned on the site)

`importV3`/`importV4` let anyone connect any token once, with any token/WHYPE pool the factory lists (any fee
tier), so someone can connect a coin with a thin pool they opened. A token with a steward (its creator) can move to
a deeper pool a week after it was connected; a token without one keeps the pool. The site's own connect button was
already the steward's only, and the runner connects v3 and v4 coins with their launch pool as soon as it opens.

Done: the connect page says when a deeper HYPE pool exists than the one a token was connected with, how deep each
is, and whether its steward can move it. With lending closed (point 1), what a thin pool can affect is that token's
buybacks (which only buy within 3% of recent prices and about 1% impact) and its depth for the migration gate.

Left for a later Hub: only the token's creator, or its launcher, can connect it.

## 3. The buyback's holder list is submitted by the team's key (confirmed, fixed in v5)

LatchBuyback v1 takes its holder list from the runner's key. LatchBuybackV2 deploys with v5 (`deploy-v5.mjs`) and
the runbook's runner step switches to it (`g6-runner.sh <vault> --buyback-v2`, steps 6 and 16).

## 4. The first v3 launcher doesn't match the repo's source (confirmed, sources added)

The explorer's verified source of the first v3 launcher (`0x217C04C8…e736`) is the version before the second v3
launcher's changes; the v4 drop (`0x1d49cc87…2F8`) is the version before v5's; the three zaps differ in comments
only. Done: those exact sources are in `evm/deployed-src/` with a table, and `tools/check-deployed-sources.mjs`
compares every Latch contract in `evm/deployments/99901-*.json` with its verified source on the explorer.
Run on 2026-12-08: all 33 Latch contracts match a file in this repo exactly.

## 5. The signed preflight report isn't tied to the coin that launches, and its key check trusts the site (confirmed, fixed)

A signed report covered a setup (its config hash), not a coin, and the page checked it with keys the site serves.
Done:
- `tools/sign-preflight.sh <report> [note] [coin]`: given a coin address after launch, the signature covers it too.
- The preflight page checks a named coin on chain (name, symbol, a supply no larger than the setup's, and the
  launcher the setup was made for) and says "for this coin" only when that matches; a report naming no coin says it
  covers a setup, not a coin.
- The page shows the fingerprints of the keys it checks with and the command to check a report without the site
  (`node release/release.mjs verify-doc <report.json> release/pubkeys.json`, with the keys from the public repo).

Tested with throwaway keys: a report signed with a coin verifies, changing the coin breaks both signatures, and the
page shows the coin, key and no-coin rows. The case where a coin matches its setup wasn't tried on chain: no v4
coin is live yet.

## 6. Hackathon scoring can be gamed with separately funded wash volume (confirmed, rule changed)

First place counted 7-day volume, and buying and selling between wallets funded separately counted in full. Done:
first place now counts net buying, wallet by wallet: what a wallet paid for the coin minus what it got back from
selling it, only above zero, so trading back and forth adds nothing; and the panel can leave out wash trades
(`app/hackathon.html`). Posts already published name volume: the change needs a short post.

## 7. v6 and the migration are announced but not in the public repo (confirmed, needs a push)

Every commit since the last push is local. Pushing to LatchedPad-Dev is the operator's call.

## 8. One developer account, unsigned commits, no outside audit (confirmed, partly up to the operator)

Commit signing needs a signing key on the operator's machine and on GitHub. The reviews in this folder are internal (some by
a separate reviewer, none by an outside firm).
