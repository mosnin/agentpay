// SPDX-License-Identifier: MIT
// TEST ONLY. UNAUDITED. IRelaySink stand-in for the escrow suite (U2): it
// either accepts the routed ETH (and records it) or reverts, as the test sets.
// Named MockSink so it does not collide with U4's RevertingSink.
pragma solidity 0.8.30;

import "../src/PassTypes.sol";

contract MockSink is IRelaySink {
    bool public shouldRevert;
    mapping(uint256 => uint256) public routed;

    error SinkDown();

    function setRevert(bool v) external {
        shouldRevert = v;
    }

    function route(uint256 agentId) external payable {
        if (shouldRevert) revert SinkDown();
        routed[agentId] += msg.value;
    }

    function sweep(address payable to) external {
        (bool ok,) = to.call{value: address(this).balance}("");
        require(ok);
    }
}
