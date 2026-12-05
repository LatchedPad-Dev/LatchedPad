// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LatchTokenV5 as LatchToken} from "./LatchTokenV5.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

interface IERC20Q {
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IWHYPEQ is IERC20Q {
    function deposit() external payable;
    function withdraw(uint256) external;
}

interface IV3FactoryQ { function createPool(address a, address b, uint24 fee) external returns (address); }

interface IV3PoolQ {
    function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool);
    function initialize(uint160 sqrtPriceX96) external;
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data) external returns (int256, int256);
    function liquidity() external view returns (uint128);
}

/// @dev LATCH's own Uniswap v4 pool (Montra, native HYPE / LATCH): a LATCH-paired launch swaps its HYPE launch fee
///      for LATCH here to fill the coin's Snowball.
interface IPoolManagerQ {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface IPositionManagerQ {
    struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }
    struct IncreaseLiquidityParams { uint256 tokenId; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }
    struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }
    function mint(MintParams calldata p) external payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    function increaseLiquidity(IncreaseLiquidityParams calldata p) external payable returns (uint128 liquidity, uint256 amount0, uint256 amount1);
    function collect(CollectParams calldata p) external payable returns (uint256 amount0, uint256 amount1);
}

/// @title LatchPadV5Base: the storage, settings and shared helpers of the v5 launcher
/// @notice The v4 launcher is two contracts that share one storage: LatchPadV5 (launch, trading, fees, stages) and
///         LatchPadV5Ext (the Snowball pool, holder payouts, burns and listings), which LatchPadV5 runs by
///         delegatecall for every function it doesn't have itself. Both inherit this base, so their storage lines up
///         slot for slot, and both are deployed with the same settings. LatchPadV5Ext holds nothing of its own.
abstract contract LatchPadV5Base is ReentrancyGuard {
    struct Curve {
        address creator;
        address quote; // the pair token (WHYPE for HYPE)
        uint256 virtualQuote;
        uint256 quoteReserve;
        uint256 tokenReserve;
        uint64 created;
        uint64 trades;
        uint64 lastTradeTime;
        uint64 lastRollTime;
        uint64 lastBurnTime;
        uint8 stage; // the stage the coin has reached (stages only move up)
        uint8 stageCount;
        uint16 sniperBps; // the fee at launch, falling to the stage's fee over sniperSecs (0 = no sniper fee)
        uint32 sniperSecs;
        uint256 volume;
        uint256 snowballPot;
        uint256 rewardPot;
        uint256 rewardsPaid;
        uint256 burned;
        uint256 rolled;
        uint256 spareTokens;
        uint256 spareQuote;
        uint256 positionId;
        uint256 burnPot; // pair token waiting to buy back and burn
        uint256 supply; // minted at launch (burns lower the live supply)
        uint64 crossedAt; // when the market cap was first seen at the next stage's mark (0 = not there now)
    }

    /// @notice A stage: from `mcap` (the coin's market cap in its pair token, 1e18-scaled, i.e. price x supply) the
    ///         coin's fee is `feeBps`, and after Latch's 0.1% it splits into the creator's payees, holder rewards and
    ///         buy-and-burn; the Snowball pool gets the rest. Stage 0 starts at launch (mcap 0).
    struct Stage { uint128 mcap; uint16 feeBps; uint16 creatorBps; uint16 rewardsBps; uint16 burnBps; }
    /// @notice One of up to five wallets sharing the creator's part of the fee, `bps` of it each (they sum to 100%).
    struct Payee { address to; uint16 bps; }
    /// @notice Settings beside the curve: referrals and the loyalty fee.
    ///         refBps: the share of the creator's part a buyer's or seller's referrer earns (0 = no referrals).
    ///         loyaltyBps/loyaltySecs: a sell within loyaltySecs of the seller's last buy pays loyaltyBps more, to
    ///         holder rewards.
    struct Extra { uint16 refBps; uint16 loyaltyBps; uint32 loyaltySecs; }
    struct LatchPool { address manager; uint24 fee; int24 tickSpacing; address hooks; }

    uint256 public constant BPS = 10_000;
    uint256 public constant MIN_SUPPLY = 1e18;
    uint256 public constant MAX_SUPPLY = 1e36;
    uint256 public constant MIN_FEE_BPS = 10; // 0.1%
    uint256 public constant MAX_FEE_BPS = 300; // 3%
    uint256 public constant LATCH_BPS = 10; // 0.1% of volume to the Latch treasury
    uint256 public constant MIN_VIRTUAL = 1e15;
    uint256 public constant MAX_VIRTUAL = 1e33;
    uint256 public constant ROLL_MAX_BPS = 6;
    uint256 public constant ROLL_INTERVAL = 1 hours;
    uint256 public constant TIP_BPS = 50; // 0.5% to whoever rolls or pays out
    uint256 public constant PRICE_TOLERANCE_BPS = 100;
    uint24 public constant POOL_FEE = 10_000;
    int24 public constant TICK_LOWER = -887_200;
    int24 public constant TICK_UPPER = 887_200;
    uint160 internal constant MIN_SQRT = 4_295_128_740;
    uint160 internal constant MAX_SQRT = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;
    /// @dev max per transfer, wallet cap, trading hours, weekdays, lock-up, whole lots: a quote token with any of these
    ///      would hold up the paired coin's sells and payouts, which the paired coin's own rules don't show
    uint32 internal constant UNSAFE_PAIR_RULES = 1 | 2 | 8 | 16 | 32 | 64;
    uint256 public constant MAX_SNIPER_BPS = 2_500;
    uint256 public constant MAX_SNIPER_SECS = 1 hours;
    uint256 public constant OPEN_POOL_GAS = 7_000_000;
    uint256 public constant SEED_GAS = 1_000_000;
    uint256 public constant MAX_STAGES = 5;
    uint256 public constant MAX_PAYEES = 5;
    uint256 public constant MAX_LOYALTY_BPS = 500; // +5% at most
    uint256 public constant MAX_LOYALTY_SECS = 7 days;
    uint256 public constant MAX_DROP_BPS = 1_000; // 10% of supply at most
    uint256 public constant STAGE_HOLD = 10 minutes; // how long a market cap must hold a stage's mark to reach it
    uint256 public constant CHART_SWAP = 1e9; // the launch's tiny first pool swap (wei of the pair token, or less)

    uint256 public immutable launchFee;
    address public immutable tokenImplementation;
    address public immutable whype;
    address public immutable latch;
    address public immutable treasury;
    address public immutable v1Pad;
    address public immutable snowballPad;
    IV3FactoryQ public immutable v3Factory;
    IPositionManagerQ public immutable positions;
    bytes32 public immutable poolInitCodeHash;
    IPoolManagerQ public immutable latchManager;
    uint24 public immutable latchPoolFee;
    int24 public immutable latchPoolSpacing;
    address public immutable latchPoolHooks;
    address public immutable drop; // LatchDrop: holds and pays out each coin's holder drop

    // ── storage (shared by LatchPadV5 and LatchPadV5Ext: never reorder) ─────
    mapping(address token => Curve) internal _curves;
    mapping(address token => Stage[]) internal _stages;
    mapping(address token => Payee[]) internal _payees;
    mapping(address token => Extra) public extras;
    mapping(address token => mapping(address wallet => uint64)) public lastBuyAt;
    mapping(address payee => mapping(address quote => uint256)) public creatorOwed;
    mapping(address quote => uint256) public treasuryOwed;
    uint256 public treasuryHype; // launch fees of non-HYPE pairs
    address[] public tokens;
    address internal _rollingPool;
    bool internal _seeding;
    address[] public ruleLibrary;
    address[] internal _exempt;

    event Launched(address indexed token, address indexed creator, address indexed quote, string name, string symbol, uint256 supply, uint256 virtualQuote);
    event Configured(address indexed token, Stage[] stages, Payee[] payees, Extra extra, uint16 sniperBps, uint32 sniperSecs);
    event RulesSet(address indexed token, uint8[] ids, uint16[] windows);
    event DropOpened(address indexed token, address indexed holdersOf, bytes32 root, uint256 amount, uint64 snapshotBlock);
    event StageReached(address indexed token, uint8 stage, uint256 mcap);
    event StagePending(address indexed token, uint8 stage, uint256 mcap, uint64 at);
    event Trade(address indexed token, address indexed trader, bool isBuy, uint256 tokens, uint256 quote, uint256 fee, uint256 priceAfterE18);
    event Referred(address indexed token, address indexed referrer, address indexed trader, uint256 amount);
    event Rolled(address indexed token, address indexed caller, uint256 amount, uint256 tip, uint256 tokensBought, uint256 tokensAdded, uint256 quoteAdded, uint128 liquidity);
    event ChartSwap(address indexed token, address indexed pool);
    event BoughtBack(address indexed token, address indexed caller, uint256 amount, uint256 tokensBurned, uint256 priceAfterE18);
    event PaidOut(address indexed token, address indexed caller, uint64 window, uint256 holders, uint256 paid, uint256 tip);
    event CreatorPaid(address indexed creator, address indexed quote, address to, uint256 amount);

    error UnknownToken();
    error BadAmount();
    error BadPair();
    error BadSplit();
    error BadStages();
    error BadDrop();
    error Slippage();
    error PayFailed();
    error Expired();
    error ZeroAddress();
    error TooSoon();
    error NothingToRoll();
    error NotPool();
    error LowGas();
    error NothingToPay();

    constructor(
        address impl, uint256 launchFee_, address whype_, address latch_, address treasury_, address v1Pad_, address snowballPad_,
        address factory_, address positions_, bytes32 initCodeHash_, LatchPool memory latchPool_, address drop_
    ) {
        require(latchPool_.manager.code.length > 0, "latch pool");
        require(impl != address(0) && whype_ != address(0) && latch_ != address(0) && treasury_ != address(0) && drop_ != address(0), "params");
        require(factory_ != address(0) && positions_ != address(0) && initCodeHash_ != bytes32(0), "uniswap");
        latchManager = IPoolManagerQ(latchPool_.manager);
        latchPoolFee = latchPool_.fee;
        latchPoolSpacing = latchPool_.tickSpacing;
        latchPoolHooks = latchPool_.hooks;
        tokenImplementation = impl;
        launchFee = launchFee_;
        whype = whype_;
        latch = latch_;
        treasury = treasury_;
        v1Pad = v1Pad_;
        snowballPad = snowballPad_;
        v3Factory = IV3FactoryQ(factory_);
        positions = IPositionManagerQ(positions_);
        poolInitCodeHash = initCodeHash_;
        drop = drop_;
    }

    // ── shared helpers ──────────────────────────────────────────────────────
    function poolFor(address token, address quote) public view returns (address) {
        (address t0, address t1) = token < quote ? (token, quote) : (quote, token);
        return address(uint160(uint256(keccak256(abi.encodePacked(hex"ff", address(v3Factory), keccak256(abi.encode(t0, t1, POOL_FEE)), poolInitCodeHash)))));
    }

    /// @notice Spot price in pair tokens per whole coin, scaled by 1e18.
    function priceE18(address token) public view returns (uint256) {
        Curve storage c = _curves[token];
        if (c.tokenReserve == 0) return 0;
        return ((c.virtualQuote + c.quoteReserve) * 1e18) / c.tokenReserve;
    }

    /// @notice The coin's market cap in its pair token (1e18-scaled): price x live supply (minted minus burned).
    function mcapOf(address token) public view returns (uint256) {
        Curve storage c = _curves[token];
        return Math.mulDiv(priceE18(token), c.supply - c.burned, 1e18);
    }

    /// @notice The first fields of a coin's curve: who launched it, its pair token, and the curve's reserves (the
    ///         shape older Latch routers and pads read). The whole curve is `curve`.
    function curves(address token) external view returns (address creator, address quote, uint256 virtualQuote, uint256 quoteReserve, uint256 tokenReserve) {
        Curve storage c = _curves[token];
        return (c.creator, c.quote, c.virtualQuote, c.quoteReserve, c.tokenReserve);
    }

    /// @notice A coin's whole curve: reserves, pots, counters, stage.
    function curve(address token) external view returns (Curve memory) { return _curves[token]; }

    /// @notice The stage the coin is in (stages only move up; read by the coin to switch its rules).
    function stageOf(address token) external view returns (uint8) { return _curves[token].stage; }

    function _ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) { return a == 0 ? 0 : (a - 1) / b + 1; }

    function _known(address token) internal view returns (Curve storage c) {
        c = _curves[token];
        if (c.creator == address(0)) revert UnknownToken();
    }

    function _isLots(address token) internal view returns (bool) { return LatchToken(token).claims().flags & 64 != 0; }

    /// @dev Moves the coin up one stage once its market cap has HELD the next stage's mark for STAGE_HOLD: the first
    ///      time it is seen at the mark starts the clock, any check below the mark stops it, and a check at the mark
    ///      after STAGE_HOLD moves the stage up (one stage per hold). A flash buy-and-sell can't move a stage: the sell
    ///      in the same transaction stops the clock. The last STAGE_HOLD must also be time in which the coin's own
    ///      rules let holders sell (sellsOpenSince), so a buy just before trading closes can't wait out the hold while
    ///      nobody can sell; the stage then moves after STAGE_HOLD of open trading. Runs after every trade, roll and
    ///      burn, and from advanceStage.
    function _advance(address token, Curve storage c) internal {
        uint8 s = c.stage;
        if (s + 1 >= c.stageCount) return;
        uint256 m = mcapOf(token);
        if (m < _stages[token][s + 1].mcap) {
            if (c.crossedAt != 0) c.crossedAt = 0;
            return;
        }
        if (c.crossedAt == 0) {
            c.crossedAt = uint64(block.timestamp);
            emit StagePending(token, s + 1, m, uint64(block.timestamp));
        } else if (block.timestamp >= uint256(c.crossedAt) + STAGE_HOLD && LatchToken(token).sellsOpenSince(block.timestamp - STAGE_HOLD)) {
            c.stage = s + 1;
            c.crossedAt = 0;
            emit StageReached(token, s + 1, m);
        }
    }

    function _curveBuy(Curve storage c, uint256 amount) internal returns (uint256 out) {
        uint256 v = c.virtualQuote + c.quoteReserve;
        out = c.tokenReserve - _ceilDiv(v * c.tokenReserve, v + amount);
        c.quoteReserve += amount;
        c.tokenReserve -= out;
    }

    /// @dev Pays out a pair token; HYPE pairs arrive as plain HYPE (or WHYPE if the receiver refuses HYPE).
    ///      Returns false instead of reverting when `soft` and the payment is refused.
    function _send(address quote, address to, uint256 amount, bool soft) internal returns (bool) {
        if (amount == 0) return true;
        if (quote == whype) {
            IWHYPEQ(whype).withdraw(amount);
            if (_egressNative(to, amount, "", soft ? 50_000 : gasleft(), false)) return true;
            _egressNative(whype, amount, abi.encodeWithSelector(IWHYPEQ.deposit.selector), gasleft(), true);
        }
        bool ok2 = _egressToken(quote, to, amount, false);
        if (!ok2 && !soft) revert PayFailed();
        return ok2;
    }

    // ── egress ports (plan INV-10) ──────────────────────────────────────────
    /// @dev Every direct transfer out of the pad or its ext (HYPE sent, or a token's transfer) goes through one of these
    ///      two; the pad sends no NFTs (its pool positions stay with it). Value also leaves indirectly: the position
    ///      manager pulls the coin and quote it was approved for when liquidity is added, and padBurn destroys coins.
    ///      scripts/check-ports.mjs fails on any value-moving call outside a port and on any outside call that is not
    ///      on its allowlist or pays anyone but the pad; it lists approvals, allowed calls and ledger moves for review.
    ///      With `bubble`, a reverted call
    ///      reverts here with the callee's reason (a coin's RuleRefused reaches the buyer).
    function _egressNative(address to, uint256 amount, bytes memory data, uint256 g, bool bubble) internal returns (bool ok) {
        assembly ("memory-safe") {
            ok := call(g, to, amount, add(data, 0x20), mload(data), 0, 0)
            if and(iszero(ok), bubble) { let p := mload(0x40) returndatacopy(p, 0, returndatasize()) revert(p, returndatasize()) }
        }
    }

    function _egressToken(address token, address to, uint256 amount, bool bubble) internal returns (bool ok) {
        if (token.code.length == 0) { if (bubble) revert PayFailed(); return false; } // no code: nothing would move
        (bool s, bytes memory r) = token.call(abi.encodeWithSelector(IERC20Q.transfer.selector, to, amount));
        if (!s && bubble) assembly ("memory-safe") { revert(add(r, 0x20), mload(r)) }
        ok = s && (r.length == 0 || abi.decode(r, (bool)));
    }
}
