// SPDX-License-Identifier: MIT
// PassPay payment- and verification-bound reputation ledger. Append only.
// The two writers (PassEscrow and VerifierPanel) are immutable, fixed in the
// constructor from nonce-predicted addresses. Nobody can write feedback
// directly.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Owned by build unit U2. Outcome codes are frozen in PassTypes (REP_*, VREP_*).
pragma solidity 0.8.30;

import "./PassTypes.sol";

contract ReputationLedger is IReputationLedger {
    address public immutable escrow;
    address public immutable panel;

    struct ProviderStats {
        uint64 completed;
        uint64 failed;
        uint64 lapsed;
        uint64 inconclusive;
        uint64 appealsWon;
        uint64 appealsLost;
        uint64 uniqueBuyerOperators; // distinct buyer operators of COMPLETED jobs
        uint64 firstAt;
        uint64 lastAt;
        uint256 earned; // sum of rewards of COMPLETED jobs only
        uint256 feesPaid; // verification fees this provider paid to verifiers
    }

    struct BuyerStats {
        uint64 posted;
        uint64 completed;
        uint64 badJobs;
        uint64 expired;
        uint64 cancelled;
        uint64 testsUnrevealed;
        uint64 appealsWon;
        uint64 appealsLost;
    }

    struct VerifierStats {
        uint64 votes;
        uint64 majority;
        uint64 minority;
        uint64 nonReveals;
        uint64 overturned;
    }

    mapping(address => ProviderStats) internal providers;
    mapping(bytes32 => BuyerStats) internal buyers;
    mapping(address => VerifierStats) internal verifiers;
    mapping(address => mapping(bytes32 => bool)) public seenPair;

    event ProviderOutcome(
        address indexed provider,
        uint256 indexed jobId,
        uint256 subId,
        bytes32 indexed buyerOperator,
        uint8 outcome,
        uint256 reward,
        uint256 feesPaid,
        uint64 timestamp
    );
    event BuyerOutcome(bytes32 indexed buyerOperator, uint256 indexed jobId, uint8 outcome, uint256 amount);
    event VerifierOutcome(address indexed verifier, uint256 indexed roundId, uint8 outcome);

    error NotWriter();
    error BadOutcome();
    error BadConfig();

    constructor(address escrow_, address panel_) {
        if (escrow_ == address(0) || panel_ == address(0)) revert BadConfig();
        escrow = escrow_;
        panel = panel_;
    }

    function recordProvider(
        address who,
        uint256 jobId,
        uint256 subId,
        bytes32 buyerOp,
        uint8 outcome,
        uint256 reward,
        uint256 feesPaid
    ) external {
        if (msg.sender != escrow) revert NotWriter();
        ProviderStats storage p = providers[who];
        if (outcome == PassTypes.REP_COMPLETED) {
            p.completed += 1;
            p.earned += reward;
            if (!seenPair[who][buyerOp]) {
                seenPair[who][buyerOp] = true;
                p.uniqueBuyerOperators += 1;
            }
        } else if (outcome == PassTypes.REP_FAILED) {
            p.failed += 1;
        } else if (outcome == PassTypes.REP_LAPSED) {
            p.lapsed += 1;
        } else if (outcome == PassTypes.REP_INCONCLUSIVE) {
            p.inconclusive += 1;
        } else if (outcome == PassTypes.REP_APPEAL_WON) {
            p.appealsWon += 1;
        } else if (outcome == PassTypes.REP_APPEAL_LOST) {
            p.appealsLost += 1;
        } else {
            revert BadOutcome();
        }
        // feesPaid is cumulative per submission; count it once, at the
        // submission's terminal record (not on the intermediate appeal record).
        if (outcome != PassTypes.REP_APPEAL_WON && outcome != PassTypes.REP_APPEAL_LOST) p.feesPaid += feesPaid;
        uint64 nowTs = uint64(block.timestamp);
        if (p.firstAt == 0) p.firstAt = nowTs;
        p.lastAt = nowTs;
        emit ProviderOutcome(who, jobId, subId, buyerOp, outcome, reward, feesPaid, nowTs);
    }

    function recordBuyer(bytes32 buyerOp, uint256 jobId, uint8 outcome, uint256 amount) external {
        if (msg.sender != escrow) revert NotWriter();
        BuyerStats storage b = buyers[buyerOp];
        if (outcome == PassTypes.REP_POSTED) b.posted += 1;
        else if (outcome == PassTypes.REP_COMPLETED) b.completed += 1;
        else if (outcome == PassTypes.REP_BAD_JOB) b.badJobs += 1;
        else if (outcome == PassTypes.REP_EXPIRED) b.expired += 1;
        else if (outcome == PassTypes.REP_CANCELLED) b.cancelled += 1;
        else if (outcome == PassTypes.REP_TESTS_UNREVEALED) b.testsUnrevealed += 1;
        else if (outcome == PassTypes.REP_APPEAL_WON) b.appealsWon += 1;
        else if (outcome == PassTypes.REP_APPEAL_LOST) b.appealsLost += 1;
        else revert BadOutcome();
        emit BuyerOutcome(buyerOp, jobId, outcome, amount);
    }

    function recordVerifier(address v, uint256 roundId, uint8 outcome) external {
        if (msg.sender != panel) revert NotWriter();
        VerifierStats storage s = verifiers[v];
        if (outcome == PassTypes.VREP_MAJORITY) {
            s.votes += 1;
            s.majority += 1;
        } else if (outcome == PassTypes.VREP_MINORITY) {
            s.votes += 1;
            s.minority += 1;
        } else if (outcome == PassTypes.VREP_NON_REVEAL) {
            s.votes += 1;
            s.nonReveals += 1;
        } else if (outcome == PassTypes.VREP_OVERTURNED) {
            // Follows an earlier MAJORITY record for the same seat; not a new vote.
            s.overturned += 1;
        } else {
            revert BadOutcome();
        }
        emit VerifierOutcome(v, roundId, outcome);
    }

    function earned(address who) external view returns (uint256) {
        return providers[who].earned;
    }

    function provider(address a) external view returns (ProviderStats memory) {
        return providers[a];
    }

    function buyer(bytes32 op) external view returns (BuyerStats memory) {
        return buyers[op];
    }

    function verifier(address a) external view returns (VerifierStats memory) {
        return verifiers[a];
    }
}
