# Hackathon entries

[`hackathon.json`](hackathon.json) is the list of every entry and winner in the [LatchedPad Hackathon](../HACKATHON.md). The hackathon page, the homepage section and the LatchScan tags on latchedpad.com are all built from this file.

## Two ways to enter

1. **Message us.** DM [@latchedpad](https://x.com/latchedpad) with your team name, your categories, and your coin's setup or your tool. We add your entry to this file.
2. **Fork the repo.** Fork [LatchedPad-Dev/LatchedPad](https://github.com/LatchedPad-Dev/LatchedPad), add your entry to `entries` in `hackathon.json`, and open a pull request. For the builder track, build your tool in the fork and put its link in `fork`.

Either way, an entry counts once it is in this file on the main branch.

## The fields

The top of the file:

| Field | What it holds |
|---|---|
| `status` | `soon`, `open` (taking entries), `judging`, `done` (winners announced), or `off` (hidden everywhere). The site moves from `soon` to `open` at the opening time and from `open` to `judging` at the closing time by itself. |
| `opens`, `closes`, `results` | Dates as `YYYY-MM-DD`, or a full time in UTC such as `2026-12-07T00:00:00Z`. A plain closing date runs to the end of that day, UTC. Blank until set. |
| `until`, `untilShort` | When `closes` is blank: what the hackathon runs until, as a phrase ("until 20 coins have launched on LatchedPad v2") and as a short label for the dates row. |
| `entries` | Every accepted entry |
| `winners` | The winners, once they are announced |

Each entry:

```json
{
  "team": "Your team or creator name",
  "x": "@yourhandle",
  "category": "rules",
  "name": "Your Coin",
  "symbol": "COIN",
  "token": "0x… (add it once the coin is live on Elysium)",
  "fork": "https://github.com/you/LatchedPad (builder track, or if you built on a fork)"
}
```

`category` is one of: `rules` (best rule design), `stages` (best stage plan), `fees` (best fee split for a community), `hub` (best use of the Hub), `drop` (best holder drop), `build` (builder track). To enter more than one category, add one entry for each.

There are 15 winners. Winners use the same fields, plus `place` (`1`, `2` or `3` for the top three; leave it out for the twelve category winners), `note` (a short reason the coin won) and `review` (a link to the published security review, or blank if the team kept it private).

Leave out anything you don't want public. Never put private keys, seed phrases or personal details in this file.
