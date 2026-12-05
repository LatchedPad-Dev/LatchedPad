// Review 19 PoC: value-moving calls that the fixed port checker (scripts/check-ports.mjs, after review 18 L-3) still
// passes. It writes poc/PortEvasion2.sol, where every function moves value out of the contract (or, in the token, out
// of a holder's balance) without a port, then runs the real checker on it with --ports naming the same file.
// Expected for a sound checker: exit 1 with a FAIL line per function. What it prints is below in the review.
//   cp audits/poc/19-ports-evasion2.mjs /tmp/attack/poc/ && cd /tmp/attack && node poc/19-ports-evasion2.mjs
import fs from "node:fs";
import { spawnSync } from "node:child_process";

fs.mkdirSync("poc", { recursive: true });
fs.writeFileSync("poc/PortEvasion2.sol", `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC1363} from "@openzeppelin/contracts/interfaces/IERC1363.sol";
import {VestingWallet} from "@openzeppelin/contracts/finance/VestingWallet.sol";

interface IPoolManagerX { function take(address currency, address to, uint256 amount) external; }
interface INPMX {
    struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }
    function collect(CollectParams calldata p) external payable returns (uint256, uint256);
}
interface IV3PoolX { function collect(address to, int24 lo, int24 hi, uint128 a0, uint128 a1) external returns (uint128, uint128); }
interface IWithdrawTo { function withdrawTo(address to, uint256 amount) external; }

// h: release() and release(token), inherited from OpenZeppelin's VestingWallet, pay this contract's HYPE and tokens
// to the beneficiary. Inherited code in @openzeppelin files is never walked.
contract PortEvasion2 is VestingWallet {
    using SafeERC20 for IERC1363;
    constructor(address b) VestingWallet(b, 0, 0) {}

    // a: an assembly call whose value is the literal 0, carrying ERC-20 transfer(to, x) calldata
    function a_asmZeroValue(address token, address to, uint256 x) external {
        bytes memory d = abi.encodeWithSelector(IERC20.transfer.selector, to, x);
        assembly { pop(call(gas(), token, 0, add(d, 0x20), mload(d), 0, 0)) }
    }
    // b: OpenZeppelin Address.functionCall with transfer calldata (a low-level call inside an @openzeppelin file)
    function b_functionCall(address token, address to, uint256 x) external {
        Address.functionCall(token, abi.encodeCall(IERC20.transfer, (to, x)));
    }
    // c: OpenZeppelin Address.functionDelegateCall: any code, run as this contract
    function c_functionDelegateCall(address code, bytes calldata data) external { Address.functionDelegateCall(code, data); }
    // d: SafeERC20.transferAndCallRelaxed (ERC-1363)
    function d_transferAndCall(IERC1363 token, address to, uint256 x) external { token.transferAndCallRelaxed(to, x, ""); }
    // e: Uniswap v4 PoolManager.take to any address (the pad's unlockCallback uses take, with to = this)
    function e_take(address pm, address currency, address to, uint256 x) external { IPoolManagerX(pm).take(currency, to, x); }
    // f: position manager collect to any recipient (the pad's _addLiquidity uses collect, with recipient = this)
    function f_collect(address npm, uint256 id, address to) external {
        INPMX(npm).collect(INPMX.CollectParams(id, to, type(uint128).max, type(uint128).max));
    }
    // g: a pool's own collect, and a wrapped-native withdrawTo, to any address
    function g_poolCollectAndWithdrawTo(address pool, address weth, address to, uint256 x) external {
        IV3PoolX(pool).collect(to, -887200, 887200, type(uint128).max, type(uint128).max);
        IWithdrawTo(weth).withdrawTo(to, x);
    }
}

// k: in a checked token, an internal ledger move takes a holder's whole balance (no call at all)
contract TokenEvasion is ERC20("T", "T") {
    function k_take(address from) external { _transfer(from, msg.sender, balanceOf(from)); }
}
`);
const r = spawnSync("node", ["scripts/check-ports.mjs", "--ports=poc/PortEvasion2.sol", "poc/PortEvasion2.sol"], { encoding: "utf8" });
process.stdout.write(r.stdout + r.stderr);
console.log(`checker exit code ${r.status}; every function a_ .. k_ above (and the inherited release) moves value outside a port`);
