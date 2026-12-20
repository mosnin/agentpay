// SPDX-License-Identifier: MIT
// TEST ONLY. UNAUDITED. Stands in for PassEscrow when testing the
// verification layer (U3). Deploy it at the nonce-predicted escrow address
// so BondRegistry and VerifierPanel accept its calls. The constructor takes
// the same arguments as PassEscrow so deploy.mjs can deploy it in the
// escrow's slot. Every call is forwarded to the panel and its result is
// stored and emitted so tests can read it.
pragma solidity 0.8.30;

import "../src/PassTypes.sol";

contract MockEscrowCaller {
    address public immutable asset;
    address public immutable registry;
    IVerifierPanel public immutable panel;
    address public immutable ledger;

    uint256 public lastRoundId;
    uint8 public lastOutcome;
    address[] internal _lastMajority;
    address[] internal _lastOthers;

    event Opened(uint256 indexed roundId);
    event ResolvedResult(uint256 indexed roundId, uint8 outcome, address[] majority, address[] others);

    constructor(
        address asset_,
        address registry_,
        address panel_,
        address ledger_,
        address, /* relaySink */
        uint256, /* capMultiplier */
        uint256, /* earnedCapBps */
        uint256, /* minLock */
        uint8 /* maxLiveSubs */
    ) {
        asset = asset_;
        registry = registry_;
        panel = IVerifierPanel(panel_);
        ledger = ledger_;
    }

    function openRound(
        uint256 subRef,
        uint8 n,
        uint8 k,
        uint128 lockPerSeat,
        address payer,
        bytes32[] calldata excludeOps,
        uint256 excludeRound,
        uint32 commitWindow,
        uint32 revealWindow,
        uint8 reserve
    ) external returns (uint256 roundId) {
        roundId = panel.openRound(subRef, n, k, lockPerSeat, payer, excludeOps, excludeRound, commitWindow, revealWindow, reserve);
        lastRoundId = roundId;
        emit Opened(roundId);
    }

    function resolve(uint256 roundId) external returns (uint8 outcome, address[] memory majority, address[] memory others) {
        (outcome, majority, others) = panel.resolve(roundId);
        lastOutcome = outcome;
        _lastMajority = majority;
        _lastOthers = others;
        emit ResolvedResult(roundId, outcome, majority, others);
    }

    function release(uint256 roundId) external {
        panel.release(roundId);
    }

    function slashMajority(uint256 roundId, address to, uint256 cap, bool burnRest) external {
        panel.slashMajority(roundId, to, cap, burnRest);
    }

    function lastMajority() external view returns (address[] memory) {
        return _lastMajority;
    }

    function lastOthers() external view returns (address[] memory) {
        return _lastOthers;
    }
}
