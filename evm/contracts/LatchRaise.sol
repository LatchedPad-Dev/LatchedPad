// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {LatchRaiseToken} from "./LatchRaiseToken.sol";

interface IV3FactoryR {
    function getPool(address a, address b, uint24 fee) external view returns (address);
    function createPool(address a, address b, uint24 fee) external returns (address);
}

interface IV3PoolR {
    function initialize(uint160 sqrtPriceX96) external;
}

interface IPositionsR {
    struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }
    struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }
    function mint(MintParams calldata p) external payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    function collect(CollectParams calldata p) external payable returns (uint256 amount0, uint256 amount1);
}

/// @title LatchRaise: presales in USDC with a pool and a floor
/// @notice Anyone can open a raise. Buyers pay USDC at a fixed $0.001 a token while the sale is open. If the raise
///         reaches its minimum, anyone can close it, and closing does everything at once:
///         - creates the token: a fixed supply with no owner (LatchRaiseToken);
///         - splits the USDC raised: 50% to the token's floor, 25% to a token/USDC Uniswap v3 pool (1% fee tier,
///           full range, priced at $0.001), and 25% to the project, released evenly over 90 days;
///         - the pool position stays in this contract for good. Its trading fees can be collected by anyone: the
///           USDC goes into the floor and the tokens are burned.
///         Buyers then claim their tokens. If the minimum isn't reached, every buyer can take their USDC back.
///
///         The floor: any holder can redeem tokens at any time for their share of the floor, which is the floor's USDC
///         times the tokens redeemed divided by the token's supply, less a 3% fee that stays in the floor. Redeemed
///         tokens are burned. The supply counts every token that exists (in wallets, in the pool and not yet claimed),
///         so the floor can always pay every redeem, and each redeem and each fee collection raises the floor per token.
///
///         This contract has no owner and no admin. Nothing in it can be changed after deployment.
contract LatchRaise is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ── fixed terms ─────────────────────────────────────────────────────────
    uint256 public constant TOKENS_PER_USDC = 1e15; // token base units per USDC base unit: $0.001 a token (18 vs 6 decimals)
    uint256 public constant BPS = 10_000;
    uint256 public constant FLOOR_BPS = 5_000; // half the raise funds the floor
    uint256 public constant POOL_BPS = 2_500; // a quarter goes into the pool; the project gets the rest
    uint256 public constant REDEEM_FEE_BPS = 300; // 3% of each redeem stays in the floor
    uint256 public constant RELEASE = 90 days; // the project's share is released evenly over this
    uint24 public constant POOL_FEE = 10_000; // 1% on every trade
    int24 public constant TICK_LOWER = -887_200; // full range at the 1% tier's tick spacing (200)
    int24 public constant TICK_UPPER = 887_200;
    uint256 public constant MIN_RAISE = 1_000e6; // a minimum of at least $1,000
    uint256 public constant MAX_RAISE = 1_000_000_000e6; // a maximum of at most $1B
    uint256 public constant MIN_DURATION = 1 hours;
    uint256 public constant MAX_DURATION = 14 days;
    uint256 public constant MAX_START_DELAY = 30 days;
    uint256 public constant CLOSE_GRACE = 30 days; // a raise that reached its minimum but wasn't closed by then refunds instead

    uint8 public constant OPEN = 1;
    uint8 public constant CLOSED = 2;
    uint8 public constant FAILED = 3;

    IERC20 public immutable usdc;
    IV3FactoryR public immutable v3Factory;
    IPositionsR public immutable positions;

    struct Raise {
        string name;
        string symbol;
        address project; // receives the project's share
        address token; // set at close
        uint64 start;
        uint64 end; // brought forward to the moment the maximum is reached
        uint64 closedAt;
        uint8 state;
        uint128 softCap; // the minimum to close, in USDC base units
        uint128 hardCap; // the most the sale takes
        uint128 walletCap; // the most one wallet can put in; 0 for no limit
        uint128 raised;
        uint128 projectTotal;
        uint128 projectPaid;
        uint256 positionId; // the Uniswap v3 position this contract holds for the token's pool
    }

    uint256 public count; // raises are numbered from 1
    mapping(uint256 => Raise) public raises;
    mapping(uint256 => mapping(address => uint256)) public contributed; // USDC each wallet put in, until claimed or refunded
    mapping(address => uint256) public floorOf; // USDC in each token's floor
    mapping(address => uint256) public raiseOf; // token => raise id

    event Created(uint256 indexed id, address indexed project, string name, string symbol, uint256 softCap, uint256 hardCap, uint256 walletCap, uint256 start, uint256 end);
    event Contributed(uint256 indexed id, address indexed buyer, uint256 amount);
    event Closed(uint256 indexed id, address indexed token, address pool, uint256 raised, uint256 toFloor, uint256 toPool, uint256 toProject, uint256 supply);
    event Claimed(uint256 indexed id, address indexed buyer, uint256 tokens);
    event Refunded(uint256 indexed id, address indexed buyer, uint256 amount);
    event ProjectPaid(uint256 indexed id, address indexed to, uint256 amount);
    event ProjectMoved(uint256 indexed id, address indexed from, address indexed to);
    event FeesCollected(uint256 indexed id, address indexed token, uint256 usdcToFloor, uint256 tokensBurned);
    event Redeemed(address indexed token, address indexed holder, uint256 tokens, uint256 paid, uint256 feeKept);

    error BadTerms();
    error NotOpen();
    error NotClosed();
    error TooEarly();
    error TooLate();
    error BelowMinimum();
    error NothingToDo();
    error NotProject();
    error UnknownToken();
    error Slippage();
    error PoolTaken();
    error BadTransfer();
    error NotPositions();

    constructor(address usdc_, address v3Factory_, address positions_) {
        if (usdc_ == address(0) || v3Factory_ == address(0) || positions_ == address(0)) revert BadTerms();
        usdc = IERC20(usdc_);
        v3Factory = IV3FactoryR(v3Factory_);
        positions = IPositionsR(positions_);
    }

    // ── the sale ────────────────────────────────────────────────────────────
    /// @notice Opens a raise. `start` 0 means now. Amounts are in USDC base units (6 decimals).
    function create(string calldata name, string calldata symbol, uint128 softCap, uint128 hardCap, uint128 walletCap, uint64 start, uint64 duration, address project)
        external
        returns (uint256 id)
    {
        if (start == 0) start = uint64(block.timestamp);
        uint256 nl = bytes(name).length;
        uint256 sl = bytes(symbol).length;
        if (
            project == address(0) || nl == 0 || nl > 32 || sl == 0 || sl > 12 || softCap < MIN_RAISE || hardCap < softCap || hardCap > MAX_RAISE
                || start < block.timestamp || start > block.timestamp + MAX_START_DELAY || duration < MIN_DURATION || duration > MAX_DURATION
        ) revert BadTerms();
        id = ++count;
        Raise storage r = raises[id];
        r.name = name;
        r.symbol = symbol;
        r.project = project;
        r.start = start;
        r.end = start + duration;
        r.state = OPEN;
        r.softCap = softCap;
        r.hardCap = hardCap;
        r.walletCap = walletCap;
        emit Created(id, project, name, symbol, softCap, hardCap, walletCap, start, r.end);
    }

    /// @notice Puts up to `amount` USDC into raise `id` (approve this contract first). Takes less if the raise or the
    ///         wallet has less room left, and returns what it took. Reaching the maximum ends the sale at once.
    function contribute(uint256 id, uint256 amount) external nonReentrant returns (uint256 taken) {
        Raise storage r = raises[id];
        if (r.state != OPEN || block.timestamp < r.start || block.timestamp >= r.end) revert NotOpen();
        uint256 room = r.hardCap - r.raised;
        uint256 mine = contributed[id][msg.sender];
        if (r.walletCap != 0) room = Math.min(room, r.walletCap > mine ? r.walletCap - mine : 0);
        taken = Math.min(amount, room);
        if (taken == 0) revert NothingToDo();
        uint256 before = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(msg.sender, address(this), taken);
        if (usdc.balanceOf(address(this)) - before != taken) revert BadTransfer();
        r.raised += uint128(taken);
        contributed[id][msg.sender] = mine + taken;
        if (r.raised == r.hardCap) r.end = uint64(block.timestamp);
        emit Contributed(id, msg.sender, taken);
    }

    /// @notice Closes raise `id` once its sale has ended with at least its minimum: creates the token, seeds the pool
    ///         and the floor, and starts the project's release. Anyone can call it. `salt` picks the token's address;
    ///         if someone has already made a pool at that address, call again with another salt.
    function close(uint256 id, bytes32 salt) external nonReentrant returns (address token) {
        Raise storage r = raises[id];
        if (r.state != OPEN) revert NotOpen();
        if (block.timestamp < r.end) revert TooEarly();
        if (block.timestamp > uint256(r.end) + CLOSE_GRACE) revert TooLate();
        uint256 raised = r.raised;
        if (raised < r.softCap) revert BelowMinimum();

        uint256 toFloor = (raised * FLOOR_BPS) / BPS;
        uint256 toPool = (raised * POOL_BPS) / BPS;
        uint256 toProject = raised - toFloor - toPool;
        uint256 poolTokens = toPool * TOKENS_PER_USDC;
        uint256 supply = raised * TOKENS_PER_USDC + poolTokens;

        token = address(new LatchRaiseToken{salt: keccak256(abi.encode(id, msg.sender, salt))}(r.name, r.symbol, supply, id));
        address u = address(usdc);
        if (v3Factory.getPool(token, u, POOL_FEE) != address(0)) revert PoolTaken();
        address pool = v3Factory.createPool(token, u, POOL_FEE);
        bool tokenFirst = token < u;
        IV3PoolR(pool).initialize(_sqrtPriceX96(tokenFirst));

        IERC20(token).forceApprove(address(positions), poolTokens);
        usdc.forceApprove(address(positions), toPool);
        (uint256 id721,, uint256 a0, uint256 a1) = positions.mint(
            IPositionsR.MintParams(tokenFirst ? token : u, tokenFirst ? u : token, POOL_FEE, TICK_LOWER, TICK_UPPER, tokenFirst ? poolTokens : toPool, tokenFirst ? toPool : poolTokens, 0, 0, address(this), block.timestamp)
        );
        IERC20(token).forceApprove(address(positions), 0);
        usdc.forceApprove(address(positions), 0);
        (uint256 usedTokens, uint256 usedUsdc) = tokenFirst ? (a0, a1) : (a1, a0);
        if (poolTokens > usedTokens) LatchRaiseToken(token).burn(poolTokens - usedTokens); // rounding leftovers
        toFloor += toPool - usedUsdc;

        floorOf[token] = toFloor;
        raiseOf[token] = id;
        r.token = token;
        r.positionId = id721;
        r.closedAt = uint64(block.timestamp);
        r.projectTotal = uint128(toProject);
        r.state = CLOSED;
        emit Closed(id, token, pool, raised, toFloor, usedUsdc, toProject, supply);
    }

    /// @notice Sends the caller their tokens from closed raise `id`: 1,000 tokens for each USDC they put in.
    function claim(uint256 id) external nonReentrant returns (uint256 tokens) {
        Raise storage r = raises[id];
        if (r.state != CLOSED) revert NotClosed();
        uint256 amt = contributed[id][msg.sender];
        if (amt == 0) revert NothingToDo();
        contributed[id][msg.sender] = 0;
        tokens = amt * TOKENS_PER_USDC;
        IERC20(r.token).safeTransfer(msg.sender, tokens);
        emit Claimed(id, msg.sender, tokens);
    }

    /// @notice Gives the caller their USDC back from raise `id` if it ended below its minimum, or if it reached its
    ///         minimum but nobody closed it within 30 days of its end.
    function refund(uint256 id) external nonReentrant returns (uint256 amt) {
        Raise storage r = raises[id];
        if (r.state == OPEN) {
            if (block.timestamp < r.end) revert TooEarly();
            if (r.raised >= r.softCap && block.timestamp <= uint256(r.end) + CLOSE_GRACE) revert TooEarly();
            r.state = FAILED;
        } else if (r.state != FAILED) revert NotOpen();
        amt = contributed[id][msg.sender];
        if (amt == 0) revert NothingToDo();
        contributed[id][msg.sender] = 0;
        usdc.safeTransfer(msg.sender, amt);
        emit Refunded(id, msg.sender, amt);
    }

    // ── the project's share ─────────────────────────────────────────────────
    /// @notice How much of raise `id`'s project share has been released so far (paid or not).
    function released(uint256 id) public view returns (uint256) {
        Raise storage r = raises[id];
        if (r.state != CLOSED) return 0;
        uint256 t = block.timestamp - r.closedAt;
        return t >= RELEASE ? r.projectTotal : (uint256(r.projectTotal) * t) / RELEASE;
    }

    /// @notice Pays the project what has been released and not yet paid. Only the project's address can call it.
    function claimProject(uint256 id) external nonReentrant returns (uint256 amt) {
        Raise storage r = raises[id];
        if (msg.sender != r.project) revert NotProject();
        amt = released(id) - r.projectPaid;
        if (amt == 0) revert NothingToDo();
        r.projectPaid += uint128(amt);
        usdc.safeTransfer(msg.sender, amt);
        emit ProjectPaid(id, msg.sender, amt);
    }

    /// @notice Moves raise `id`'s project share to a new address. Only the current project address can call it.
    function moveProject(uint256 id, address to) external {
        Raise storage r = raises[id];
        if (msg.sender != r.project) revert NotProject();
        if (to == address(0)) revert BadTerms();
        r.project = to;
        emit ProjectMoved(id, msg.sender, to);
    }

    // ── the floor ───────────────────────────────────────────────────────────
    /// @notice Collects closed raise `id`'s pool fees: the USDC goes into the floor and the tokens are burned.
    ///         Anyone can call it.
    function collect(uint256 id) external nonReentrant returns (uint256 toFloor, uint256 burned) {
        Raise storage r = raises[id];
        if (r.state != CLOSED) revert NotClosed();
        address token = r.token;
        (uint256 a0, uint256 a1) = positions.collect(IPositionsR.CollectParams(r.positionId, address(this), type(uint128).max, type(uint128).max));
        (burned, toFloor) = token < address(usdc) ? (a0, a1) : (a1, a0);
        if (burned > 0) LatchRaiseToken(token).burn(burned);
        floorOf[token] += toFloor;
        emit FeesCollected(id, token, toFloor, burned);
    }

    /// @notice USDC (base units) the floor holds per whole token.
    function floorPrice(address token) external view returns (uint256) {
        if (raiseOf[token] == 0) revert UnknownToken();
        return Math.mulDiv(floorOf[token], 1e18, IERC20(token).totalSupply());
    }

    /// @notice USDC a redeem of `amount` tokens pays now, after the 3% fee.
    function redeemQuote(address token, uint256 amount) public view returns (uint256) {
        if (raiseOf[token] == 0) revert UnknownToken();
        return Math.mulDiv(floorOf[token], amount * (BPS - REDEEM_FEE_BPS), IERC20(token).totalSupply() * BPS);
    }

    /// @notice Redeems `amount` tokens for their share of the floor, less 3%, paid in USDC. The tokens are burned.
    ///         Approve this contract for the tokens first.
    function redeem(address token, uint256 amount, uint256 minOut) external nonReentrant returns (uint256 out) {
        if (amount == 0) revert NothingToDo();
        out = redeemQuote(token, amount);
        if (out == 0 || out < minOut) revert Slippage();
        uint256 full = Math.mulDiv(floorOf[token], amount, IERC20(token).totalSupply());
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        LatchRaiseToken(token).burn(amount);
        floorOf[token] -= out;
        usdc.safeTransfer(msg.sender, out);
        emit Redeemed(token, msg.sender, amount, out, full - out);
    }

    // ── helpers ─────────────────────────────────────────────────────────────
    /// @dev The pool's starting price, $0.001 a token, as Uniswap's sqrt(token1 / token0) in Q64.96.
    function _sqrtPriceX96(bool tokenFirst) private pure returns (uint160) {
        return uint160(tokenFirst ? Math.sqrt((uint256(1) << 192) / TOKENS_PER_USDC) : Math.sqrt(TOKENS_PER_USDC << 192));
    }

    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        if (msg.sender != address(positions)) revert NotPositions();
        return this.onERC721Received.selector;
    }
}
