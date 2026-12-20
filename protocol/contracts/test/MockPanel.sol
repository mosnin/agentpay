// SPDX-License-Identifier: MIT
// TEST ONLY. UNAUDITED. Deterministic IVerifierPanel for the escrow suite (U2).
// The test sets each round's outcome, majority and others; resolve returns
// them. release and slashMajority calls are recorded so tests can assert them.
//
// Convention shared with the real VerifierPanel (U3): `majority` holds the
// seats that earn a fee. For a quorum outcome that is the k-or-more members who
// revealed the winning verdict; for OUT_NO_QUORUM it is every member who
// revealed; for OUT_NO_POOL both arrays are empty.
pragma solidity 0.8.30;

import "../src/PassTypes.sol";

contract MockPanel is IVerifierPanel {
    struct MockRound {
        uint256 subRef;
        uint8 n;
        uint8 k;
        uint128 lockPerSeat;
        address payer;
        uint256 excludeRound;
        uint32 commitWindow;
        uint32 revealWindow;
        uint8 status;
        uint8 outcome;
        uint64 anchorBlock;
        uint64 commitEnd;
        uint64 revealEnd;
        bool resolved;
        uint32 releaseCalls;
        address slashedTo;
        uint32 slashCalls;
        uint8 reserve;
        uint256 slashCap;
    }

    address public escrow;
    uint256 public roundCount;
    mapping(uint256 => MockRound) public rounds;
    mapping(uint256 => bytes32[]) internal excludeOps_;
    mapping(uint256 => address[]) internal majority_;
    mapping(uint256 => address[]) internal others_;

    event MockRoundOpened(uint256 indexed roundId, uint256 subRef, uint8 n, uint8 k, uint128 lockPerSeat, address payer);
    event MockReleased(uint256 indexed roundId);
    event MockSlashedMajority(uint256 indexed roundId, address to);

    error NotEscrow();
    error EscrowSet();
    error AlreadyResolved();
    error NotSet();

    function setEscrow(address e) external {
        if (escrow != address(0)) revert EscrowSet();
        escrow = e;
    }

    modifier onlyEscrow() {
        if (msg.sender != escrow) revert NotEscrow();
        _;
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
    ) external onlyEscrow returns (uint256 roundId) {
        roundId = ++roundCount;
        MockRound storage r = rounds[roundId];
        r.subRef = subRef;
        r.n = n;
        r.k = k;
        r.lockPerSeat = lockPerSeat;
        r.payer = payer;
        r.excludeRound = excludeRound;
        r.commitWindow = commitWindow;
        r.revealWindow = revealWindow;
        r.anchorBlock = uint64(block.number + 2);
        r.reserve = reserve;
        excludeOps_[roundId] = excludeOps;
        emit MockRoundOpened(roundId, subRef, n, k, lockPerSeat, payer);
    }

    /// Test hook: fix the result. NO_POOL marks the round NoPool; any other
    /// outcome marks it Voting with revealEnd already in the past.
    function setResult(uint256 roundId, uint8 outcome, address[] calldata majority, address[] calldata others)
        external
    {
        MockRound storage r = rounds[roundId];
        r.outcome = outcome;
        if (outcome == PassTypes.OUT_NO_POOL) {
            r.status = PassTypes.ROUND_NO_POOL;
        } else {
            r.status = PassTypes.ROUND_VOTING;
            r.commitEnd = uint64(block.timestamp) - 2;
            r.revealEnd = uint64(block.timestamp) - 1;
        }
        majority_[roundId] = majority;
        others_[roundId] = others;
    }

    /// Test hook: a drawn round whose reveal window is still open.
    function setVoting(uint256 roundId, uint64 revealEnd) external {
        rounds[roundId].status = PassTypes.ROUND_VOTING;
        rounds[roundId].revealEnd = revealEnd;
    }

    function resolve(uint256 roundId)
        external
        onlyEscrow
        returns (uint8 outcome, address[] memory majority, address[] memory others)
    {
        MockRound storage r = rounds[roundId];
        if (r.resolved) revert AlreadyResolved();
        if (r.outcome == PassTypes.OUT_NONE) revert NotSet();
        r.resolved = true;
        if (r.status != PassTypes.ROUND_NO_POOL) r.status = PassTypes.ROUND_RESOLVED;
        return (r.outcome, majority_[roundId], others_[roundId]);
    }

    function release(uint256 roundId) external onlyEscrow {
        rounds[roundId].releaseCalls += 1;
        rounds[roundId].status = PassTypes.ROUND_RELEASED;
        emit MockReleased(roundId);
    }

    mapping(uint256 => bool) public slashBurn;

    function slashMajority(uint256 roundId, address to, uint256 cap, bool burnRest) external onlyEscrow {
        rounds[roundId].slashedTo = to;
        rounds[roundId].slashCap = cap;
        slashBurn[roundId] = burnRest;
        rounds[roundId].slashCalls += 1;
        emit MockSlashedMajority(roundId, to);
    }

    function roundInfo(uint256 roundId)
        external
        view
        returns (uint8 status, uint8 outcome, uint64 anchorBlock, uint64 commitEnd, uint64 revealEnd, address[] memory members)
    {
        MockRound storage r = rounds[roundId];
        uint256 a = majority_[roundId].length;
        uint256 b = others_[roundId].length;
        members = new address[](a + b);
        for (uint256 i; i < a; i++) members[i] = majority_[roundId][i];
        for (uint256 i; i < b; i++) members[a + i] = others_[roundId][i];
        return (r.status, r.outcome, r.anchorBlock, r.commitEnd, r.revealEnd, members);
    }

    function excludeOpsOf(uint256 roundId) external view returns (bytes32[] memory) {
        return excludeOps_[roundId];
    }
}
