// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {LatchDrop, ICoinD} from "./LatchDrop.sol";

/// @dev pq/contracts/v2/LatchPQVaultV2Types.sol's PolicyV2, field for field, so deploy's selector and encoding match.
struct PolicyV2 {
    uint8 alg;
    bytes16 lmsI;
    bytes32 lmsRoot;
    address owner;
    uint32 delay;
    bool startLocked;
    bool lockOnCanary;
    bool committed;
    uint128 bounty;
    bytes32[] freezeHashes;
}

interface ICoinV6 { function canHold(address a) external view returns (bool); }
interface IVaultFactoryV2D {
    function deploy(PolicyV2 calldata P) external returns (address vault);
    function vaultAddress(PolicyV2 calldata P) external view returns (address);
    function isVault(address) external view returns (bool);
}

interface IOldCoinM {
    function totalSupply() external view returns (uint256);
    function balanceOf(address) external view returns (uint256);
}

/// @dev LatchHub's Coin, field for field, so its coin() view decodes here.
struct HubCoinM {
    uint8 kind;
    address pool;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
    address steward;
    uint64 imported;
    uint64 lastBuy;
    uint64 lastSnap;
    uint8 snaps;
    uint8 snapIdx;
    uint64 lastMove;
    uint256 supplyCap;
    uint256 buybackPot;
    uint256 floor;
    uint256 floorLent;
    uint256 deposited;
    uint256 boughtHype;
    uint256 boughtTokens;
    uint256 burned;
    uint256 held;
    uint256[6] prices;
    uint256[6] depths;
}

interface IHubM {
    function coin(address token) external view returns (HubCoinM memory);
    function depthHype(address token) external view returns (uint256);
}

