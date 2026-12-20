// SPDX-License-Identifier: MIT
// TEST ONLY. UNAUDITED. An IRelaySink whose route always reverts. It takes the
// same constructor arguments as RelaySink, so deploy.mjs can put it in the
// sink slot (nonce n-1) and the escrow's relaySink() check still holds.
// Used by integration I3: withdrawToRelay must restore owed.
pragma solidity 0.8.30;

import "../src/PassTypes.sol";

contract RevertingSink is IRelaySink {
    address public immutable relay;
    address public immutable inference;

    error SinkReverted();

    constructor(address relay_, address inference_) {
        relay = relay_;
        inference = inference_;
    }

    function route(uint256) external payable {
        revert SinkReverted();
    }
}
