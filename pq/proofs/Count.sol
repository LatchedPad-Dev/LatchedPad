// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Steps} from "./Steps.sol";
import {all2, all3, all4, any2, pick} from "./Base.sol";

/// exitPending(), which the v6 pad reads: the count behind it moves by exactly one for each value-moving request made, run
/// or cancelled, and a freeze, veto or rotation sets it to zero. So it is the number of live value-moving requests.
contract Count is Steps {
    function _count(S memory s) private pure returns (uint256) { return pick(s.exitEpoch == s.epoch, s.exitCount, 0); }

    function _after(S memory a, S memory b) internal override {
        unchecked {
            uint256 was = _count(a);
            bool made = all2(b.nextId == a.nextId + 1, kind != ROTATE);
            bool ended = all2(fn == Fn.CANCEL || fn == Fn.EXECUTE || fn == Fn.EXECUTE_QUEUED, all3(a.q.readyAt != 0, a.q.epoch == a.epoch, a.q.kind != ROTATE));
            uint256 plus; uint256 minus; bool some = was != 0;
            assembly { plus := made minus := and(ended, some) }
            verdict = any2(all2(b.epoch == a.epoch, _count(b) == was + plus - minus), all2(b.epoch != a.epoch, _count(b) == 0));
        }
    }
}
