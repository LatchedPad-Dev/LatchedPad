# Latchers: an AI agent for every launched coin (plan, 2026-12-09)

Status (2026-12-08): built for the v6 release, no contract changes; goes live with runbook step 11b (g12) and step 12.
The operator's choices: Latchers ship with v6 and Hub v2 comes right after; reports go to the site and LatchScan only; server-run
on web-host beside LatchScan, with the code open so a creator can run their own; free (gas only, topped up by anyone).

What was built:
- `scan/latcher.mjs`, the server half: every coin on the v4, v5 and v6 launchers. Watches stage changes, single moves of
  1% of the supply or more, the coin's vault v2 payees (queued value-moving actions, freezes, key rotations, hot keys,
  LOCKED), and Hub snapshots more than 5% from the pool's 30-minute average. Every report is signed (Ed25519 and
  ML-DSA-65, domain `latchedpad/latcher/v1`) with the coin's address in the body. For v5 and v6 coins it runs the stage
  move, holder payout, Snowball roll and buy-and-burn from the coin's own gas wallet (keccak256 of one gas seed and the
  coin), with a daily gas budget per coin; Latch's runner keeps v1 to v4. `keys`, `pubkeys`, `gas <coin>`, `--once`, `--dry`.
- LatchScan serves the reports and status at `/api/latcher/<coin>` and `/api/latchers`, and shows them on a coin's page.
- `app/js/latcher.js`, the browser half: answers nine kinds of question from the chain (can I sell or buy, rules, fee
  vaults, fees and payees, stage, pots, the last day, what the Latcher has done) and checks each report's signatures and
  coin. The coin page has the Latcher panel with a top-up for the gas wallet; the launch page says every coin gets one.
- `release/release.mjs verify-doc` checks Latcher reports offline against `release/latcher-pubkeys.json`.
- Tests: `evm/test/latcher.test.mjs` (4/4 on a private chain: keys made once, all four routines from the gas wallet,
  signed reports that fail when moved to another coin or edited, no gas, dry run). The coin page and LatchScan route
  were checked in a scripted browser against that chain: every answer, valid signatures, no page errors.
- The answering is rule-based over chain reads, so it never states anything the chain doesn't show.

## What a Latcher is

Every coin launched on LatchedPad gets its own Latcher: an AI agent that knows that one coin from its contracts and
the chain, explains it to holders, watches it, and runs its routine work on time. A Latcher holds no part of the
coin's value. Anything that moves value stays behind the coin's vault v2, signed with hash-based keys.

The post-quantum part comes from two things that already exist:
- The coin's money sits in a vault v2. Value leaves it only through actions signed by its cold hash-based key (or by
  the owner after a delay in GUARDED mode), with the canary and, if chosen, the 30-day COMMITTED notice.
- Everything a Latcher says is signed with Ed25519 and ML-DSA-65, as site releases and preflight reports are, so
  anyone can check a report came from that coin's Latcher, in the browser or with the offline command.

## What a Latcher does

### 1. Explains the coin (no key)

A panel on the coin page and in LatchScan where holders ask about the coin and get answers read from the chain:
- "Can I sell now?" and "why was my transfer refused?": from the coin's `wouldRefuse` and `wouldRefuseRule`, named
  in words (which rule, until when).
- The current stage, the next stage's market cap, the fees and who receives them.
- The rules in force now and their settings, such as the cooldown left, today's sell cap or the next red-light phase.
- The floor, the next buyback, the vault's queued actions and when each can run.
- A summary of the last day: trades, holders, burns, buybacks.

It runs in the visitor's browser from public chain data and the coin's launch settings, so it needs no server and no
key. It answers only about its own coin, from what the chain says, and says so when the chain doesn't settle a
question.

### 2. Watches the coin and reports (signed)

A watcher per coin on Latch's servers, reading every block:
- Price pushes: a Hub snapshot that moves away from the pool's 30-minute average (the attack in review 25).
- The vault: a queued value-moving action, a canary alarm, a freeze, a key rotation.
- Large holder moves, a wallet getting close to a rule's limit, a stage change, the curve graduating.
- Anything the coin's routines failed to do on time.

Each report is a small signed document (domain `latchedpad/latcher/v1`, with the coin's address in the signed body).
It shows on the coin page and in LatchScan, and the steward can have it sent to them. Posting anywhere public (X,
Telegram) is a setting the creator turns on.

### 3. Runs the coin's routines

The calls Latch's runner makes today for every coin, made by that coin's Latcher instead:
- hourly Hub price snapshots, buybacks when the pot is ready, alliance runs;
- Snowball rolls and holder-reward payouts;
- ending finished locks, and starting the auction of a loan that can be liquidated (once Hub v2 reopens lending);
- forwarding the coin's receipts into its vault.

All of these are calls anyone may make, so a Latcher needs no authority over the coin to make them. It pays gas from
its own small gas wallet, which the coin's vault tops up (a SEND_HYPE action under the vault's policy). If a Latcher's
gas key were ever taken, the loss is that wallet's gas money and nothing else. Coins stop sharing Latch's keeper key,
and Latch's own keys stop paying for other coins' upkeep.

### What a Latcher never does

It doesn't trade, hold the coin, sign vault actions, change any setting or vote. The vault v2 hot key (trading under
a daily limit) stays the owner's, separate from the Latcher.

## Where it runs

- Explaining: in the visitor's browser.
- Watching and routines: on Latch's servers, one process per coin, with its gas key on the host that runs it and the
  report signing key on the signing host (as the release keys are). The code is open source, so a creator can run their
  coin's Latcher themselves with their own keys instead; reports then carry their key.

## What it costs a coin

Gas only, at today's prices: a snapshot costs about 0.00003 HYPE, so hourly snapshots are about 0.0007 HYPE a day;
rolls, payouts and buybacks add up to about 0.01 HYPE a day for a busy coin. The launch page shows the estimate and
the creator chooses the first top-up.

## Phases

1. **Hub v2** first: time-weighted snapshot prices and creator-only connecting. Latchers watch and run the new Hub.
2. **Explaining panel**: browser only. Every v4, v5 and v6 coin gets it, including coins launched before Latchers.
3. **Signed reports**: the watcher, the report format, checking on the coin page and offline, the steward's alerts.
4. **Routines and gas wallets**: one Latcher per coin with its own gas key, topped up from the coin's vault; Latch's
   runner keeps only Latch's own duties.
5. **Launch page**: Latcher settings at launch (alerts, public posting, first top-up), and in the preflight report.

Each phase: tests, an internal review, a rehearsal on a private fork, then live.

## Decisions for the operator

1. Server-run by default with the option to run your own, or always on the creator's own computer?
2. Who pays the first gas: the creator at launch, or Latch for each coin's first month?
3. Public posting channels: X only, Telegram, or reports only on the site and LatchScan?
4. Latchers for coins already launched on v3 and v4 (explaining and watching only, since their routines run anyway)?
5. Free, or a small part of the coin's fees?

## Things to say and not to say

- Say "Latcher" and "AI agent". Describe what it does in plain words.
- Don't say it protects holders from losses or that it is "quantum-proof". Say the coin's funds sit in a vault v2
  with hash-based keys, and the Latcher's reports are signed with ML-DSA-65 and Ed25519.
- Don't name any other project or model as what it runs on.
