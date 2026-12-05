// SPDX-License-Identifier: MIT
// An allowed outside call that names who it pays must name this contract (check-ports.mjs, review 19 L-3).
pragma solidity 0.8.28;

interface INPMP { struct MintParams { address token0; address recipient; } function mint(MintParams calldata p) external returns (uint256); }
interface IPoolP { function swap(address recipient, bool z, int256 a, uint160 l, bytes calldata d) external returns (int256, int256); }

contract PayeeCheck {
    function m_mintToOther(INPMP npm, address who) external { npm.mint(INPMP.MintParams(address(0), who)); }
    function m_mintToSelf(INPMP npm) external { npm.mint(INPMP.MintParams(address(0), address(this))); }
    function s_swapToOther(IPoolP p, address who) external { p.swap(who, true, 1, 0, ""); }
    function s_swapToSelf(IPoolP p) external { p.swap(address(this), true, 1, 0, ""); }
}
