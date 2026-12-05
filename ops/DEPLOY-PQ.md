# Deploying the post-quantum vaults, v5 and LatchBuybackV2: the commands the operator runs

Everything below was first run on a private fork of Elysium mainnet (31337) with a throwaway key. Step 1, the canary and the vault factory, was sent to mainnet on 2026-12-05 (`pq/deployments/99901-pq.json`). The later steps have not been sent yet. The order matters: v5 needs the vault factory, and its treasury must be Latch's own vault.

Where things live on ops-host:
- `/srv/latch-pq`: the vault code, its build and `deployments/`.
- `/srv/latch-v5`: the v5 code and build, made from the committed repository with `git archive`, so it survives a reboot (`/tmp` on ops-host is cleared at every boot).
- `/srv/latch`: the live repo with the deploy key. The scripts read the key from `keys/deployer-mainnet.key` there, which `ops/with-deploy-key.sh` provides for one command. The key is encrypted since 2026-12-04: while it is unlocked the script links the unlocked copy, otherwise it asks for the unlock key.

Every deploy script does a dry run first (checks everything, sends nothing) and deploys only with `--send`. Each stops at the first mismatch and says "Nothing more sent".

## 1. Rehearse on the internal test chain (ops-host, about 10 minutes)

```
ssh ops-host
bash /srv/latch-pq/scripts/rehearse-pq.sh
cd /srv/latch-v5 && PQ_RECORD=/srv/latch-pq/deployments/31337-pq.json bash scripts/rehearse-v5.sh
RPC=http://127.0.0.1:18559 node scripts/gas-v4-v5.mjs
PQ=/srv/latch-pq/deployments/31337-pq.json V5=/srv/latch-v5/deployments/31337-v5.json RPC=http://127.0.0.1:18559 node --test scan/dropwallets.fork.mjs
```
The last two compare v5's gas with the live v4 pad (fails above 2%) and check that a v5 drop list counts the vault.
The first starts a private fork on 127.0.0.1:18559 and deploys the canary and vault factory with a throwaway key, then pays live v4 pad fees into a vault and moves them out under LMS signatures. The second makes a stand-in treasury vault, deploys v5 and BuybackV2, launches two coins and runs the buyback tests. Both end with `REHEARSAL PASSED`. The fork stays up; the first prints a site test link (use it over `ssh -L 18559:127.0.0.1:18559 ops-host`).

## 2. Mainnet: canary and vault factory (ops-host)

```
cd /srv/latch
bash ops/with-deploy-key.sh node /srv/latch-pq/scripts/deploy-pq.mjs
bash ops/with-deploy-key.sh node /srv/latch-pq/scripts/deploy-pq.mjs --send
```
It checks the canary target (hash-to-curve point, `0xC5B547b0…7490`), the live pad, Locks, Lend, Hub, Alliances and WHYPE, then deploys and reads back every setting. It saves `/srv/latch-pq/deployments/99901-pq.json` and prints the LatchScan and runner settings.

## 3. Site and signer (your PC, Git Bash, in the repo folder)

```
bash ops/apply-pq.sh
bash deploy.sh
bash release/sign-release.sh
```
`apply-pq.sh` fetches the record, writes the factory and implementation into the signer and `app/js/config.js` (with both code hashes, so the site compares the on-chain code), rebuilds the signer on ops-host and copies the files back. Then publish and sign as usual. `deploy.sh` refuses if the signer's hash differs from the manifest.

## 4. LatchScan vault pages (web-host)

Use the three values step 2 printed:
```
scp scan/market.mjs scan/vaults.mjs scan/server.mjs scan/dropwallets.mjs web-host:/srv/latchscan/
ssh web-host "for s in latchscan-markets latchscan; do mkdir -p /etc/systemd/system/\$s.service.d && printf '[Service]\nEnvironment=PQ_FACTORY=0x…\nEnvironment=PQ_CANARY=0x…\nEnvironment=PQ_START=…\n' > /etc/systemd/system/\$s.service.d/pq.conf; done && systemctl daemon-reload && systemctl restart latchscan-markets latchscan"
```
`market.mjs` and `server.mjs` differ from the running copies only by the vault wiring, which stays off until `PQ_FACTORY` is set. `server.mjs` also takes `pad: "v5"` on `/drop/snapshot`: such a list counts the factory's vaults as wallets. v4 lists are built as before and never include vaults.

