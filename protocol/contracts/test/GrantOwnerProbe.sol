// SPDX-License-Identifier: MIT
// TEST ONLY. UNAUDITED. A contract that owns a Relay agent and a HiringGrants
// grant but refuses plain ETH until told otherwise. Used by relay.test.mjs R4
// to prove that a revoke whose transfer fails is credited to owed[owner].
pragma solidity 0.8.30;

import "../src/PassTypes.sol";

interface IRelayCreate {
    function create(string calldata name, string calldata goal, IRelayView.Terms calldata t)
        external
        payable
        returns (uint256);
}

interface IGrantsProbe {
    function openGrant(uint256 agentId, address delegate, uint128 maxPerJob, uint64 until)
        external
        payable
        returns (uint256);
    function revoke(uint256 grantId) external;
    function withdraw(address to) external;
}

contract GrantOwnerProbe {
    bool public accept;

    error Refused();

    function createAgent(address relay, IRelayView.Terms calldata t) external payable returns (uint256) {
        return IRelayCreate(relay).create{value: msg.value}("probe", "owns a grant", t);
    }

    function openGrant(address grants, uint256 agentId, address delegate, uint128 maxPerJob, uint64 until)
        external
        payable
        returns (uint256)
    {
        return IGrantsProbe(grants).openGrant{value: msg.value}(agentId, delegate, maxPerJob, until);
    }

    function revoke(address grants, uint256 grantId) external {
        IGrantsProbe(grants).revoke(grantId);
    }

    function withdraw(address grants, address to) external {
        IGrantsProbe(grants).withdraw(to);
    }

    function setAccept(bool v) external {
        accept = v;
    }

    receive() external payable {
        if (!accept) revert Refused();
    }
}
