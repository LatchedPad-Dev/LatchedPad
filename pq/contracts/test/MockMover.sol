// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {PolicyV2} from "../v2/LatchPQVaultV2Types.sol";

interface IMover {
    function moveIn(PolicyV2 calldata P, address[] calldata tokens, uint256[] calldata amounts) external payable returns (address);
}

/// @notice Takes 1% of every transfer (burned), like a coin with a transfer fee.
contract FeeCoin is ERC20 {
    constructor() ERC20("Fee", "FEE") { _mint(msg.sender, 1e30); }
    function _update(address from, address to, uint256 v) internal override {
        if (from != address(0) && to != address(0)) { uint256 f = v / 100; super._update(from, address(0), f); v -= f; }
        super._update(from, to, v);
    }
}

/// @notice Refuses every transfer to `blocked`, like a coin whose rules refuse an address.
contract RefuseCoin is ERC20 {
    address public blocked;
    constructor() ERC20("Refuse", "NO") { _mint(msg.sender, 1e30); }
    function block_(address a) external { blocked = a; }
    function _update(address from, address to, uint256 v) internal override {
        require(to != blocked || from == address(0), "refused");
        super._update(from, to, v);
    }
}

/// @notice Calls back into the mover from inside transferFrom with a list of its choice (empty, or another coin the
///         user approved to the mover), to show a callback can't take the HYPE of the call in progress or the user's
///         other approvals.
contract ReenterCoin is ERC20 {
    IMover public mover;
    PolicyV2 internal p;
    address[] internal ts;
    uint256[] internal as_;
    bool internal armed;
    constructor() ERC20("Reenter", "RE") { _mint(msg.sender, 1e30); }
    function arm(IMover m, PolicyV2 calldata P, address[] calldata tokens, uint256[] calldata amounts) external { mover = m; p = P; ts = tokens; as_ = amounts; armed = true; }
    function _update(address from, address to, uint256 v) internal override {
        super._update(from, to, v);
        if (armed && from != address(0) && to != address(0)) {
            armed = false;
            mover.moveIn(p, ts, as_);
        }
    }
}

/// @notice A coin whose transfer, transferFrom and approve return nothing (USDT style).
contract NoReturnCoin {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    constructor() { balanceOf[msg.sender] = 1e30; }
    function approve(address s, uint256 v) external { allowance[msg.sender][s] = v; }
    function transfer(address to, uint256 v) external { balanceOf[msg.sender] -= v; balanceOf[to] += v; }
    function transferFrom(address f, address to, uint256 v) external { allowance[f][msg.sender] -= v; balanceOf[f] -= v; balanceOf[to] += v; }
}