## 5. Latch's own vault (D-7), then v5 and BuybackV2

Make the vault offline in the signer (`pq/dist/latch-vault-signer.html`): new 24 words, Elysium, index 0, GUARDED (D-7): an owner wallet you control (not the deploy key), a delay of 72 hours, and the canary box ticked. Copy the policy JSON from step 2 of the page into `/srv/latch-vault-policy.json` on ops-host, then:
```
cd /srv/latch
node /srv/latch-pq/scripts/make-vault.mjs /srv/latch-vault-policy.json
bash ops/with-deploy-key.sh node /srv/latch-pq/scripts/make-vault.mjs /srv/latch-vault-policy.json --send
```
Check the printed address equals the signer's. It prints `LATCH_VAULT` and `LATCH_VAULT_KEY`. Any funded key can pay for this; the key gets no power over the vault.

Then v5 and BuybackV2, with that vault as treasury:
```
bash ops/with-deploy-key.sh env TREASURY=0x<Latch's vault> PQ_RECORD=/srv/latch-pq/deployments/99901-pq.json KEY_FILE=/srv/latch/keys/deployer-mainnet.key node /srv/latch-v5/scripts/deploy-v5.mjs
bash ops/with-deploy-key.sh env TREASURY=0x<Latch's vault> PQ_RECORD=/srv/latch-pq/deployments/99901-pq.json KEY_FILE=/srv/latch/keys/deployer-mainnet.key node /srv/latch-v5/scripts/deploy-v5.mjs --send
```
It refuses unless the treasury is a vault from the factory. It saves `/srv/latch-v5/deployments/99901-v5.json`.

## 6. Runner (ops-host)

Add to the latch-runner service and restart it:
```
PQ_FACTORY=0x…  LATCH_VAULT=0x…  LATCH_VAULT_KEY=0x…
```
The runner then forwards what its sweeps bring in to Latch's vault once a day. To send buyback HYPE to BuybackV2 instead of the v1 buyback, also set `BUYBACK=<buybackV2 from 99901-v5.json>`; nothing in BuybackV2 needs a key, so anyone can run its `buy` (every 15 minutes) and `burn` (every hour). A buy needs a reference window: the first `poke` opens it, a buy may use it from 2 to 10 minutes later, and the reference is the highest price poked in it (reviews 18 and 19, L-1). The runner opens a window 2.5 minutes before each buy is due and pokes once in any window someone else opened, so a low price poked inside one transaction is overruled.

## 7. Site and LatchScan for v5

On your PC, from the repo folder in Git Bash (it reads the record on ops-host, checks every address on chain, and edits `app/js/config.js` only):
```
bash ops/apply-v5.sh
```
LatchScan indexes v5 coins once it knows the pad, next to its `v4.conf` (web-host). Copy the new files there first:
```
scp scan/server.mjs web-host:/srv/latchscan/ && scp scan/abi/v5-abi.js web-host:/srv/latchscan/abi/
ssh web-host "printf '[Service]\nEnvironment=V5=0x<pad from 99901-v5.json>\n' > /etc/systemd/system/latchscan.service.d/v5.conf && systemctl daemon-reload && systemctl restart latchscan"
```
Then publish the site (`bash deploy.sh`) and sign the release. New launches go to v5 from then on.

## Not deployed by these scripts
- `LatchLendV2`: the vault factory is wired to the live Lend, so switching needs a new factory. Until a vault built for LendV2 exists, LendV2 refuses to move shares into a vault (they could never be withdrawn). Its constructor takes the vault clone's code hash.
