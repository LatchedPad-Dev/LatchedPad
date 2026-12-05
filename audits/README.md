# Internal security reviews

Each file is one review, copied unedited from the reviewer's report. The only change is that local machine paths were replaced with `<repo>/`.

**Who ran them.** Every review was run by an AI reviewer (Claude), as an agent separate from the one that wrote the code. The reviewer was told to read the contracts, find ways to steal, lock or misaccount funds, and edit nothing. These are internal reviews. None is an audit by an outside firm.

**How they were used.** Findings were fixed in the code, and the fixes were checked again where a later file exists (04, 08, 09 and 11). Files 12, 13 and 14 have no separate re-check report. Files 15 and 16 list their fixes and their tests at its end; its PoC is in `audits/poc/`. An auditor should check each of their findings against the deployed source in `evm/contracts`.

| File | Date (UTC) | Scope | Headline |
|---|---|---|---|
| 01-v1-launcher-review | 2026-11-30 | LatchToken, LatchPad (v1) | 3 high: unbounded lock-up, creator privileges, buyback price manipulation |
| 02-v1-second-review | 2026-12-01 | LatchToken, LatchPad (v1), after fixes | no critical or high; one medium design flaw in the buyback |
| 03-snowball-review | 2026-12-02 | LatchPadSnowball, LatchTokenSnowball | 1 high, 1 low-medium, 2 low |
| 04-snowball-second-review | 2026-12-02 | Snowball, after fixes | no critical or high; fixes correct |
| 05-pair-review | 2026-12-02 | LatchPadPair, LatchTokenPair | 1 high (MAX_TX coin locks funds), 2 medium, 4 low |
| 06-hub-review-a | 2026-12-02 | LatchHub, LatchLocks, LatchLend, LatchAlliances | 2 critical, 3 high, 4 medium, 2 low |
| 07-hub-review-b | 2026-12-02 | the same contracts, second reviewer | 3 critical, 2 high; "do not deploy as-is" |
| 08-hub-re-review | 2026-12-02 | Hub contracts, after fixes | remaining issues in liquidation pricing |
| 09-hub-final-check | 2026-12-02 | Hub contracts, round-3 fixes | depth measure and pool moves; both changed after |
| 10-v3-review | 2026-12-02 | LatchRules, LatchTokenV3, LatchPadV3 | high findings in the rule modules |
| 11-v3-recheck | 2026-12-02 | v3, after fixes | 4 fixes sound; 1 new critical in `_kind`, fixed after |
| 12-v3b-pool-at-launch-review | 2026-12-02 | v3b (pool opened at launch) | GO WITH FIXES; no theft or accounting break |
| 13-latched-setup-review | 2026-12-02 | $LATCHED launch setup, zap, runner | GO WITH FIXES; no theft or lock of funds |
| 14-v4-review | 2026-12-03 | LatchPadV4, Ext, LatchDrop, LatchTokenV4 | no theft; 2 holder-drop bugs; stage manipulation |
| 15-pq-review-a | 2026-12-03 | post-quantum vault: LatchLMS, factory, vault, canary, offline signer, LatchScan vault indexer, runner forwarding | 1 high (signer journal per vault let two policies reuse a one-time key; forged EXIT in a PoC), 3 medium, 4 low; contracts sound; all fixed in signer, indexer and runner, each with a test |
| 16-pq-review-b | 2026-12-03 | the same post-quantum code, second reviewer | 2 high (released-but-unused signatures stayed valid, so a second signature on the leaf led to a forged EXIT in a PoC; alert feed flushable), 2 medium, 3 low; contracts sound; fixed with a new vault function burnLeaf and signer changes, each with a test; open items listed |
| 17-pq-burnleaf-recheck | 2026-12-04 | burnLeaf, the factory's leaf counter and the signer's journal handling, after reviews A and B | 2 high (a live signature seen in the mempool could be burned first, cancelling vetoes and EXITs: PoC drained a GUARDED vault; two signer tabs could still sign one leaf twice), 4 low; fixed: burnLeaf only after the deadline, every journal write under one lock per key, each with a test |
| 18-v5-ports-review | 2026-12-04 | v5 pad, ext, token and wallet test; the egress ports and their checker; LatchLendV2, LatchBuybackV2, drop lists | no theft or rule bypass in v5; ports refactor changed no behaviour; 1 medium (LendV2 shares stuck in a vault), 2 low (BuybackV2 sandwich, failed buy reverts), 1 low on the checker (11 missed patterns), 5 notes; all fixed, each with a test (WRITEUP 4.4, 4.6) |
| 19-v5-attack-review | 2026-12-04 | second v5 review, as an attack: v5 pad, token and wallet test, the vault's ports, LatchLendV2, LatchBuybackV2, the port checker; every finding proved by a working exploit (`poc/19-*.mjs`) | no theft or rule bypass; 1 medium (LendV2 shares sent to a vault's address before its deploy stuck), 3 low (BuybackV2 reference set in one transaction and forced skips; stage hold met while trading closed; checker passed 9 more patterns), 6 notes; all fixed, each with a test (WRITEUP 4.4, 4.6) |
