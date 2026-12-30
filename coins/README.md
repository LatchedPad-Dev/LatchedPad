# Latched Cat, Inu, Owl and Turtle

Four coins from the Latch team, each showing a different way to set up a launch. **None has launched yet** (30 December
2026). Each coin's address goes into its file here once it is live. Until then, any coin on chain with one of these names
is a copy, not ours.

None of them has a contract of its own. Each is a launch from the live LatchPadV5 (`evm/contracts/LatchPadV5.sol`, token
`LatchTokenV5.sol`) with the settings in its file, and those settings can't be changed after launch.

| | Cat (LCAT) | Inu (LINU) | Owl (LOWL) | Turtle (LTUR) |
|---|---|---|---|---|
| Trading fee | 1% | 2% | 2%, then 1.5%, then 1% | 1% |
| To holders | 50% | 60% | 30%, then 50% | 30% |
| Buys back and burns | 0% | 0% | 0%, then 30% in the last stage | 50% |
| To the coin's locked pool | 20% | 20% | 50%, then 30%, then 0% | 0% |
| To the creator (the Latch team) | 30% | 20% | 20% | 20% |
| Rule of its own | none | 2% extra when selling within an hour of buying, paid to holders | 10-minute wait after a buy before selling or sending, until stage 2 | a wallet can sell or send at most a quarter of its coins a day |
| Stages | 1 | 1 | 3: at launch, from 50 HYPE and from 100 HYPE of market cap | 1 |

The shares are of what is left after Latch's cut, which is 0.1% of each trade.

All four also have:
- a wallet cap of 1% of the supply at launch, rising to 3% over 24 hours;
- one buy per wallet every 30 seconds (Owl drops this in its last stage);
- a fee that starts at 15% and falls to the normal one over 10 minutes;
- 10% of the supply set aside for LATCH holders to claim within 30 days, with the rest burned;
- a Latcher, the coin's AI agent, which can run payouts, burns and stage changes once its gas wallet has HYPE. It never
  trades and can't change a rule.

A wallet holding 500,000 of any one of them will be able to use LatchScan alerts.

These are team coins, and the team earns the creator's share of the fees. Their price can fall to zero.

## Files

- `cat.json`, `inu.json`, `owl.json`, `turtle.json`: the settings, and under `onChain` what the pad must hold after launch.
- `link.mjs`: turns a file into the launch page's link. The page shows every setting before a wallet signs.
- `art/`: the drawings. The pictures and details the coins point to are in `app/meta/latched-*`.
- `../ops/feature-coin.py`: writes a launched coin's address here and puts its drawing on the site.
- `../evm/test/latched-coins.fork.mjs`: launches all four through the real launch page on a private copy of Elysium, then
  compares each coin on chain with its file and tries its rules.
