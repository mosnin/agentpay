// SPDX-License-Identifier: MIT
// PassPay (Pay-on-Pass) shared types and cross-contract interfaces.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
// FROZEN by build unit U1: every other unit builds against this file. Change it
// only by agreement between units, and record the change in protocol/README.md.
pragma solidity 0.8.30;

library PassTypes {
    // Verdicts a verifier may reveal.
    uint8 internal constant PASS = 1;
    uint8 internal constant FAIL = 2;
    uint8 internal constant PASS_PUBLIC_ONLY = 3;
    uint8 internal constant FLAKY = 4;

    // Round outcomes returned by IVerifierPanel.resolve.
    uint8 internal constant OUT_NONE = 0;
    uint8 internal constant OUT_PASS = 1;
    uint8 internal constant OUT_FAIL = 2;
    uint8 internal constant OUT_PASS_PUBLIC_ONLY = 3;
    uint8 internal constant OUT_FLAKY = 4;
    uint8 internal constant OUT_NO_QUORUM = 5;
    uint8 internal constant OUT_NO_POOL = 6;

    // Round status values reported by IVerifierPanel.roundInfo.
    uint8 internal constant ROUND_PENDING = 0;
    uint8 internal constant ROUND_VOTING = 1;
    uint8 internal constant ROUND_RESOLVED = 2;
    uint8 internal constant ROUND_NO_POOL = 3;
    uint8 internal constant ROUND_RELEASED = 4;

    // BondRegistry role bits.
    uint8 internal constant ROLE_PROVIDER = 1;
    uint8 internal constant ROLE_VERIFIER = 2;

    // Baseline rounds use subRef = BASELINE_SUBREF_BASE + jobId.
    uint256 internal constant BASELINE_SUBREF_BASE = type(uint128).max;

    // ReputationLedger outcome codes for recordProvider and recordBuyer
    // (trust design: ProviderOutcome and BuyerOutcome).
    uint8 internal constant REP_COMPLETED = 1;
    uint8 internal constant REP_FAILED = 2;
    uint8 internal constant REP_LAPSED = 3;
    uint8 internal constant REP_INCONCLUSIVE = 4;
    uint8 internal constant REP_APPEAL_WON = 5;
    uint8 internal constant REP_APPEAL_LOST = 6;
    uint8 internal constant REP_BAD_JOB = 7;
    uint8 internal constant REP_EXPIRED = 8;
    uint8 internal constant REP_CANCELLED = 9;
    uint8 internal constant REP_TESTS_UNREVEALED = 10;
    uint8 internal constant REP_POSTED = 11;

    // ReputationLedger outcome codes for recordVerifier (VerifierOutcome).
    uint8 internal constant VREP_MAJORITY = 1;
    uint8 internal constant VREP_MINORITY = 2;
    uint8 internal constant VREP_NON_REVEAL = 3;
    uint8 internal constant VREP_OVERTURNED = 4;

    enum JobStatus { None, Baseline, Open, Completed, Cancelled, Expired, BadJob }
    enum SubStatus { None, Drawing, Voting, Passed, Failed, Appealed, Claimed, Lapsed, FailedFinal, Inconclusive }

    struct Windows {
        uint32 commit;
        uint32 reveal;
        uint32 challenge;
        uint32 claim;
    }

    struct JobParams {
        bytes32 termsHash;
        string termsCID;
        uint128 reward;
        uint128 verifierFee;
        uint128 claimBond;
        uint128 appealBond;
        uint128 testsBond;
        bytes32 hiddenTestsHash;
        uint64 deadline;
        Windows windows;
        address controller;
        address refundTo;
    }
}

interface IRelayView {
    // Exact copy of agenteconomy contracts/Relay.sol Terms and Agent (commit 301038f).
    struct Terms {
        address skill;
        address compute;
        address storagePayee;
        uint96 executorFee;
        uint96 computeFee;
        uint96 storageFee;
        uint32 cadence;
        uint128 threshold;
        bytes32 ownerEncryptionKey;
    }
    struct Agent {
        address owner;
        string name;
        string goal;
        Terms terms;
        uint256 credit;
        uint64 due;
        uint64 sequence;
        bool paused;
        uint256 lastValue;
        bytes32 memoryRoot;
    }
    function get(uint256 id) external view returns (Agent memory);
    function fund(uint256 id) external payable;
}

interface IAgentInferenceSponsor {
    function sponsorPurchases(uint256 agent) external payable;
}

interface IBondRegistry {
    function asset() external view returns (address);
    function stakeOf(address) external view returns (uint256 total, uint256 locked);
    function freeStake(address) external view returns (uint256);
    function lockableStake(address) external view returns (uint256); // free + unbonding
    function isVerifier(address) external view returns (bool);
    function isProvider(address) external view returns (bool);
    function encKey(address) external view returns (bytes32);
    function operatorOf(address) external view returns (bytes32);
    function relayAgentOf(address) external view returns (uint256);
    function verifierCount() external view returns (uint256);
    function verifierAt(uint256) external view returns (address);
    function lock(address v, uint256 amt) external; // onlyPanel
    function unlock(address v, uint256 amt) external; // onlyPanel
    function slashLocked(address v, uint256 amt, address to) external; // onlyPanel
}

interface IVerifierPanel {
    // onlyEscrow. Windows are in seconds and come from the job's Windows.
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
    ) external returns (uint256 roundId);
    // onlyEscrow. Slashes non-revealers to the panel's SLASH_SINK, unlocks
    // minority and non-quorum revealers, keeps majority locks until release
    // or slashMajority. (README Deviations: "Non-reveal slash sink".)
    function resolve(uint256 roundId)
        external
        returns (uint8 outcome, address[] memory majority, address[] memory others);
    // onlyEscrow. Unlocks every remaining lock of the round.
    function release(uint256 roundId) external;
    // onlyEscrow. Moves at most `cap` in total from the majority's locks to
    // `to`. The rest of each majority lock is burned to SLASH_SINK when
    // burnRest is set, else unlocked. (README Deviations: "Overturn
    // restitution" and Review fixes round 2.)
    function slashMajority(uint256 roundId, address to, uint256 cap, bool burnRest) external;
    function roundInfo(uint256 roundId)
        external
        view
        returns (
            uint8 status,
            uint8 outcome,
            uint64 anchorBlock,
            uint64 commitEnd,
            uint64 revealEnd,
            address[] memory members
        );
}

interface IReputationLedger {
    function recordProvider(
        address provider,
        uint256 jobId,
        uint256 subId,
        bytes32 buyerOp,
        uint8 outcome,
        uint256 reward,
        uint256 feesPaid
    ) external;
    function recordBuyer(bytes32 buyerOp, uint256 jobId, uint8 outcome, uint256 amount) external;
    function recordVerifier(address v, uint256 roundId, uint8 outcome) external;
    function earned(address provider) external view returns (uint256);
}

interface IRelaySink {
    function route(uint256 agentId) external payable;
}

// Minimal escrow surface used by HiringGrants (U4) and any other caller that posts jobs.
interface IPassEscrow {
    function postJob(PassTypes.JobParams calldata p) external payable returns (uint256 jobId);
}
