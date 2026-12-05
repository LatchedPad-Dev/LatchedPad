// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
// Fixture for test/ports-check.test.mjs (review 18, L-3): a library in a file the checker is not given.
library PayLib {
    function pay(address to, uint256 amt) internal { (bool ok,) = to.call{value: amt}(""); require(ok); }
}
