// SPDX-License-Identifier: MIT
// TEST ONLY. UNAUDITED. Minimal Relay stand-in with the exact agenteconomy
// Terms and Agent structs (via IRelayView). get() reverts Invalid() for
// unknown ids, like the real Relay. Owner and compute are settable.
pragma solidity 0.8.30;

import "../src/PassTypes.sol";

contract MockRelayView {
    mapping(uint256 => IRelayView.Agent) internal agents;

    error Invalid();

    event AgentSet(uint256 indexed id, address owner, address compute);
    event Funded(uint256 indexed id, uint256 amount);

    function setAgent(uint256 id, address owner, address compute) external {
        IRelayView.Agent storage a = agents[id];
        a.owner = owner;
        a.terms.compute = compute;
        emit AgentSet(id, owner, compute);
    }

    function get(uint256 id) external view returns (IRelayView.Agent memory) {
        if (agents[id].owner == address(0)) revert Invalid();
        return agents[id];
    }

    function fund(uint256 id) external payable {
        if (agents[id].owner == address(0)) revert Invalid();
        agents[id].credit += msg.value;
        emit Funded(id, msg.value);
    }
}
