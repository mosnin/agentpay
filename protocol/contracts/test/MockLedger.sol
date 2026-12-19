// SPDX-License-Identifier: MIT
// TEST ONLY. UNAUDITED. Records every ReputationLedger write so the
// verification tests can check what the panel reported. Constructor matches
// ReputationLedger(escrow, panel) so deploy.mjs can deploy it in that slot.
// Like the real ledger, only the two writers may write.
pragma solidity 0.8.30;

import "../src/PassTypes.sol";

contract MockLedger is IReputationLedger {
    address public immutable escrow;
    address public immutable panel;

    // verifierOutcome[v][roundId] = last outcome recorded (PassTypes.VREP_*)
    mapping(address => mapping(uint256 => uint8)) public verifierOutcome;
    // verifierCount[v][outcome] = number of records
    mapping(address => mapping(uint8 => uint256)) public verifierCount;
    uint256 public writes;

    event VerifierOutcome(address indexed verifier, uint256 indexed roundId, uint8 outcome);

    error NotWriter();

    constructor(address escrow_, address panel_) {
        escrow = escrow_;
        panel = panel_;
    }

    modifier onlyWriter() {
        if (msg.sender != escrow && msg.sender != panel) revert NotWriter();
        _;
    }

    function recordProvider(address, uint256, uint256, bytes32, uint8, uint256, uint256) external onlyWriter {
        writes++;
    }

    function recordBuyer(bytes32, uint256, uint8, uint256) external onlyWriter {
        writes++;
    }

    function recordVerifier(address v, uint256 roundId, uint8 outcome) external onlyWriter {
        writes++;
        verifierOutcome[v][roundId] = outcome;
        verifierCount[v][outcome] += 1;
        emit VerifierOutcome(v, roundId, outcome);
    }

    function earned(address) external pure returns (uint256) {
        return 0;
    }
}
