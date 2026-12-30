# Proofs for vault v2

These are symbolic proofs, made with Halmos 0.3.3 and the Yices solver. Instead of trying examples, the prover runs the
compiled contract with unknown inputs and checks every path at once.

**What they run on:** the bytecode of the vault and factory as compiled here with solc 0.8.28. `build.mjs vault --live`
compares it with what is deployed on Elysium (vault 0xcdc70BE7961255AD357700547aE3FF854c3De089, factory
0x37167ebc315D13e760cc2B51B22dde76a7781ac5): the code is identical, source hash included, apart from the values the
constructor fills in.

**Result, 2026-12-24:** all 182 proofs pass, all 63 working-call checks find a call that works, and all 30 planted bugs are
caught. No bug was found in the vault. Every failure on the way came from the model or from a property that was missing or
badly put. "Proven" here always means under the assumptions in "What is not proven".

The last full run came just before the final edit to `Steps.sol`, which added the three check_hot_input_not_a_token proofs
and one line in the swap setup. After that edit those proofs, every swap proof and the planted swap bug were run again; the
rest were not, because nothing they run had changed.

## How they work

- **Any state, one call.** A proof starts with every storage slot, balance and the time unknown, limited only by the state
  invariant in `Base._inv`. It then makes one call: any caller, any arguments, any function.
- `Birth` shows a new vault satisfies the invariant. `Steps` shows every call keeps it. Together that covers any number
  of calls in any order.
- **The outside world is free.** Tokens, pads, the locks, the Hub, pools and payees answer whatever they like, change
  their balances however they like, and can send HYPE to the vault during any call.
- **Signatures are a yes or no** the prover picks. `Signatures` shows what exactly the vault asks the verifier about.

## What is proven

| | Claim | Where |
|---|---|---|
| I1 | An action that had to wait runs only after its wait, at most 7 days late, once, and exactly as it was requested. Under COMMITTED every request waits at least 30 days, and apart from paying a bounty no call without a finished wait sends out HYPE or calls an outside contract, other than to pull money in or to unlist a lock. | `Steps` |
| I2 | The ECDSA functions work only for the owner of a vault that isn't locked and whose canary hasn't fired. Signed functions work only with a valid signature under the right key, and spend its leaf. LOCKED never goes back. A trade or a pull never names a recipient other than the vault, approvals go only to the fixed contracts and are back at zero afterwards, and the hot key can only trade. | `Steps` |
| I3 | `freeze` with a live secret works in every state, whoever calls it, and spends the secret for good. It voids every queued request. While frozen, the owner and the hot key can do nothing. The cold key can always unfreeze. | `Steps`, `Freeze` |
| I4 | A bounty claim is opened only by a freeze, its payee and amount never change, and it is settled once: paid in full to that payee on an acknowledgement or after 14 days, or returned to the reserve by a dispute within 14 days. | `Steps` |
| I5 | The vault always holds at least the bounty reserve. The reserve falls only when a bounty is paid or by BOUNTY_WITHDRAW, by exactly that amount. | `Steps` |
| I6 | The cold key changes only through a queued ROTATE that waited at least 7 days, the owner's delay, and 30 days under COMMITTED, with no freeze, veto or rotation in between. The owner can't cancel it. | `Steps` |
| Hot key | HYPE and WHYPE spent in a day never pass the daily limit, and other coins never pass their share of the balance at the first trade of the day. Trades that spend another coin cost no HYPE. A trade whose input is an address with no token behind it is refused. | `Steps` |
| Leaves | A key's counter only moves forward, so no signature is accepted twice, and one top leaf of an HSS key accepts one child key only. | `Leaf` |
| Signatures | The vault accepts a signature only for this chain, this vault, this leaf, this deadline, this kind and this exact action, and only inside its deadline. | `Signatures` |
| Birth | A vault from the real factory starts as its policy says. `init` works once and only for the factory. | `Birth` |
| Re-entry | While a call is running, or before the vault is live, every guarded function refuses. | `Birth` |
| Exit count | `exitPending()`, which the v6 pad reads, stays in step with the requests as each call adds, runs or cancels them. | `Count` |
| Access | The cold key of a vault that isn't COMMITTED can always send out all HYPE outside the reserve, frozen or locked or not. | `Freeze` |

## What is not proven

- **The signature scheme itself.** That LMS and HSS signatures can't be forged, and that the verifier implements RFC 8554
  correctly, is not proven here. The verifier is tested against the RFC's vectors.
- **Hash collisions** are assumed not to exist, for keccak256 and SHA-256.
- **The other contracts.** What the pads, locks, Hub, lender pool, Uniswap and tokens do with money sent to them on
  purpose is outside these proofs.
- **Trade prices.** A stolen hot key can still lose a day's limit to bad prices, every day until it is cleared.
- **What a valid cold-key signature does.** The cold key can do everything, at once unless the vault is COMMITTED.
- **Sizes.** Lists are proven for short lengths: EXIT with one or two tokens and one lock, two freeze hashes, two alliance
  members, 64 bytes of launch arguments. Other payloads are 192 bytes, which is as long as any of them reads.
- **Callbacks during a swap.** The model calls the swap callback back at most once.
- **The site, the signer pages and the wallet** are ordinary software with ordinary tests.
- **Two starting assumptions.** The counters are far below their limits (fewer than 2^60 queue resets, fewer than 2^200 requests), and
  when a request is made the clock isn't zero.
- **The prover.** Halmos, Yices and the Solidity compiler are trusted. `run.py` corrects one line of Halmos that made
  contracts using sha256 stop with an error, and skips a copy step in z3 that only costs time.

## Do the proofs catch bugs?

`planted.py` puts one mistake at a time into a copy of the contracts and checks that the right proof fails, naming the
right property. The reach_ functions check the opposite: that each kind of call can succeed, so no proof passes only
because nothing can happen.

The planted bugs also tested the properties themselves. The first round missed two of them. One showed that no property said
a used freeze secret must be marked used (the vault does mark it), so I3_secret_spent was added. The other was hidden by an
example with the clock at zero, which is now excluded.

## Running them

```
python -m venv venv && venv/Scripts/python -m pip install halmos==0.3.3     (in a work folder)
node build.mjs vault <node_modules> <work folder> --live
node build.mjs proofs <node_modules> <work folder>
python run.py <work folder>
python planted.py <work folder> build && python planted.py <work folder> run
```

A full run takes about two hours with five proofs at a time on a 6-core PC, and the planted bugs a few minutes more.

`<node_modules>` needs solc 0.8.28 and @openzeppelin/contracts 5.1.0, as in pq/package.json.
