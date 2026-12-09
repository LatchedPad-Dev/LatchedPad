// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LatchTokenV6 as LatchToken} from "./LatchTokenV6.sol";
import {LatchPadV5Base, IWHYPEQ, IERC20Q} from "./LatchPadV5Base.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

interface ILatchDropP {
    function open(address token, bytes32 root, uint256 amount) external;
    function openMigration(address token, address from, uint256 amount, address creator, uint256 window) external;
    function vaultFactory() external view returns (address);
}
interface IVaultFactoryP { function isVault(address) external view returns (bool); }
interface IPadSelf { function openPool(address token) external; }

/// @title LatchPadV6: the v6 launcher
/// @notice LatchPadV5 (below) with LatchTokenV6 and LatchDropV6, and these changes:
///         - A coin can be VAULTS_ONLY (LatchTokenV6): only Latch vaults hold it. Its payees must then be vault v2
///           addresses, so the fee seats are behind hash-based keys too, and vault v2 can collect their fees.
///         - The launcher picks a migration's window, from 90 to 365 days.
///         - Pairs: HYPE, or a Latch coin with no rule modules and no rules that could trap the curve. A vaults-only
///           coin is a pair only if it is the new LATCH (latchV6): the first vaults-only coin launched here as old
///           LATCH's migration. Its token lets the pools of its pairs and the pad's zap (LatchZapV6) hold it, so vaults
///           trade LATCH pairs directly and wallets trade them through the zap, which turns HYPE into LATCH and back.
///           A LATCH-paired coin that wallets can hold has no holder rewards and no loyalty fee (wallets can't take
///           LATCH); the zap's own LATCH sells pay no loyalty fee.
///         - buy, buyRef, buyFor, buyForRef, sell and sellRef keep v5's signatures, so vault v2's trade actions work here.
/// @notice LatchPadV5: the v5 launcher
/// @notice Everything LatchPadV3 does (bonding curve against HYPE, LATCH or a Latch coin; rule modules; sniper fee;
///         the Snowball pool opened at launch; holder rewards; buy-and-burn), plus:
///         - Stages: up to five market caps, each with its own fee and fee split (creator, holder rewards, buy-and-burn,
///           Snowball pool). The coin moves up a stage once its market cap has held the next one's mark for
///           STAGE_HOLD (10 minutes), and never back.
///         - Rules that switch on or off by stage: each rule module can start at one stage and end at a later one.
///         - Payees: the creator's part of the fee goes to up to five wallets, split by fixed shares.
///         - Referrals: a referrer named on a trade earns the coin's referral share of the creator's part.
///         - Loyalty fee: a sell within a set time of the seller's last buy pays extra, to holder rewards.
///         - Holder drop: up to 10% of the supply is set aside at launch for the holders of a chosen token (LATCH by
///           default), fixed by a snapshot (Merkle root) and claimed from LatchDrop within 30 days.
///         - Migration: a coin that's already live can move here. Up to 90% of the supply (less any holder drop) is
///           set aside in LatchDropV5 for the old coin's holders to swap into for 90 days, at a rate fixed at launch.
///           Only the old coin's own creator (its Hub steward, creator() or owner()) can launch its migration.
///         - A first pool swap at launch, so charting sites have a price from the first block.
///         Everything is fixed at launch. No owner; nothing can change after deploy.
/// @dev    The Snowball, payouts, burns and listings live in LatchPadV5Ext, run here by delegatecall (see the base).
contract LatchPadV6 is LatchPadV5Base {
    struct Rule { uint8 id; bytes params; uint8 fromStage; uint8 untilStage; }
    struct DropCfg { uint16 bps; bytes32 root; address holdersOf; uint64 snapshotBlock; }
    struct MigrateCfg { address from; uint16 bps; uint16 windowDays; } // bps 0: no migration; windowDays 90 to 365
    struct Launch {
        string name; string symbol; string uri; uint256 supply; LatchToken.Claims claims; address quote; uint256 virtualQuote;
        uint16 sniperBps; uint32 sniperSecs; Rule[] rules; Stage[] stages; Payee[] payees; Extra extra; DropCfg dropCfg;
        bytes32 pqCommit; // optional: keccak256 of the creator's ML-DSA-65 public key, for off-chain records only
        MigrateCfg migrate; // optional: set aside a share of the supply for an old coin's holders (see LatchDropV5)
    }

    /// @notice Set aside for a migration and a holder drop together: at most 90% of the supply.
    uint256 public constant MAX_MIGRATE_BPS = 9_000;

    event MigrationOpened(address indexed token, address indexed from, uint256 amount);
    event LatchV6(address indexed token);

    /// @notice A launch's post-quantum commitment (see Launch.pqCommit). Nothing on chain reads it.
    event PQCommit(address indexed token, bytes32 commit);

    address public immutable ext;
    /// @notice The router allowed to buy for any wallet and to sell for its caller (LatchZapV6 for this pad). Both
    ///         are deployed at precomputed addresses, because each names the other.
    address public immutable zap;

    /// @notice The new LATCH: set once, by the first vaults-only launch that migrates old LATCH (only old LATCH's
    ///         own creator can launch that; LatchDropV6 checks). 0 until then.
    address public latchV6;
    /// @notice The Uniswap pools of the coins paired with latchV6. LatchTokenV6 lets them hold the new LATCH.
    mapping(address => bool) public latchPairPool;

    constructor(
        address impl, uint256 launchFee_, address whype_, address latch_, address treasury_, address v1Pad_, address snowballPad_,
        address factory_, address positions_, bytes32 initCodeHash_, LatchPool memory latchPool_, address drop_,
        address[] memory ruleLibrary_, address[] memory exempt_, address ext_, address zap_
    ) LatchPadV5Base(impl, launchFee_, whype_, latch_, treasury_, v1Pad_, snowballPad_, factory_, positions_, initCodeHash_, latchPool_, drop_) {
        require(ext_.code.length > 0, "ext");
        _checkExt(LatchPadV5Base(ext_));
        for (uint256 i; i < ruleLibrary_.length; ++i) require(ruleLibrary_[i].code.length > 0, "rule");
        ruleLibrary = ruleLibrary_;
        bool hasDrop;
        for (uint256 i; i < exempt_.length; ++i) if (exempt_[i] == drop_) hasDrop = true;
        require(hasDrop, "drop must be exempt");
        _exempt = exempt_;
        ext = ext_;
        zap = zap_;
    }

    /// @dev The ext runs on this pad's storage with its OWN immutables, so they must be this pad's.
    function _checkExt(LatchPadV5Base x) private view {
        require(x.tokenImplementation() == tokenImplementation && x.launchFee() == launchFee && x.whype() == whype && x.latch() == latch
            && x.treasury() == treasury && x.v1Pad() == v1Pad && x.snowballPad() == snowballPad && x.drop() == drop, "ext settings");
        require(address(x.v3Factory()) == address(v3Factory) && address(x.positions()) == address(positions) && x.poolInitCodeHash() == poolInitCodeHash
            && address(x.latchManager()) == address(latchManager) && x.latchPoolFee() == latchPoolFee && x.latchPoolSpacing() == latchPoolSpacing
            && x.latchPoolHooks() == latchPoolHooks, "ext pools");
    }

    receive() external payable { if (msg.sender != whype) revert PayFailed(); }

    /// @dev Everything else (Snowball, payouts, burns, listings, pool callbacks) runs in LatchPadV5Ext on this storage.
    fallback() external payable {
        address e = ext;
        assembly ("memory-safe") {
            let p := mload(0x40)
            calldatacopy(p, 0, calldatasize())
            let ok := delegatecall(gas(), e, p, calldatasize(), 0, 0)
            let n := returndatasize()
            returndatacopy(p, 0, n)
            switch ok case 0 { revert(p, n) } default { return(p, n) }
        }
    }

    // ── pairs ───────────────────────────────────────────────────────────────
    function _launchedOn(address pad, address t) private view returns (bool) {
        if (pad == address(0) || pad.code.length == 0) return false;
        (bool ok, bytes memory r) = pad.staticcall(abi.encodeWithSignature("curves(address)", t));
        return ok && r.length >= 32 && abi.decode(r, (address)) != address(0);
    }

    /// @notice Whether `quote` can be a pair: WHYPE (HYPE), the new LATCH, or a Latch coin whose rules can't trap funds.
    function pairable(address quote) public view returns (bool) {
        if (quote == whype) return true;
        if (!(_launchedOn(v1Pad, quote) || _launchedOn(snowballPad, quote) || _curves[quote].creator != address(0))) return false;
        if (_curves[quote].creator != address(0) && LatchToken(quote).ruleCount() != 0) return false;
        uint32 bad = quote == latchV6 ? UNSAFE_PAIR_RULES : UNSAFE_PAIR_RULES | VAULTS_ONLY;
        return LatchToken(quote).claims().flags & bad == 0;
    }

    uint32 private constant VAULTS_ONLY = 1 << 7; // LatchTokenV6.VAULTS_ONLY

    // ── launch ──────────────────────────────────────────────────────────────
    /// @notice Launches a coin. See the contract notes for what each part of `L` sets; everything is fixed for good.
    function launch(Launch calldata L) external payable nonReentrant returns (address token) {
        if (L.supply < MIN_SUPPLY || L.supply > MAX_SUPPLY || L.virtualQuote < MIN_VIRTUAL || L.virtualQuote > MAX_VIRTUAL) revert BadAmount();
        if (msg.value != launchFee) revert BadAmount();
        if (!pairable(L.quote)) revert BadPair();
        _checkSettings(L);
        token = Clones.clone(tokenImplementation);
        _initToken(token, L);
        if (L.quote == latchV6) latchPairPool[poolFor(token, L.quote)] = true; // pairable: latchV6 is set here
        _startCurve(token, L);
        _openDrop(token, L);
        _openMigration(token, L);
        if (L.pqCommit != bytes32(0)) emit PQCommit(token, L.pqCommit);
        // Open the coin's Uniswap pool right away with the Snowball the launch fee filled, and make its first swap.
        // If that fails for any reason the launch still stands and the pot waits for the next roll.
        if (_curves[token].snowballPot > 0 && !_isLots(token)) {
            if (gasleft() < OPEN_POOL_GAS) revert LowGas();
            try IPadSelf(address(this)).openPool(token) {} catch {} // runs in LatchPadV5Ext
        }
    }

    function _checkSettings(Launch calldata L) private view {
        uint256 n = L.stages.length;
        if (n == 0 || n > MAX_STAGES || L.stages[0].mcap != 0) revert BadStages();
        // a LATCH-paired coin that wallets can hold: no holder rewards or loyalty fee, since they pay out in LATCH
        bool noRewards = L.quote == latchV6 && L.claims.flags & VAULTS_ONLY == 0;
        if (noRewards && L.extra.loyaltyBps != 0) revert BadSplit();
        for (uint256 i; i < n; ++i) {
            Stage calldata s = L.stages[i];
            if (i > 0 && s.mcap <= L.stages[i - 1].mcap) revert BadStages();
            if (s.feeBps < MIN_FEE_BPS || s.feeBps > MAX_FEE_BPS || uint256(s.creatorBps) + s.rewardsBps + s.burnBps > BPS) revert BadSplit();
            if (noRewards && s.rewardsBps != 0) revert BadSplit();
            // a LATCH pair's pool opens at a roll, so its fee must leave something over Latch's cut (review 24a N-3)
            if (L.quote == latchV6 && s.feeBps <= LATCH_BPS) revert BadSplit();
        }
        if (L.sniperBps != 0 && (L.sniperBps <= L.stages[0].feeBps || L.sniperBps > MAX_SNIPER_BPS || L.sniperSecs == 0 || L.sniperSecs > MAX_SNIPER_SECS)) revert BadSplit();
        uint256 p = L.payees.length;
        if (p == 0 || p > MAX_PAYEES) revert BadSplit();
        uint256 sum;
        for (uint256 i; i < p; ++i) {
            if (L.payees[i].to == address(0) || L.payees[i].bps == 0) revert BadSplit();
            sum += L.payees[i].bps;
        }
        if (sum != BPS) revert BadSplit();
        if (L.claims.flags & VAULTS_ONLY != 0) { // fee seats are vault v2s the factory made (a bare clone can never act: audits/24 N-6)
            IVaultFactoryP f = IVaultFactoryP(ILatchDropP(drop).vaultFactory());
            for (uint256 i; i < p; ++i) if (!f.isVault(L.payees[i].to)) revert BadSplit();
        }
        Extra calldata x = L.extra;
        if (x.refBps > BPS / 2 || x.loyaltyBps > MAX_LOYALTY_BPS || x.loyaltySecs > MAX_LOYALTY_SECS || (x.loyaltyBps == 0) != (x.loyaltySecs == 0)) revert BadSplit();
        DropCfg calldata d = L.dropCfg;
        if (d.bps > MAX_DROP_BPS || (d.bps != 0 && (d.root == bytes32(0) || d.holdersOf == address(0)))) revert BadDrop();
        MigrateCfg calldata m = L.migrate;
        if ((m.bps == 0) != (m.from == address(0)) || uint256(m.bps) + d.bps > MAX_MIGRATE_BPS) revert BadDrop();
        for (uint256 i; i < L.rules.length; ++i) {
            Rule calldata r = L.rules[i];
            if (r.fromStage >= n || (r.untilStage != 0 && (r.untilStage <= r.fromStage || r.untilStage >= n))) revert BadStages();
        }
    }

    function _initToken(address token, Launch calldata L) private {
        uint256 n = L.rules.length;
        address[] memory mods = new address[](n);
        bytes[] memory params = new bytes[](n);
        uint8[] memory ids = new uint8[](n);
        uint16[] memory windows = new uint16[](n);
        for (uint256 i; i < n; ++i) {
            if (L.rules[i].id >= ruleLibrary.length) revert BadSplit();
            mods[i] = ruleLibrary[L.rules[i].id];
            params[i] = L.rules[i].params;
            ids[i] = L.rules[i].id;
            windows[i] = (uint16(L.rules[i].fromStage) << 8) | L.rules[i].untilStage;
        }
        LatchToken(token).initialize(L.name, L.symbol, L.uri, L.supply, msg.sender, poolFor(token, L.quote), treasury, L.claims, mods, params, windows, _exempt);
        emit RulesSet(token, ids, windows);
    }

    function _startCurve(address token, Launch calldata L) private {
        Curve storage c = _curves[token];
        c.creator = msg.sender;
        c.quote = L.quote;
        c.virtualQuote = L.virtualQuote;
        c.supply = L.supply;
        c.tokenReserve = L.supply - (L.supply * L.dropCfg.bps) / BPS - (L.supply * L.migrate.bps) / BPS;
        c.created = uint64(block.timestamp);
        c.sniperBps = L.sniperBps;
        c.sniperSecs = L.sniperSecs;
        c.stageCount = uint8(L.stages.length);
        Stage[] storage st = _stages[token];
        for (uint256 i; i < L.stages.length; ++i) st.push(L.stages[i]);
        Payee[] storage pe = _payees[token];
        for (uint256 i; i < L.payees.length; ++i) pe.push(L.payees[i]);
        extras[token] = L.extra;
        if (msg.value > 0) {
            if (L.quote == whype) { _egressNative(whype, msg.value, abi.encodeWithSelector(IWHYPEQ.deposit.selector), gasleft(), true); c.snowballPot = msg.value; }
            else if (L.quote != latch || !_seedLatch(c)) treasuryHype += msg.value;
        }
        tokens.push(token);
        emit Launched(token, msg.sender, L.quote, L.name, L.symbol, L.supply, L.virtualQuote);
        emit Configured(token, L.stages, L.payees, L.extra, L.sniperBps, L.sniperSecs);
    }

    function _openDrop(address token, Launch calldata L) private {
        DropCfg calldata d = L.dropCfg;
        if (d.bps == 0) return;
        uint256 amount = (L.supply * d.bps) / BPS;
        if (!_egressToken(token, drop, amount, true)) revert PayFailed();
        ILatchDropP(drop).open(token, d.root, amount);
        emit DropOpened(token, d.holdersOf, d.root, amount, d.snapshotBlock);
    }

    /// @dev The old coin's checks (its creator, its supply) are LatchDropV5's; it reverts the launch if they fail.
    function _openMigration(address token, Launch calldata L) private {
        MigrateCfg calldata m = L.migrate;
        if (m.bps == 0) return;
        uint256 amount = (L.supply * m.bps) / BPS;
        if (!_egressToken(token, drop, amount, true)) revert PayFailed();
        ILatchDropP(drop).openMigration(token, m.from, amount, msg.sender, uint256(m.windowDays) * 1 days);
        emit MigrationOpened(token, m.from, amount);
        if (m.from == latch && latchV6 == address(0) && L.claims.flags & VAULTS_ONLY != 0) { latchV6 = token; emit LatchV6(token); }
    }

    /// @dev Swaps the launch fee for LATCH on LATCH's Montra pool into the coin's Snowball (the pool calls back into
    ///      LatchPadV5Ext.unlockCallback). Returns false (nothing spent) if the swap fails.
    function _seedLatch(Curve storage c) private returns (bool) {
        _seeding = true;
        try latchManager.unlock{gas: SEED_GAS}(abi.encode(msg.value)) returns (bytes memory r) {
            _seeding = false;
            (uint256 spent, uint256 got) = abi.decode(r, (uint256, uint256));
            c.snowballPot += got;
            if (msg.value > spent) treasuryHype += msg.value - spent;
            return true;
        } catch {
            _seeding = false;
            return false;
        }
    }

    // ── views ───────────────────────────────────────────────────────────────
    function stagesOf(address token) external view returns (Stage[] memory) { return _stages[token]; }
    function payeesOf(address token) external view returns (Payee[] memory) { return _payees[token]; }

    /// @notice The fee right now: the sniper fee falling in a straight line to the current stage's fee, then that.
    function feeNow(address token) public view returns (uint256) {
        Curve storage c = _curves[token];
        uint256 base = _stages[token][c.stage].feeBps;
        if (c.sniperBps == 0) return base;
        uint256 el = block.timestamp - c.created;
        if (el >= c.sniperSecs || c.sniperBps <= base) return base;
        return c.sniperBps - ((uint256(c.sniperBps) - base) * el) / c.sniperSecs;
    }

    /// @notice The loyalty fee `seller` would pay on a sale of `gross` right now (0 if outside the loyalty window).
    function loyaltyFee(address token, address seller, uint256 gross) public view returns (uint256) {
        Extra storage x = extras[token];
        if (x.loyaltyBps == 0 || block.timestamp >= uint256(lastBuyAt[token][seller]) + x.loyaltySecs) return 0;
        return _ceilDiv(gross * x.loyaltyBps, BPS);
    }

    /// @return cost pair tokens into the curve, fee on top of it
    function quoteBuy(address token, uint256 tokensOut) public view returns (uint256 cost, uint256 fee) {
        Curve storage c = _known(token);
        if (tokensOut == 0 || tokensOut >= c.tokenReserve) revert BadAmount();
        uint256 v = c.virtualQuote + c.quoteReserve;
        cost = _ceilDiv(v * c.tokenReserve, c.tokenReserve - tokensOut) - v;
        fee = _ceilDiv(cost * feeNow(token), BPS);
    }

    /// @return gross pair tokens out of the curve, fee taken from it (before any loyalty fee: see loyaltyFee)
    function quoteSell(address token, uint256 tokensIn) public view returns (uint256 gross, uint256 fee) {
        Curve storage c = _known(token);
        if (tokensIn == 0) revert BadAmount();
        uint256 v = c.virtualQuote + c.quoteReserve;
        gross = v - _ceilDiv(v * c.tokenReserve, c.tokenReserve + tokensIn);
        if (gross > c.quoteReserve) gross = c.quoteReserve;
        fee = _ceilDiv(gross * feeNow(token), BPS);
    }

    function tokensForQuote(address token, uint256 quoteIn) external view returns (uint256) {
        Curve storage c = _known(token);
        uint256 cost = (quoteIn * BPS) / (BPS + feeNow(token));
        uint256 v = c.virtualQuote + c.quoteReserve;
        return c.tokenReserve - _ceilDiv(v * c.tokenReserve, v + cost);
    }

    // ── trading ─────────────────────────────────────────────────────────────
    /// @notice Buy `tokensOut` coins. HYPE pairs: send HYPE (the rest is refunded). Other pairs: approve the pad first.
    function buy(address token, uint256 tokensOut, uint256 maxIn, uint256 deadline) external payable nonReentrant {
        _buy(token, tokensOut, maxIn, deadline, msg.sender, address(0));
    }

    /// @notice A buy that names a referrer, who earns the coin's referral share of the creator's part of its fee.
    function buyRef(address token, uint256 tokensOut, uint256 maxIn, uint256 deadline, address ref) external payable nonReentrant {
        _buy(token, tokensOut, maxIn, deadline, msg.sender, ref);
    }

    /// @notice Buy for the wallet that signed the transaction, paid by the caller. Only the signer can receive, so
    ///         nobody can push coins into someone else's wallet. The pad's own Zap may name any address; LatchZap
    ///         names its own caller, so whoever calls the Zap (a wallet or a contract) receives the coins.
    function buyFor(address token, uint256 tokensOut, uint256 maxIn, address to, uint256 deadline) external payable nonReentrant {
        if (to != tx.origin && msg.sender != zap) revert BadAmount();
        _buy(token, tokensOut, maxIn, deadline, to, address(0));
    }

    function buyForRef(address token, uint256 tokensOut, uint256 maxIn, address to, uint256 deadline, address ref) external payable nonReentrant {
        if (to != tx.origin && msg.sender != zap) revert BadAmount();
        _buy(token, tokensOut, maxIn, deadline, to, ref);
    }

    function _buy(address token, uint256 tokensOut, uint256 maxIn, uint256 deadline, address to, address ref) private {
        if (block.timestamp > deadline) revert Expired();
        (uint256 cost, uint256 fee) = quoteBuy(token, tokensOut);
        uint256 total = cost + fee;
        if (total > maxIn) revert Slippage();
        Curve storage c = _curves[token];
        if (c.quote == whype && msg.value > 0) {
            if (msg.value < total) revert Slippage();
            _egressNative(whype, total, abi.encodeWithSelector(IWHYPEQ.deposit.selector), gasleft(), true);
        } else {
            if (msg.value > 0) revert BadAmount();
            _pull(c.quote, msg.sender, total);
        }
        c.quoteReserve += cost;
        c.tokenReserve -= tokensOut;
        c.trades += 1;
        c.volume += cost;
        c.lastTradeTime = uint64(block.timestamp);
        { // the loyalty clock: the buy time blended by amount, so a small buy barely moves it for a big holder
            uint256 held = LatchToken(token).balanceOf(to);
            lastBuyAt[token][to] = uint64((uint256(lastBuyAt[token][to]) * held + block.timestamp * tokensOut) / (held + tokensOut));
        }
        _splitFee(token, c, cost, fee, ref, to);
        if (!_egressToken(token, to, tokensOut, true)) revert PayFailed();
        emit Trade(token, to, true, tokensOut, cost, fee, priceE18(token));
        _advance(token, c);
        if (msg.value > total && !_egressNative(msg.sender, msg.value - total, "", gasleft(), false)) revert PayFailed();
    }

    /// @notice Sell coins; the pair token goes to `to` (HYPE pairs pay plain HYPE, or WHYPE if `to` can't take HYPE).
    function sell(address token, uint256 tokensIn, uint256 minOut, address to, uint256 deadline) external nonReentrant {
        _sell(token, msg.sender, tokensIn, minOut, to, deadline, address(0));
    }

    function sellRef(address token, uint256 tokensIn, uint256 minOut, address to, uint256 deadline, address ref) external nonReentrant {
        _sell(token, msg.sender, tokensIn, minOut, to, deadline, ref);
    }

    /// @notice The zap sells `seller`'s coins as if `seller` sold them (their loyalty fee, their coins). Only the zap,
    ///         and LatchZapV6 only ever names its own caller.
    function sellFor(address token, address seller, uint256 tokensIn, uint256 minOut, address to, uint256 deadline, address ref) external nonReentrant {
        if (msg.sender != zap) revert BadAmount();
        _sell(token, seller, tokensIn, minOut, to, deadline, ref);
    }

    function _sell(address token, address seller, uint256 tokensIn, uint256 minOut, address to, uint256 deadline, address ref) private {
        if (block.timestamp > deadline) revert Expired();
        if (to == address(0)) revert ZeroAddress();
        (uint256 gross, uint256 fee) = quoteSell(token, tokensIn);
        uint256 loyal = seller == zap ? 0 : loyaltyFee(token, seller, gross); // the zap sells only LATCH it got this transaction
        if (fee + loyal > gross) loyal = gross - fee;
        uint256 net = gross - fee - loyal;
        if (net < minOut) revert Slippage();
        Curve storage c = _curves[token];
        c.quoteReserve -= gross;
        c.tokenReserve += tokensIn;
        c.trades += 1;
        c.volume += gross;
        c.lastTradeTime = uint64(block.timestamp);
        c.rewardPot += loyal;
        _splitFee(token, c, gross, fee, ref, seller);
        LatchToken(token).padPull(seller, tokensIn);
        emit Trade(token, seller, false, tokensIn, gross, fee + loyal, priceE18(token));
        _advance(token, c); // a sell below the next stage's mark stops its clock
        _send(c.quote, to, net, false);
    }

    function _pull(address quote, address from, uint256 amount) private {
        uint256 b = IERC20Q(quote).balanceOf(address(this));
        if (!IERC20Q(quote).transferFrom(from, address(this), amount)) revert PayFailed();
        if (IERC20Q(quote).balanceOf(address(this)) != b + amount) revert BadPair(); // taxed tokens can't be pairs
    }

    function _splitFee(address token, Curve storage c, uint256 volume, uint256 fee, address ref, address trader) private {
        Stage storage s = _stages[token][c.stage];
        // a sniper fee's premium over the stage's fee buys the coin back and burns it (the creator doesn't get it)
        uint256 base = _ceilDiv(volume * s.feeBps, BPS);
        if (fee > base) { c.burnPot += fee - base; fee = base; }
        uint256 cut = (volume * LATCH_BPS) / BPS;
        if (cut > fee) cut = fee;
        address quote = c.quote;
        treasuryOwed[quote] += cut;
        uint256 rest = fee - cut;
        uint256 toCreator = (rest * s.creatorBps) / BPS;
        uint256 toRewards = (rest * s.rewardsBps) / BPS;
        uint256 toBurn = (rest * s.burnBps) / BPS;
        c.rewardPot += toRewards;
        c.burnPot += toBurn;
        c.snowballPot += rest - toCreator - toRewards - toBurn;
        if (toCreator == 0) return;
        uint16 refBps = extras[token].refBps;
        if (ref != address(0) && ref != trader && refBps != 0) {
            uint256 r = (toCreator * refBps) / BPS;
            creatorOwed[ref][quote] += r;
            toCreator -= r;
            emit Referred(token, ref, trader, r);
        }
        Payee[] storage p = _payees[token];
        uint256 n = p.length;
        uint256 left = toCreator;
        for (uint256 i; i + 1 < n; ++i) {
            uint256 a = (toCreator * p[i].bps) / BPS;
            creatorOwed[p[i].to][quote] += a;
            left -= a;
        }
        creatorOwed[p[n - 1].to][quote] += left;
    }

    // ── fees ────────────────────────────────────────────────────────────────
    /// @notice Pays the caller's fees in `quote` (as a payee or a referrer, across all coins) to `to`.
    function claimCreatorFees(address quote, address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 amt = creatorOwed[msg.sender][quote];
        if (amt == 0) revert NothingToPay();
        creatorOwed[msg.sender][quote] = 0;
        _send(quote, to, amt, false);
        emit CreatorPaid(msg.sender, quote, to, amt);
    }
}
