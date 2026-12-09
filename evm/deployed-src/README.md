# Sources of contracts deployed from an older version of a file

Some Latch contracts on Elysium were deployed before a later change to their source file. The file in
`evm/contracts/` is the newer version, so this folder keeps the exact source each of those contracts was deployed
from, as the Elysium explorer published and verified it. Nothing here is compiled with the project.

| Folder | Contract | Address | Newer version in `evm/contracts/` |
| --- | --- | --- | --- |
| `v3-pad-0x217C04C8` | LatchPadV3, the first v3 launcher | `0x217C04C8CfFEBd4621d62B882Bac2F2354F9e736` | The second v3 launcher (`0x0595bB44…2711`) added the LATCH-pool seeding, opening the pool at launch, and `nonReentrant` on `launch` |
| `v4-drop-0x1d49cc87` | LatchDrop, the v4 drop | `0x1d49cc8757DF09D83f2Bfcc953E10F9E7290B2F8` | v5 made `open` virtual for LatchDropV5 and changed comments |
| `zap-v3` | LatchZap, all three zaps | `0x53733E5C…b3eB`, `0x7A3682eA…55A5`, `0xa98996C1…6045` | Comments only ("signer" became "caller") |

To check every Latch contract against the explorer yourself:

```
node tools/check-deployed-sources.mjs
```

It reads every address in `evm/deployments/99901-*.json`, fetches each verified source, and says where in this repo
the contract's own file is, exactly. The explorer's verification is what ties that source to the code on chain.
