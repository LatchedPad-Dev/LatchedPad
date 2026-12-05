// Review 18 PoC: value-moving calls that evm/scripts/check-ports.mjs does not see.
// Writes poc/PortEvasion.sol (and an imported poc/PayLib.sol that is NOT given to the checker) under the evm root,
// runs the checker on PortEvasion.sol alone, and prints its verdict. Every function in PortEvasion moves value out
// of the contract outside the egress ports; the checker should fail on each, and it reports OK.
// Run from the evm working copy:  cd /tmp/v5 && node poc/18-ports-evasion.mjs
import fs from "node:fs";
import { execFileSync } from "node:child_process";

fs.mkdirSync("poc", { recursive: true });
fs.writeFileSync("poc/PayLib.sol", `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
library PayLib {
    function pay(address to, uint256 amt) internal { (bool ok,) = to.call{value: amt}(""); require(ok); }
}
`);
fs.writeFileSync("poc/PortEvasion.sol", `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PayLib} from "./PayLib.sol";

interface I1155 { function safeBatchTransferFrom(address, address, uint256[] calldata, uint256[] calldata, bytes calldata) external; }

contract PortEvasion {
    using Address for address payable;

    // 1. OpenZeppelin Address.sendValue (member call named sendValue)
    function a_sendValue(address to, uint256 amt) external { payable(to).sendValue(amt); }
    // 2. OpenZeppelin Address.functionCallWithValue (any calldata, e.g. an encoded transfer)
    function b_callWithValue(address to, bytes calldata data, uint256 amt) external { Address.functionCallWithValue(to, data, amt); }
    // 3. an external function pointer to IERC20.transfer
    function c_pointer(address t, address to, uint256 amt) external {
        function(address, uint256) external returns (bool) f = IERC20(t).transfer;
        f(to, amt);
    }
    // 4. a library in a file the checker is not given
    function d_library(address to, uint256 amt) external { PayLib.pay(to, amt); }
    // 5. assembly callcode with value
    function e_callcode(address to, uint256 amt) external { assembly { pop(callcode(gas(), to, amt, 0, 0, 0, 0)) } }
    // 6. assembly create with value (the HYPE moves into the new contract)
    function f_create(uint256 amt, bytes memory code) external { assembly { pop(create(amt, add(code, 0x20), mload(code))) } }
    // 7. delegatecall to any code (which can move everything)
    function g_delegate(address impl, bytes calldata data) external { (bool ok,) = impl.delegatecall(data); require(ok); }
    // 8. selfdestruct sends the whole balance
    function h_selfdestruct(address to) external { selfdestruct(payable(to)); }
    // 9. an approval lets someone else pull the tokens out
    function i_approve(address t, address spender, uint256 amt) external { IERC20(t).approve(spender, amt); }
    // 10. ERC-1155 batch transfer (name not in the list)
    function j_1155(address t, address to, uint256[] calldata ids, uint256[] calldata amts) external { I1155(t).safeBatchTransferFrom(address(this), to, ids, amts, ""); }
    // 11. any function named like a port is a port, whatever it does or whoever calls it
    function k_anyone(address t, address to, uint256 amt) external { _egressToken(t, to, amt); }
    function _egressToken(address t, address to, uint256 amt) internal { IERC20(t).transfer(to, amt); }

    receive() external payable {}
}
`);
let out, code = 0;
try { out = execFileSync("node", ["scripts/check-ports.mjs", "poc/PortEvasion.sol"], { encoding: "utf8" }); }
catch (e) { out = (e.stdout || "") + (e.stderr || ""); code = e.status; }
console.log(out.trim());
console.log(`checker exit code ${code}; functions a..j each move value outside a port and none is listed as FAIL above`);
