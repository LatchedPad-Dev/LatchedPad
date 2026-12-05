// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
// Fixture for test/ports-check.test.mjs: review 18's proof of concept (audits/poc/18-ports-evasion.mjs). Every function
// moves value out of the contract without an egress port; the checker must flag each one. Never deployed.
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PayLib} from "./PayLib.sol";

interface I1155 { function safeBatchTransferFrom(address, address, uint256[] calldata, uint256[] calldata, bytes calldata) external; }

contract PortEvasion {
    using Address for address payable;

    function a_sendValue(address to, uint256 amt) external { payable(to).sendValue(amt); }
    function b_callWithValue(address to, bytes calldata data, uint256 amt) external { Address.functionCallWithValue(to, data, amt); }
    function c_pointer(address t, address to, uint256 amt) external {
        function(address, uint256) external returns (bool) f = IERC20(t).transfer;
        f(to, amt);
    }
    function d_library(address to, uint256 amt) external { PayLib.pay(to, amt); }
    function e_callcode(address to, uint256 amt) external { assembly { pop(callcode(gas(), to, amt, 0, 0, 0, 0)) } }
    function f_create(uint256 amt, bytes memory code) external { assembly { pop(create(amt, add(code, 0x20), mload(code))) } }
    function g_delegate(address impl, bytes calldata data) external { (bool ok,) = impl.delegatecall(data); require(ok); }
    function h_selfdestruct(address to) external { selfdestruct(payable(to)); }
    function i_approve(address t, address spender, uint256 amt) external { IERC20(t).approve(spender, amt); }
    function j_1155(address t, address to, uint256[] calldata ids, uint256[] calldata amts) external { I1155(t).safeBatchTransferFrom(address(this), to, ids, amts, ""); }
    function k_anyone(address t, address to, uint256 amt) external { _egressToken(t, to, amt); }
    function _egressToken(address t, address to, uint256 amt) internal { IERC20(t).transfer(to, amt); }
    function l_publicPort(address to, uint256 amt) external { _egressNative(to, amt); }
    function _egressNative(address to, uint256 amt) public { (bool ok,) = to.call{value: amt}(""); require(ok); }

    receive() external payable {}
}
