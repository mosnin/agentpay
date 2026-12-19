// SPDX-License-Identifier: MIT
// PassPay RelaySink: routes ETH earnings into a Relay agent, split between
// Relay.fund (operating credit) and AgentInference.sponsorPurchases
// (purchasing credit). Only the Relay agent's owner sets the split.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY. Do not use with real funds.
//
// Owned by build unit U4. See protocol/SPEC.md (contracts spec, RelaySink).
// The sink is stateless apart from the splits and never holds a balance:
// route forwards all of msg.value in the same call or reverts.
pragma solidity 0.8.30;

import "./PassTypes.sol";

contract RelaySink is IRelaySink {
    uint16 public constant MAX_BPS = 10_000;

    IRelayView public immutable relay;
    IAgentInferenceSponsor public immutable inference;

    /// agentId => share of each routed amount (basis points) sent to purchasing credit.
    mapping(uint256 => uint16) public purchasingBps;

    uint256 private _lock = 1;

    error BadConfig();
    error NotOwner();
    error UnknownAgent();
    error BadSplit();
    error BadValue();
    error Reentrancy();

    event SplitSet(uint256 indexed agentId, address indexed owner, uint16 purchasingBps);
    event Routed(uint256 indexed agentId, uint256 operating, uint256 purchasing);

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address relay_, address inference_) {
        if (relay_ == address(0) || inference_ == address(0)) revert BadConfig();
        relay = IRelayView(relay_);
        inference = IAgentInferenceSponsor(inference_);
    }

    /// @notice Set the purchasing share for an agent. Only the agent's Relay owner.
    function setSplit(uint256 agentId, uint16 bps) external {
        if (bps > MAX_BPS) revert BadSplit();
        if (_ownerOf(agentId) != msg.sender) revert NotOwner();
        purchasingBps[agentId] = bps;
        emit SplitSet(agentId, msg.sender, bps);
    }

    /// @notice Forward msg.value to the agent: (1 - bps) to Relay.fund, bps to sponsorPurchases.
    /// Reverts on any failure (unknown agent, zero value, a reverting callee), so the
    /// caller (PassEscrow.withdrawToRelay) can restore its ledger.
    function route(uint256 agentId) external payable nonReentrant {
        if (msg.value == 0) revert BadValue();
        uint256 purchasing = msg.value * purchasingBps[agentId] / MAX_BPS;
        uint256 operating = msg.value - purchasing;
        emit Routed(agentId, operating, purchasing);
        if (operating > 0) relay.fund{value: operating}(agentId);
        if (purchasing > 0) inference.sponsorPurchases{value: purchasing}(agentId);
    }

    function _ownerOf(uint256 agentId) internal view returns (address owner) {
        try relay.get(agentId) returns (IRelayView.Agent memory a) {
            owner = a.owner;
        } catch {
            revert UnknownAgent();
        }
    }
}
