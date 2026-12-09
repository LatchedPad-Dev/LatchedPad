// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {HubCoinM} from "../LatchDropV5.sol";

/// Test-only: a coin launched elsewhere, with an owner(), optionally a fee on every transfer (sent to address(1)),
/// and optionally a "reflection" that mints extra coins to the burn address on every transfer.
contract MockOldCoin is ERC20 {
    address public owner;
    uint256 public immutable feeBps;
    uint256 public deadBonusBps;
    constructor(address owner_, uint256 feeBps_) ERC20("Old Coin", "OLD") { owner = owner_; feeBps = feeBps_; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function setDeadBonus(uint256 bps) external { deadBonusBps = bps; }
    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0) || to == address(0)) return super._update(from, to, value);
        uint256 fee = (value * feeBps) / 10_000;
        if (fee > 0) super._update(from, address(1), fee);
        super._update(from, to, value - fee);
        if (deadBonusBps > 0) super._update(address(0), 0x000000000000000000000000000000000000dEaD, (value * deadBonusBps) / 10_000);
    }
}

/// Test-only stand-in for the Latch Hub: the parts of coin() and depthHype() LatchDropV5 reads.
contract MockStewardHub {
    mapping(address => HubCoinM) private _c;
    mapping(address => uint256) public depthHype;
    function setCoin(address token, address steward, uint64 imported, uint8 snaps, uint256 depth) external {
        HubCoinM storage c = _c[token];
        c.kind = imported == 0 ? 0 : 1;
        c.steward = steward;
        c.imported = imported;
        c.snaps = snaps;
        depthHype[token] = depth;
    }
    function setSteward(address token, address s) external { _c[token].steward = s; }
    function coin(address token) external view returns (HubCoinM memory) { return _c[token]; }
    function stewardOf(address token) external view returns (address) { return _c[token].steward; }
    function isImported(address token) external view returns (bool) { return _c[token].kind != 0; }
}

/// Test-only (audits/24 H-1): a contract that is both a "pad" and a "coin", as an attacker would deploy, opening a
/// migration of a real old coin on the genuine drop. The drops must refuse it (NotPad).
interface IDropOpenV5 { function openMigration(address token, address from, uint256 amount, address creator) external; function open(address token, bytes32 root, uint256 amount) external; }
interface IDropOpenV6 { function openMigration(address token, address from, uint256 amount, address creator, uint256 window) external; }
contract MockFakePadCoin {
    function pad() external view returns (address) { return address(this); }
    function balanceOf(address) external pure returns (uint256) { return 1e36; }
    function transfer(address, uint256) external pure returns (bool) { return true; }
    function canHold(address) external pure returns (bool) { return true; }
    function attackV5(address drop, address from, address steward) external { IDropOpenV5(drop).openMigration(address(this), from, 1e27, steward); }
    function attackV6(address drop, address from, address steward) external { IDropOpenV6(drop).openMigration(address(this), from, 1e27, steward, 365 days); }
    function attackOpen(address drop) external { IDropOpenV5(drop).open(address(this), bytes32(uint256(1)), 1e18); }
}