/// @title LatchDropV6: LatchDropV5 for v6 coins
/// @notice As LatchDropV5 (below), with four changes:
///         - The launcher picks the migration window, from 90 to 365 days.
///         - Payouts obey the new coin's VAULTS_ONLY rule: a swap or a holder-drop claim names where the coins go, and
///           is refused unless the coin lets that address hold it (LatchTokenV6.canHold). v5 let the drop pay anyone.
///         - migrateIntoNewVault makes the holder's vault v2 and swaps into it, in one transaction.
///         - claimTo lets a listed wallet take its holder-drop share into a vault.
/// @notice LatchDropV5: LatchDrop plus migrations, for v5 Latch coins
/// @notice Everything LatchDrop does (holder drops by Merkle root), plus a migration: a coin that's already live
///         anywhere on Elysium (the "old" coin) can move to a new v5 coin that has rules.
///         - At launch the new coin's pad sets aside a share of its supply here (up to 90%, less any holder drop).
///         - The old coin must have been connected to the Latch Hub for at least 7 days, with six hourly price
///           snapshots and at least 5 HYPE in its pool (the lowest of now and those six readings), and only its Hub
///           steward can launch its migration (the Hub records the coin's creator() or owner() as steward when it
///           connects; the steward can hand that on). One open migration per old coin at a time. How much of the old
///           coin the launcher's wallet held at launch is recorded, so buyers can see it: a migration hands the
///           set-aside to the old coin's holders, whoever they are.
///         - The rate is fixed at launch: the set-aside share ÷ the old coin's circulating supply at that block (its
///           total supply less what the burn address and the zero address hold). So every old coin swaps for the same
///           number of new coins, and if every old coin were swapped the set-aside would be used up exactly.
///         - For 90 days anyone holding the old coin can swap it here. The old coins go straight to the burn address.
///           The new coins are released to the wallet the holder names over 30 days, so nobody can sell the whole
///           set-aside into the new coin's curve at once; anyone can call release() for a wallet. A second swap to the
///           same wallet joins the first, finishing at the amount-weighted average of the two end times. Payouts come
///           from this contract, which v5 coins exempt from every rule, so a release works at any time under any rule
///           set; what the holder does with the new coins afterwards follows the coin's rules like any other transfer.
///         - After 90 days anyone can send what's left of the set-aside to the burn address.
///         - If the old coin's supply grows after launch, the set-aside can run out before every old coin is swapped;
///           swaps are then refused (first come, first served).
///         The old coin's pool and its HYPE stay where they are. Holders who move swap their old coins for the new
///         ones here; trading between the two prices is open to anyone.
///         No owner, no admin, nothing to change.
contract LatchDropV6 is LatchDrop {
    using SafeERC20 for IERC20;

    uint256 public constant MIN_WINDOW = 90 days;
    uint256 public constant MAX_WINDOW = 365 days;
    uint256 public constant RELEASE = 30 days; // swapped coins are released over this long
    uint256 public constant MIN_CONNECTED = 7 days; // the old coin's time on the Hub before it can migrate
    uint256 public constant MIN_DEPTH = 5 ether; // HYPE in the old coin's pool, by the Hub's depthHype
    uint256 private constant HUB_SNAPS = 6;
    address private constant DEAD_M = 0x000000000000000000000000000000000000dEaD;

    /// @notice The Latch Hub: old coins must be connected to it, and their steward there launches the migration.
    address public immutable hub;
    /// @notice The vault v2 factory, for migrateIntoNewVault.
    address public immutable vaultFactory;

    struct Migration {
        address from; // the old coin
        uint256 amount; // new coins set aside
        uint256 oldSupply; // the old coin's circulating supply at launch: the rate is amount / oldSupply
        uint256 paid; // new coins paid out
        uint256 taken; // old coins burned
        uint64 deadline;
        bool swept;
        uint256 creatorHeld; // old coins the launcher's wallet held at launch
    }
    mapping(address token => Migration) public migrations;
    /// @notice The new coin each old coin last migrated to (a new migration of it waits until that one closes).
    mapping(address from => address token) public migratedTo;

    /// @notice New coins on their way to a wallet: `left` still to release, linearly from `last` until `end`.
    struct Vest {
        uint128 left;
        uint64 last;
        uint64 end;
    }
    mapping(address token => mapping(address holder => Vest)) public vests;

    event MigrationOpened(address indexed token, address indexed from, address indexed creator, uint256 amount, uint256 oldSupply, uint256 creatorHeld, uint64 deadline);
    event Migrated(address indexed token, address indexed holder, address to, uint256 oldIn, uint256 newOut);
    event MigrationSwept(address indexed token, uint256 amount);
    event Released(address indexed token, address indexed holder, uint256 amount);

    error BadOldCoin();
    error CantMigrate(uint8 why);
    error NothingIn();
    error NotAVault();
    error BadWindow();

    /// @notice The one pad that can open drops and migrations here (audits/24 H-1). Deployed after the drop, so its
    ///         address is predicted from the deploy key's nonce and read back.
    address public immutable pad;

    /// @param hub_ the Latch Hub
    /// @param vaultFactory_ LatchPQVaultFactoryV2
    /// @param pad_ the v6 pad (not deployed yet)
    constructor(address hub_, address vaultFactory_, address pad_) {
        if (hub_.code.length == 0 || vaultFactory_.code.length == 0 || pad_ == address(0)) revert BadOldCoin();
        hub = hub_;
        vaultFactory = vaultFactory_;
        pad = pad_;
    }

    /// @notice Opens `token`'s holder drop, as LatchDrop does, but only from this drop's own pad (audits/24 H-1).
    function open(address token, bytes32 root, uint256 amount) public override {
        if (msg.sender != pad) revert NotPad();
        super.open(token, root, amount);
    }

    /// @notice Opens `token`'s migration from `from`. Only the coin's own pad can, once, in the launch, after sending
    ///         the coins here. `creator` is the launcher, who must be `from`'s Hub steward (see canMigrate).
    function openMigration(address token, address from, uint256 amount, address creator, uint256 window) external {
        if (msg.sender != pad || ICoinD(token).pad() != pad) revert NotPad(); // only the real pad (audits/24 H-1)
        Migration storage m = migrations[token];
        if (m.from != address(0)) revert AlreadyOpen();
        if (from == address(0) || from == token || from.code.length == 0) revert BadOldCoin();
        if (window < MIN_WINDOW || window > MAX_WINDOW) revert BadWindow();
        uint8 why = canMigrate(from, creator);
        if (why != 0) revert CantMigrate(why);
        migratedTo[from] = token;
        uint256 t = IOldCoinM(from).totalSupply();
        uint256 out = IOldCoinM(from).balanceOf(DEAD_M) + IOldCoinM(from).balanceOf(address(0));
        if (t <= out) revert BadOldCoin();
        Drop storage d = drops[token];
        uint256 dropLeft = d.root == bytes32(0) || d.swept ? 0 : d.amount - d.claimed;
        if (amount == 0 || ICoinD(token).balanceOf(address(this)) < amount + dropLeft) revert NotFunded();
        m.from = from;
        m.amount = amount;
        m.oldSupply = t - out;
        m.deadline = uint64(block.timestamp + window);
        m.creatorHeld = IOldCoinM(from).balanceOf(creator);
        emit MigrationOpened(token, from, creator, amount, m.oldSupply, m.creatorHeld, m.deadline);
    }

    /// @notice Whether `who` can launch a migration of `from` now. 0: yes. 1: not connected to the Hub. 2: connected
    ///         less than 7 days ago. 3: fewer than six hourly price snapshots on the Hub. 4: under 5 HYPE in its pool.
    ///         5: `who` isn't its Hub steward. 6: another migration of it is still open.
    function canMigrate(address from, address who) public view returns (uint8) {
        HubCoinM memory c = IHubM(hub).coin(from);
        if (c.kind == 0) return 1;
        if (block.timestamp < uint256(c.imported) + MIN_CONNECTED) return 2;
        if (c.snaps < HUB_SNAPS) return 3;
        if (IHubM(hub).depthHype(from) < MIN_DEPTH) return 4;
        if (who == address(0) || c.steward != who) return 5;
        address prev = migratedTo[from];
        if (prev != address(0) && block.timestamp <= migrations[prev].deadline) return 6;
        return 0;
    }

    /// @notice New coins `oldAmount` old coins would get now (assuming the old coin takes no fee on transfer).
    function quoteMigrate(address token, uint256 oldAmount) public view returns (uint256) {
        Migration storage m = migrations[token];
        if (m.from == address(0)) return 0;
        return Math.mulDiv(oldAmount, m.amount, m.oldSupply);
    }

    /// @notice New coins `holder` can be sent now.
    function releasable(address token, address holder) public view returns (uint256) {
        Vest storage v = vests[token][holder];
        if (v.left == 0) return 0;
        if (block.timestamp >= v.end) return v.left;
        return Math.mulDiv(v.left, block.timestamp - v.last, v.end - v.last);
    }

    /// @notice Sends `holder` the new coins released to it so far. Anyone can call it; the coins go to `holder`.
    function release(address token, address holder) external nonReentrant returns (uint256 amount) {
        amount = _release(token, holder);
        if (amount == 0) revert NothingIn();
    }

    /// @notice New coins still waiting to be swapped for.
    function migrationLeft(address token) external view returns (uint256) {
        Migration storage m = migrations[token];
        return m.swept ? 0 : m.amount - m.paid;
    }

    /// @notice Swaps `oldAmount` of the old coin (approve this contract first) for new coins, released to `to` over
    ///         30 days (call release() to collect). The old coins go to the burn address. What counts is the smaller
    ///         of what arrived there and what left the sender, so a coin that takes a transfer fee pays out on what's
    ///         left after the fee, and one that also sends fees to the burn address doesn't overpay. Reverts unless at
    ///         least `minOut` new coins come out.
    function migrate(address token, uint256 oldAmount, uint256 minOut, address to) external nonReentrant returns (uint256 newOut) {
        return _migrate(token, oldAmount, minOut, to);
    }

    /// @notice Makes the vault v2 for `P` if it doesn't exist yet and swaps into it, as migrate does. A vault someone
    ///         else deployed first for the same policy is the same vault, so the swap goes on (audits/24 L-3).
    function migrateIntoNewVault(address token, uint256 oldAmount, uint256 minOut, PolicyV2 calldata P) external nonReentrant returns (address vault, uint256 newOut) {
        vault = IVaultFactoryV2D(vaultFactory).vaultAddress(P);
        if (vault.code.length == 0 && IVaultFactoryV2D(vaultFactory).deploy(P) != vault) revert NotAVault();
        newOut = _migrate(token, oldAmount, minOut, vault);
    }

    function _migrate(address token, uint256 oldAmount, uint256 minOut, address to) private returns (uint256 newOut) {
        Migration storage m = migrations[token];
        if (m.from == address(0) || block.timestamp > m.deadline) revert Closed();
        if (to == address(0) || oldAmount == 0) revert NothingIn();
        if (to == address(this) || to == pad) revert NotAVault(); // coins there could never be used (audits/24 N-5)
        if (!ICoinV6(token).canHold(to)) revert NotAVault(); // checked now, so a swap can't leave coins that can never be released
        IERC20 old = IERC20(m.from);
        uint256 deadBefore = old.balanceOf(DEAD_M);
        uint256 mine = old.balanceOf(msg.sender);
        old.safeTransferFrom(msg.sender, DEAD_M, oldAmount);
        uint256 got = old.balanceOf(DEAD_M) - deadBefore;
        uint256 mineAfter = old.balanceOf(msg.sender);
        uint256 sent = mine > mineAfter ? mine - mineAfter : 0;
        if (sent < got) got = sent;
        newOut = Math.mulDiv(got, m.amount, m.oldSupply);
        if (newOut == 0 || newOut < minOut) revert NothingIn();
        if (m.paid + newOut > m.amount) revert Overdrawn();
        m.paid += newOut;
        m.taken += got;
        _release(token, to);
        Vest storage v = vests[token][to];
        uint256 left = v.left;
        uint256 endNew = block.timestamp + RELEASE;
        // join the two: finish at the amount-weighted average of the end times (left is 0 or still releasing)
        uint256 end = left == 0 ? endNew : (left * v.end + newOut * endNew) / (left + newOut);
        v.left = uint128(left + newOut);
        v.last = uint64(block.timestamp);
        v.end = uint64(end > block.timestamp ? end : block.timestamp + 1);
        emit Migrated(token, msg.sender, to, got, newOut);
    }

    /// @notice The listed `msg.sender` takes its holder-drop share of `token` into `to` (a vault, on a vaults-only coin).
    function claimTo(address token, uint256 amount, bytes32[] calldata proof, address to) external nonReentrant {
        Drop storage d = drops[token];
        if (d.root == bytes32(0) || block.timestamp > d.deadline) revert Closed();
        if (claimed[token][msg.sender]) revert AlreadyClaimed();
        if (!MerkleProof.verifyCalldata(proof, d.root, keccak256(bytes.concat(keccak256(abi.encode(msg.sender, amount)))))) revert BadProof();
        if (d.claimed + amount > d.amount) revert Overdrawn();
        if (to == address(0) || to == address(this) || to == pad || !ICoinV6(token).canHold(to)) revert NotAVault();
        claimed[token][msg.sender] = true;
        d.claimed += amount;
        if (!ICoinD(token).transfer(to, amount)) revert NotFunded();
        emit Claimed(token, msg.sender, amount);
    }

    /// @notice After the window, sends whatever wasn't swapped for to the burn address. Anyone can call it.
    function sweepMigration(address token) external nonReentrant {
        Migration storage m = migrations[token];
        if (m.from == address(0) || m.swept) revert Closed();
        if (block.timestamp <= m.deadline) revert StillOpen();
        m.swept = true;
        uint256 left = m.amount - m.paid;
        if (left > 0 && !ICoinD(token).transfer(DEAD_M, left)) revert NotFunded();
        emit MigrationSwept(token, left);
    }

    function _release(address token, address holder) private returns (uint256 amount) {
        amount = releasable(token, holder);
        if (amount == 0) return 0;
        Vest storage v = vests[token][holder];
        v.left -= uint128(amount);
        v.last = uint64(block.timestamp);
        if (!ICoinD(token).transfer(holder, amount)) revert NotFunded();
        emit Released(token, holder, amount);
    }
}
