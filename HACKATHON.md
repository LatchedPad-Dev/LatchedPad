# The LatchedPad Hackathon

Design a coin on LatchedPad, launch it on Elysium, and show what programmable rules can do. Or build a tool on the open-source repo.

Dates, entries and winners are kept up to date on [latchedpad.com/hackathon.html](https://latchedpad.com/hackathon.html).

## The first 20 launches

The first 20 coins launched on LatchedPad v2, counted from midnight PST on 12 December 2026 (08:00 UTC), each get the full top-three package:

- **A custom film and image card** for the coin, in the style of the LatchedPad films.
- **Two posts** from [@latchedpad](https://x.com/latchedpad), and a slot on a Spaces or stream to walk through the launch.
- **A place on the homepage** of latchedpad.com, and a hackathon tag on the coin's LatchScan page.
- **A security review** of the coin's setup, published only if the team agrees.

The hackathon stays open until the 20th of these coins launches. More perks are announced then, and the 15 judged winners below are picked and announced after it, so every entry made until then counts.

## What winners get

There are 15 winners and no cash or token prizes. 1st place is scored on market cap and volume, 2nd and 3rd are picked by a panel from all entries, and the panel then picks two winners in each of the six categories from the rest.

**The top three** (1st, 2nd and 3rd overall) each get:

- **A promotional campaign.** A custom film and image card for the coin, made in the same style as the LatchedPad trailers. Two posts about it from [@latchedpad](https://x.com/latchedpad), and a slot on a Spaces or stream to walk through the launch.
- **The top spot on the homepage.** A week at the top of latchedpad.com when results are announced, then a place in the winners row that stays up.
- **First launches on v5.** The top three launch first on LatchPadV5 once it is live, with vaults that count as holders. They use the same contracts and terms as everyone else, just earlier.
- **A security review, if they want one.** The team reviews the winner's setup, and for the builder track their code too. The report is published only if the winner agrees.

**The twelve category winners** (two in each category) each get:

- **An image card and a post.** A card for the coin in the LatchedPad style, and a post about it from [@latchedpad](https://x.com/latchedpad).
- **A place on the homepage,** in the winners row that stays up.
- **Early launches on v5,** straight after the top three.
- **A winner tag on LatchScan.**

Every entrant gets:

- **A config review before launch.** The launch page runs [preflight](https://latchedpad.com/preflight.html) on your setup before you sign: rules that clash, settings that would revert, stages set too close together. Download the report and send it to us, and we check it and return it signed with Ed25519 and ML-DSA-65.
- **A hackathon tag on LatchScan,** on the coin's page and in the lists.
- **Help testing on a private fork.** Build and test free on a private fork of Elysium with the scripts in `evm/scripts`. We'll help you get one running.

### The launch fee

The launch fee is the same for everyone, entrants and winners included. It is fixed in the launcher's contract when it is deployed, and no one, the LatchedPad team included, can change or waive it.

## Categories

| Category | What the judges look for |
|---|---|
| Best rule design | Rules that fit the coin and protect its holders, set up so a buyer can follow them. |
| Best stage plan | Market-cap stages that start tight and open up at sensible marks. |
| Best fee split for a community | Payees, holder rewards, burns, referrals and loyalty fees that build a community. |
| Best use of the Hub | Locks, the lock marketplace, the rising floor or alliances, put to good use. |
| Best holder drop | A drop to LATCH holders that brings the coin a real audience on day one. |
| Builder track | A tool built on the repo: a bot that respects the rules, a dashboard, an integration or a new rule. |

## How to enter

1. Read these rules.
2. Enter in one of two ways:
   - **Message us.** DM [@latchedpad](https://x.com/latchedpad) with your team name, your categories, and your coin's setup or your tool. We add you to the entry list.
   - **Fork the repo.** Fork this repository, add your entry to [`hackathon/hackathon.json`](hackathon/hackathon.json), and open a pull request. The fields are explained in [`hackathon/README.md`](hackathon/README.md).
3. Before you launch, download the preflight report from the launch page and send it to us (or add it to your pull request) for a signed config review, if you want one.
4. Launch on latchedpad.com between the opening and closing dates. Send us the coin's address, or add it to your entry in a pull request.

The entry list in [`hackathon/hackathon.json`](hackathon/hackathon.json) is public, and an entry counts once it is there on the main branch. The hackathon page and the LatchScan tags are built from it.

For the builder track, build your tool in a fork of this repository, or in a public repository of your own, and link it in your entry. Coin entries can link a fork too, if you changed or added something to build your launch.

## How entries are judged

### 1st place: market cap and volume

1st place goes to the coin with the highest score, where market cap and trading volume count equally:

- **Market cap** is taken at the snapshot. **Volume** is the coin's trading volume over the 7 days after its launch.
- Each coin's market cap is divided by the highest market cap among the entries, and its volume by the highest volume. The score is half of one plus half of the other.
- Trades by the creator's wallets, and trades between wallets funded from the same source, don't count toward volume.
- The snapshot is taken at a time that is not announced in advance, after every coin has had its 7 days.

Only coins launched on LatchedPad during the hackathon can take 1st place.

### 2nd, 3rd and the category winners: the panel

A panel picks 2nd and 3rd from all entries, then two winners in each category from the rest, on:

- **Design.** How well the rules, stages, fees and Hub features fit the coin, and how clearly they are explained to buyers.
- **Holder health.** Distinct holders still holding a minimum balance 7 days after launch, leaving out the creator's wallets and wallets funded from the same source.
- **Use of LatchedPad.** How much of what LatchedPad offers the coin puts to work.
- **For the builder track:** how useful the tool is, the quality of the code, and whether it is open source.

## Rules

- A coin must launch on LatchedPad on Elysium between the opening and closing dates.
- A team can enter more than one category with the same coin, and wins at most one place: a top-three place or one category.
- No wash trading, no holders made up from related wallets, and no impersonation of another project or person. Entries that do any of these are removed.
- Describe your coin honestly. Don't promise returns or price targets.
- If a category has fewer than two strong entries, its places can go to the next best entries overall.
- The judges' decision is final. The results are published with a short reason for each winner.

## About the security reviews

A review checks the setup, and any code, as it stands on the day of the review. It is not a guarantee, and it is not an endorsement of the coin or its price. Reviews are published only with the team's consent, in the same format as LatchedPad's own internal reviews: findings, severity, and what was fixed.

## About the homepage listings

Winners stay listed unless the coin is abandoned or the team acts in bad faith (for example, misleading holders). In that case the listing comes off and the reason is posted.
