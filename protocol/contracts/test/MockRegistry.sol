// SPDX-License-Identifier: MIT
// TEST ONLY. UNAUDITED. IBondRegistry stand-in for the escrow suite (U2) with
// settable stake, roles, operators and Relay links. Holds no funds.
pragma solidity 0.8.30;

import "../src/PassTypes.sol";

contract MockRegistry is IBondRegistry {
    address public immutable asset;

    struct M {
        bool provider;
        bool verifier;
        uint256 stake;
        uint256 locked;
        bytes32 op;
        uint256 relayAgentId;
        bytes32 encKey;
    }

    mapping(address => M) internal m;
    address[] internal verifierList;

    constructor(address asset_) {
        asset = asset_;
    }

    function setProvider(address a, uint256 stake) external {
        m[a].provider = true;
        m[a].stake = stake;
    }

    function setStake(address a, uint256 stake) external {
        m[a].stake = stake;
    }

    function setRoles(address a, bool isProvider_, bool isVerifier_) external {
        m[a].provider = isProvider_;
        if (isVerifier_ && !m[a].verifier) verifierList.push(a);
        m[a].verifier = isVerifier_;
    }

    function setOperator(address a, bytes32 op) external {
        m[a].op = op;
    }

    function setRelayAgent(address a, uint256 id) external {
        m[a].relayAgentId = id;
    }

    function stakeOf(address a) external view returns (uint256 total, uint256 locked) {
        return (m[a].stake, m[a].locked);
    }

    function freeStake(address a) external view returns (uint256) {
        return m[a].stake - m[a].locked;
    }

    function lockableStake(address a) external view returns (uint256) {
        return this.freeStake(a);
    }

    function isVerifier(address a) external view returns (bool) {
        return m[a].verifier;
    }

    function isProvider(address a) external view returns (bool) {
        return m[a].provider;
    }

    function encKey(address a) external view returns (bytes32) {
        return m[a].encKey;
    }

    function operatorOf(address a) external view returns (bytes32) {
        bytes32 op = m[a].op;
        return op != bytes32(0) ? op : bytes32(uint256(uint160(a)));
    }

    function relayAgentOf(address a) external view returns (uint256) {
        return m[a].relayAgentId;
    }

    function verifierCount() external view returns (uint256) {
        return verifierList.length;
    }

    function verifierAt(uint256 i) external view returns (address) {
        return verifierList[i];
    }

    function lock(address, uint256) external pure {}

    function unlock(address, uint256) external pure {}

    function slashLocked(address, uint256, address) external pure {}
}
