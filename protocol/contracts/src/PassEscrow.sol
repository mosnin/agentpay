// SPDX-License-Identifier: MIT
// PassPay (Pay-on-Pass) escrow: jobs, submissions, per-round fee accounting,
// appeals, claim with key publication, cancel, expiry, hidden tests and the
// pull-payment ledger.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY. Do not use with real funds.
//
// Owned by build unit U2. See protocol/SPEC.md (protocol lifecycle and
// contracts spec) and protocol/README.md (deviations).
pragma solidity 0.8.30;

import "./PassTypes.sol";

contract PassEscrow {
    // ---------------------------------------------------------------- constants
    uint64 public constant CANCEL_COOLDOWN = 48 hours;
    uint64 public constant HIDDEN_REVEAL_WINDOW = 3 days;
    uint32 public constant MIN_VOTE_WINDOW = 600; // commit and reveal
    uint32 public constant MAX_VOTE_WINDOW = 3 days;
    uint32 public constant MIN_CHALLENGE = 1 hours; // challenge and claim
    uint32 public constant MAX_CHALLENGE = 7 days;
    uint64 public constant MAX_JOB_LIFETIME = 60 days;
    uint8 public constant COMMITTEE_N = 3;
    uint8 public constant COMMITTEE_K = 2;
    uint8 public constant APPEAL_N = 5;
    uint8 public constant APPEAL_K = 3; // simple majority (README Review fixes round 2)

    // Credited(reason) codes.
    bytes32 internal constant R_REWARD = "REWARD";
    bytes32 internal constant R_FEE = "VERIFIER_FEE";
    bytes32 internal constant R_FEE_REFUND = "FEE_REFUND";
    bytes32 internal constant R_REFUND = "JOB_REFUND";
    bytes32 internal constant R_CLAIM_BOND = "CLAIM_BOND_RETURN";
    bytes32 internal constant R_CLAIM_BOND_FORFEIT = "CLAIM_BOND_FORFEIT";
    bytes32 internal constant R_APPEAL_BOND = "APPEAL_BOND_RETURN";
    bytes32 internal constant R_APPEAL_BOND_FORFEIT = "APPEAL_BOND_FORFEIT";
    bytes32 internal constant R_TESTS_BOND = "TESTS_BOND";
    bytes32 internal constant R_ROUTE_FAILED = "ROUTE_FAILED";

    // --------------------------------------------------------------- immutables
    address public immutable asset; // address(0) = native ETH
    IBondRegistry public immutable registry;
    IVerifierPanel public immutable panel;
    IReputationLedger public immutable ledger;
    address public immutable relaySink; // 0 = disabled
    uint256 public immutable capMultiplier;
    uint256 public immutable earnedCapBps;
    uint256 public immutable minLock;
    uint8 public immutable maxLiveSubs;

    // ------------------------------------------------------------------ storage
    struct Job {
        address payer;
        address controller;
        address refundTo;
        uint128 reward;
        uint128 verifierFee;
        uint128 claimBond;
        uint128 appealBond;
        uint128 testsBond;
        bytes32 termsHash;
        bytes32 hiddenTestsHash;
        uint64 deadline;
        uint64 cancelAt;
        uint64 completedAt;
        PassTypes.Windows w;
        PassTypes.JobStatus status;
        uint256 baselineRound;
        uint32 liveSubs;
        uint256 winner;
        uint256[] subs;
        // Additions to the spec struct (see README deviations).
        bytes32 buyerOp; // operatorOf(controller) at post time, the ledger key
        bool testsSettled; // testsBond already paid out (or zero)
        uint32 scan; // claim-priority pointer: subs[0..scan) are terminal
        uint64 scanAt; // latest time a sub in subs[0..scan) became terminal
        uint256 lastFail; // latest FailedFinal sub of a job with hidden tests (0 = none)
    }

    struct Sub {
        uint256 jobId;
        address provider;
        bytes32 ciphertextHash;
        bytes32 keyCommit;
        PassTypes.SubStatus status;
        uint8 verdict; // final pass-class or FAIL verdict (round 1, or round 2 after an overturn)
        uint256 round1;
        uint256 round2;
        address appellant;
        uint64 challengeEnd; // challenge end when Passed, appeal end when Failed
        uint64 claimDeadline;
        uint128 feesHeld; // seat fees of the currently unsettled round
        uint128 feesPaid; // fees the provider paid that were credited to verifiers
        uint64 doneAt; // when the submission became terminal (0 while live)
    }

    mapping(uint256 => Job) internal jobs;
    mapping(uint256 => Sub) internal subs;
    mapping(uint256 => uint256) public roundJob; // panel roundId => jobId
    // jobId => provider => has a live submission (one per provider per job).
    mapping(uint256 => mapping(address => bool)) public liveSubOf;
    mapping(address => uint256) public owed;
    uint256 public jobCount;
    uint256 public subCount;
    uint256 private locked_ = 1;

    // ------------------------------------------------------------------- events
    event JobPosted(
        uint256 indexed jobId,
        address indexed payer,
        address indexed controller,
        address refundTo,
        bytes32 termsHash,
        string termsCID,
        uint128 reward,
        uint128 verifierFee,
        uint128 claimBond,
        uint128 appealBond,
        uint128 testsBond,
        bytes32 hiddenTestsHash,
        uint64 deadline,
        PassTypes.Windows windows
    );
    event BaselineTallied(uint256 indexed jobId, uint8 outcome);
    event Submitted(
        uint256 indexed subId,
        uint256 indexed jobId,
        address indexed provider,
        bytes32 ciphertextHash,
        bytes32 keyCommit,
        string patchCID,
        uint256 roundId
    );
    event KeySealed(uint256 indexed subId, uint256 indexed roundId, bytes[] envelopes);
    event TestsShared(uint256 indexed roundId, bytes[] envelopes);
    event Tallied(uint256 indexed subId, uint8 outcome);
    event Appealed(uint256 indexed subId, address indexed appellant, uint256 roundId);
    event AppealTallied(uint256 indexed subId, uint8 outcome, bool overturned);
    event Completed(uint256 indexed jobId, uint256 indexed subId, address indexed provider, bytes32 key, uint256 reward);
    event Lapsed(uint256 indexed subId);
    event FailFinal(uint256 indexed subId);
    event CancelRequested(uint256 indexed jobId, uint64 cancelAt);
    event Cancelled(uint256 indexed jobId);
    event Expired(uint256 indexed jobId);
    event HiddenTestsRevealed(uint256 indexed jobId, bytes32 salt, bytes32 bundleSha256, string bundleCID);
    event TestsBondForfeited(uint256 indexed jobId);
    event Credited(address indexed account, uint256 amount, bytes32 reason);
    event Withdrawn(address indexed account, address indexed to, uint256 amount);
    event RouteFailed(address indexed account, uint256 amount);

    // ------------------------------------------------------------------- errors
    error Reentrancy();
    error BadConfig();
    error BadParams();
    error BadWindows();
    error BadDeadline();
    error BadValue();
    error FeeToken();
    error TransferFailed();
    error BadStatus();
    error NotController();
    error NotProvider();
    error NotAppellant();
    error TooEarly();
    error TooLate();
    error TooManySubs();
    error NotEligible();
    error SameOperator();
    error OverCap();
    error BadKey();
    error NotFirst();
    error NoRound();
    error BadHidden();
    error NothingOwed();
    error NoRelay();

    modifier nonReentrant() {
        if (locked_ != 1) revert Reentrancy();
        locked_ = 2;
        _;
        locked_ = 1;
    }

    constructor(
        address asset_,
        address registry_,
        address panel_,
        address ledger_,
        address relaySink_,
        uint256 capMultiplier_,
        uint256 earnedCapBps_,
        uint256 minLock_,
        uint8 maxLiveSubs_
    ) {
        if (registry_ == address(0) || panel_ == address(0) || ledger_ == address(0)) revert BadConfig();
        if (relaySink_ != address(0) && asset_ != address(0)) revert BadConfig();
        if (maxLiveSubs_ == 0 || capMultiplier_ == 0) revert BadConfig();
        asset = asset_;
        registry = IBondRegistry(registry_);
        panel = IVerifierPanel(panel_);
        ledger = IReputationLedger(ledger_);
        relaySink = relaySink_;
        capMultiplier = capMultiplier_;
        earnedCapBps = earnedCapBps_;
        minLock = minLock_;
        maxLiveSubs = maxLiveSubs_;
    }

    // ===================================================================== jobs

    function postJob(PassTypes.JobParams calldata p) external payable nonReentrant returns (uint256 jobId) {
        if (p.reward == 0 || p.verifierFee == 0 || p.appealBond < p.verifierFee) revert BadParams();
        if ((p.testsBond == 0) != (p.hiddenTestsHash == bytes32(0))) revert BadHidden();
        PassTypes.Windows calldata w = p.windows;
        if (
            w.commit < MIN_VOTE_WINDOW || w.commit > MAX_VOTE_WINDOW || w.reveal < MIN_VOTE_WINDOW
                || w.reveal > MAX_VOTE_WINDOW || w.challenge < MIN_CHALLENGE || w.challenge > MAX_CHALLENGE
                || w.claim < MIN_CHALLENGE || w.claim > MAX_CHALLENGE
        ) revert BadWindows();
        if (
            p.deadline > block.timestamp + MAX_JOB_LIFETIME
                || p.deadline < block.timestamp + uint256(w.commit) + w.reveal + 1 hours
        ) revert BadDeadline();

        uint256 fees = uint256(p.verifierFee) * COMMITTEE_N;
        _pull(uint256(p.reward) + p.testsBond + fees);

        jobId = ++jobCount;
        Job storage j = jobs[jobId];
        j.payer = msg.sender;
        j.controller = p.controller == address(0) ? msg.sender : p.controller;
        j.refundTo = p.refundTo == address(0) ? msg.sender : p.refundTo;
        j.reward = p.reward;
        j.verifierFee = p.verifierFee;
        j.claimBond = p.claimBond;
        j.appealBond = p.appealBond;
        j.testsBond = p.testsBond;
        j.testsSettled = p.testsBond == 0;
        j.termsHash = p.termsHash;
        j.hiddenTestsHash = p.hiddenTestsHash;
        j.deadline = p.deadline;
        j.w = w;
        j.status = PassTypes.JobStatus.Baseline;
        j.buyerOp = registry.operatorOf(j.controller);

        bytes32[] memory ex = new bytes32[](6);
        ex[0] = registry.operatorOf(msg.sender);
        ex[1] = j.buyerOp;
        ex[2] = registry.operatorOf(j.refundTo);
        ex[3] = _b(msg.sender);
        ex[4] = _b(j.controller);
        ex[5] = _b(j.refundTo);
        uint256 r = panel.openRound(
            PassTypes.BASELINE_SUBREF_BASE + jobId,
            COMMITTEE_N,
            COMMITTEE_K,
            _lockPerSeat(p.reward, COMMITTEE_K),
            j.refundTo,
            ex,
            0,
            w.commit,
            w.reveal,
            0
        );
        j.baselineRound = r;
        roundJob[r] = jobId;

        ledger.recordBuyer(j.buyerOp, jobId, PassTypes.REP_POSTED, p.reward);
        emit JobPosted(
            jobId,
            msg.sender,
            j.controller,
            j.refundTo,
            p.termsHash,
            p.termsCID,
            p.reward,
            p.verifierFee,
            p.claimBond,
            p.appealBond,
            p.testsBond,
            p.hiddenTestsHash,
            p.deadline,
            w
        );
    }

    function tallyBaseline(uint256 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (j.status != PassTypes.JobStatus.Baseline) revert BadStatus();
        uint256 r = j.baselineRound;
        (uint8 outcome, address[] memory majority) = _resolve(r);
        _settleFees(j.verifierFee, COMMITTEE_N, majority, j.refundTo);
        if (outcome != PassTypes.OUT_NO_POOL) panel.release(r);
        if (outcome == PassTypes.OUT_FAIL) {
            j.status = PassTypes.JobStatus.Open;
        } else {
            j.status = PassTypes.JobStatus.BadJob;
            _refundJob(j);
            // Only a quorum verdict that the tests already pass or are flaky
            // is the buyer's fault. NO_QUORUM and NO_POOL are not recorded.
            if (outcome != PassTypes.OUT_NO_QUORUM && outcome != PassTypes.OUT_NO_POOL) {
                ledger.recordBuyer(j.buyerOp, jobId, PassTypes.REP_BAD_JOB, j.reward);
            }
        }
        emit BaselineTallied(jobId, outcome);
    }

    function requestCancel(uint256 jobId) external {
        Job storage j = jobs[jobId];
        if (msg.sender != j.controller) revert NotController();
        if (j.status != PassTypes.JobStatus.Open) revert BadStatus();
        if (j.cancelAt != 0) revert BadStatus();
        uint64 at = uint64(block.timestamp) + CANCEL_COOLDOWN;
        j.cancelAt = at;
        emit CancelRequested(jobId, at);
    }

    function finalizeCancel(uint256 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (j.status != PassTypes.JobStatus.Open || j.cancelAt == 0) revert BadStatus();
        if (block.timestamp < j.cancelAt || j.liveSubs != 0) revert TooEarly();
        j.status = PassTypes.JobStatus.Cancelled;
        _refundJob(j);
        ledger.recordBuyer(j.buyerOp, jobId, PassTypes.REP_CANCELLED, j.reward);
        emit Cancelled(jobId);
    }

    function refundExpired(uint256 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (j.status != PassTypes.JobStatus.Open) revert BadStatus();
        if (block.timestamp < j.deadline || j.liveSubs != 0) revert TooEarly();
        j.status = PassTypes.JobStatus.Expired;
        _refundJob(j);
        ledger.recordBuyer(j.buyerOp, jobId, PassTypes.REP_EXPIRED, j.reward);
        emit Expired(jobId);
    }

    function revealHiddenTests(uint256 jobId, bytes32 salt, bytes32 bundleSha256, string calldata bundleCID)
        external
        nonReentrant
    {
        Job storage j = jobs[jobId];
        if (msg.sender != j.controller) revert NotController();
        // Completed, Cancelled or Expired (completedAt is when it ended).
        if (j.status < PassTypes.JobStatus.Completed || j.hiddenTestsHash == bytes32(0)) revert BadStatus();
        if (block.timestamp > uint256(j.completedAt) + HIDDEN_REVEAL_WINDOW) revert TooLate();
        if (keccak256(abi.encode(salt, bundleSha256)) != j.hiddenTestsHash) revert BadHidden();
        if (!j.testsSettled) {
            j.testsSettled = true;
            _credit(j.refundTo, j.testsBond, R_TESTS_BOND);
        }
        emit HiddenTestsRevealed(jobId, salt, bundleSha256, bundleCID);
    }

    function forfeitTestsBond(uint256 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (j.status < PassTypes.JobStatus.Completed || j.testsSettled) revert BadStatus();
        if (block.timestamp <= uint256(j.completedAt) + HIDDEN_REVEAL_WINDOW) revert TooEarly();
        j.testsSettled = true;
        // Completed: the winner. Cancelled or Expired with a failed
        // submission: the provider of the latest FailedFinal submission.
        uint256 to = j.status == PassTypes.JobStatus.Completed ? j.winner : j.lastFail;
        _credit(subs[to].provider, j.testsBond, R_TESTS_BOND);
        ledger.recordBuyer(j.buyerOp, jobId, PassTypes.REP_TESTS_UNREVEALED, j.testsBond);
        emit TestsBondForfeited(jobId);
    }

    // ============================================================== submissions

    function submit(uint256 jobId, bytes32 ciphertextHash, bytes32 keyCommit, string calldata patchCID)
        external
        payable
        nonReentrant
        returns (uint256 subId)
    {
        Job storage j = jobs[jobId];
        if (j.status != PassTypes.JobStatus.Open) revert BadStatus();
        if (block.timestamp >= j.deadline) revert TooLate();
        if (j.cancelAt != 0 && block.timestamp >= j.cancelAt) revert TooLate();
        if (j.liveSubs >= maxLiveSubs || liveSubOf[jobId][msg.sender]) revert TooManySubs();
        if (!registry.isProvider(msg.sender)) revert NotEligible();
        bytes32[] memory ex = _parties(j, msg.sender);
        if (ex[3] == ex[0] || ex[3] == ex[1] || ex[3] == ex[2]) revert SameOperator();
        if (capOf(msg.sender) < j.reward) revert OverCap();

        uint128 fees = j.verifierFee * COMMITTEE_N;
        _pull(uint256(fees) + j.claimBond);

        subId = ++subCount;
        Sub storage s = subs[subId];
        s.jobId = jobId;
        s.provider = msg.sender;
        s.ciphertextHash = ciphertextHash;
        s.keyCommit = keyCommit;
        s.status = PassTypes.SubStatus.Drawing;
        s.feesHeld = fees;
        j.subs.push(subId);
        j.liveSubs += 1;
        liveSubOf[jobId][msg.sender] = true;

        // reserve = APPEAL_N: draw only when an appeal could still be drawn.
        uint256 r = panel.openRound(
            subId,
            COMMITTEE_N,
            COMMITTEE_K,
            _lockPerSeat(j.reward, COMMITTEE_K),
            msg.sender,
            ex,
            0,
            j.w.commit,
            j.w.reveal,
            APPEAL_N
        );
        s.round1 = r;
        roundJob[r] = jobId;
        emit Submitted(subId, jobId, msg.sender, ciphertextHash, keyCommit, patchCID, r);
    }

    /// Provider publishes K sealed to each drawn member of round 1 or 2. Emit only.
    function sealKey(uint256 subId, uint8 round, bytes[] calldata envelopes) external {
        Sub storage s = subs[subId];
        if (msg.sender != s.provider) revert NotProvider();
        uint256 r = round == 1 ? s.round1 : round == 2 ? s.round2 : 0;
        if (r == 0) revert NoRound();
        emit KeySealed(subId, r, envelopes);
    }

    /// Controller publishes the hidden-test bundle key sealed to each member. Emit only.
    function shareTests(uint256 roundId, bytes[] calldata envelopes) external {
        uint256 jobId = roundJob[roundId];
        if (jobId == 0) revert NoRound();
        if (msg.sender != jobs[jobId].controller) revert NotController();
        emit TestsShared(roundId, envelopes);
    }

    function tally(uint256 subId) external nonReentrant {
        Sub storage s = subs[subId];
        if (s.status != PassTypes.SubStatus.Drawing && s.status != PassTypes.SubStatus.Voting) revert BadStatus();
        Job storage j = jobs[s.jobId];
        uint256 r = s.round1;
        (uint8 outcome, address[] memory majority) = _resolve(r);
        uint128 paid = _settleFees(j.verifierFee, COMMITTEE_N, majority, s.provider);
        s.feesHeld = 0;
        s.feesPaid += paid;

        if (outcome == PassTypes.OUT_PASS || outcome == PassTypes.OUT_PASS_PUBLIC_ONLY) {
            s.status = PassTypes.SubStatus.Passed;
            s.verdict = outcome;
            uint64 ce = uint64(block.timestamp) + j.w.challenge;
            s.challengeEnd = ce;
            s.claimDeadline = ce + j.w.claim;
        } else if (outcome == PassTypes.OUT_FAIL) {
            s.status = PassTypes.SubStatus.Failed;
            s.verdict = outcome;
            s.challengeEnd = uint64(block.timestamp) + j.w.challenge;
        } else {
            // FLAKY, NO_QUORUM or NO_POOL: inconclusive, claimBond back.
            if (outcome != PassTypes.OUT_NO_POOL) panel.release(r);
            s.status = PassTypes.SubStatus.Inconclusive;
            _credit(s.provider, j.claimBond, R_CLAIM_BOND);
            _terminate(j, s);
            ledger.recordProvider(
                s.provider, s.jobId, subId, j.buyerOp, PassTypes.REP_INCONCLUSIVE, j.reward, s.feesPaid
            );
        }
        emit Tallied(subId, outcome);
    }

    function appeal(uint256 subId) external payable nonReentrant {
        Sub storage s = subs[subId];
        Job storage j = jobs[s.jobId];
        if (j.status != PassTypes.JobStatus.Open || s.round2 != 0) revert BadStatus();
        if (s.status == PassTypes.SubStatus.Passed) {
            if (msg.sender != j.controller) revert NotAppellant();
        } else if (s.status == PassTypes.SubStatus.Failed) {
            if (msg.sender != s.provider) revert NotAppellant();
        } else {
            revert BadStatus();
        }
        if (block.timestamp >= s.challengeEnd) revert TooLate();

        uint128 fees = j.verifierFee * APPEAL_N;
        _pull(uint256(fees) + j.appealBond);

        s.status = PassTypes.SubStatus.Appealed;
        s.appellant = msg.sender;
        s.feesHeld = fees;
        uint256 r = panel.openRound(
            subId,
            APPEAL_N,
            APPEAL_K,
            _lockPerSeat(j.reward, APPEAL_K),
            msg.sender,
            _parties(j, s.provider),
            s.round1,
            j.w.commit,
            j.w.reveal,
            0
        );
        s.round2 = r;
        roundJob[r] = s.jobId;
        emit Appealed(subId, msg.sender, r);
    }

    function tallyAppeal(uint256 subId) external nonReentrant {
        Sub storage s = subs[subId];
        if (s.status != PassTypes.SubStatus.Appealed) revert BadStatus();
        Job storage j = jobs[s.jobId];
        address appellant = s.appellant;
        bool byController = appellant != s.provider;
        uint256 r2 = s.round2;
        (uint8 outcome, address[] memory majority) = _resolve(r2);
        uint128 paid = _settleFees(j.verifierFee, APPEAL_N, majority, appellant);
        s.feesHeld = 0;
        if (!byController) s.feesPaid += paid;

        bool r1Pass = _passClass(s.verdict);
        bool definite = outcome == PassTypes.OUT_FAIL || _passClass(outcome);
        bool overturned = definite && _passClass(outcome) != r1Pass;
        if (overturned) {
            // Restitution is the appeal fees the appellant actually lost
            // (paid), so an overturn never pays more than it cost. The rest
            // of each wrong lock is burned only when neither verdict is
            // PASS_PUBLIC_ONLY: then both rounds judged the same inputs and
            // the appellant cannot have caused the overturn by withholding
            // an input (README Review fixes round 2).
            panel.slashMajority(
                s.round1, appellant, paid, s.verdict != PassTypes.OUT_PASS_PUBLIC_ONLY && outcome != PassTypes.OUT_PASS_PUBLIC_ONLY
            );
            _credit(appellant, j.appealBond, R_APPEAL_BOND);
            s.verdict = outcome;
        } else if (definite) {
            // Upheld: the bond goes to the counterparty.
            _credit(byController ? s.provider : j.refundTo, j.appealBond, R_APPEAL_BOND_FORFEIT);
        } else {
            // NO_QUORUM, FLAKY or NO_POOL: status quo, bond back.
            _credit(appellant, j.appealBond, R_APPEAL_BOND);
        }
        panel.release(s.round1);
        if (outcome != PassTypes.OUT_NO_POOL) panel.release(r2);

        if (definite) {
            bool appellantWon = overturned;
            if (byController) {
                ledger.recordBuyer(
                    j.buyerOp, s.jobId, appellantWon ? PassTypes.REP_APPEAL_WON : PassTypes.REP_APPEAL_LOST, j.appealBond
                );
            }
            // Provider: wins when its own appeal overturns or the buyer's is upheld.
            bool providerWon = byController ? !appellantWon : appellantWon;
            ledger.recordProvider(
                s.provider,
                s.jobId,
                subId,
                j.buyerOp,
                providerWon ? PassTypes.REP_APPEAL_WON : PassTypes.REP_APPEAL_LOST,
                j.reward,
                s.feesPaid
            );
        }

        if (_passClass(s.verdict)) {
            s.status = PassTypes.SubStatus.Passed; // final: round2 != 0
            s.claimDeadline = uint64(block.timestamp) + j.w.claim;
        } else {
            _failFinal(subId, s, j);
        }
        emit AppealTallied(subId, outcome, overturned);
    }

    function claim(uint256 subId, bytes32 key) external nonReentrant {
        Sub storage s = subs[subId];
        if (msg.sender != s.provider) revert NotProvider();
        if (s.status != PassTypes.SubStatus.Passed) revert BadStatus();
        if (s.round2 == 0 && block.timestamp < s.challengeEnd) revert TooEarly();
        Job storage j = jobs[s.jobId];
        if (j.status != PassTypes.JobStatus.Open) revert BadStatus();
        if (keccak256(abi.encodePacked(key)) != s.keyCommit) revert BadKey();
        // Claim priority: every earlier submission must be terminal.
        if (_head(j) != subId) revert NotFirst();
        if (block.timestamp > _claimBy(j, s)) revert TooLate();

        j.status = PassTypes.JobStatus.Completed;
        j.completedAt = uint64(block.timestamp);
        j.winner = subId;
        s.status = PassTypes.SubStatus.Claimed;
        _terminate(j, s);
        uint256 reward = j.reward;
        _credit(s.provider, reward, R_REWARD);
        _credit(s.provider, j.claimBond, R_CLAIM_BOND);
        if (s.verdict == PassTypes.OUT_PASS_PUBLIC_ONLY && !j.testsSettled) {
            j.testsSettled = true;
            _credit(s.provider, j.testsBond, R_TESTS_BOND);
        }
        if (s.round2 == 0) panel.release(s.round1);
        ledger.recordProvider(s.provider, s.jobId, subId, j.buyerOp, PassTypes.REP_COMPLETED, reward, s.feesPaid);
        ledger.recordBuyer(j.buyerOp, s.jobId, PassTypes.REP_COMPLETED, reward);
        emit Completed(s.jobId, subId, s.provider, key, reward);
    }

    /// Passed but unclaimed after its claim window: claimBond to refundTo, job
    /// stays Open. The window ends at the later of claimDeadline and w.claim
    /// after every earlier submission became terminal, and only the first
    /// live submission can lapse, so a submission never forfeits its bond
    /// for a wait it could not avoid. If the job was already completed by an
    /// earlier submission, this closes the submission at once and returns
    /// the claimBond.
    function reopenUnclaimed(uint256 subId) external nonReentrant {
        Sub storage s = subs[subId];
        if (s.status != PassTypes.SubStatus.Passed) revert BadStatus();
        Job storage j = jobs[s.jobId];
        bool jobOpen = j.status == PassTypes.JobStatus.Open;
        if (jobOpen) {
            if (_head(j) != subId) revert NotFirst();
            if (block.timestamp <= _claimBy(j, s)) revert TooEarly();
        }
        s.status = PassTypes.SubStatus.Lapsed;
        _terminate(j, s);
        if (s.round2 == 0) panel.release(s.round1);
        if (jobOpen) {
            _credit(j.refundTo, j.claimBond, R_CLAIM_BOND_FORFEIT);
            ledger.recordProvider(s.provider, s.jobId, subId, j.buyerOp, PassTypes.REP_LAPSED, j.reward, s.feesPaid);
        } else {
            _credit(s.provider, j.claimBond, R_CLAIM_BOND);
            ledger.recordProvider(
                s.provider, s.jobId, subId, j.buyerOp, PassTypes.REP_INCONCLUSIVE, j.reward, s.feesPaid
            );
        }
        emit Lapsed(subId);
    }

    /// Permissionless and resumable: move the claim-priority pointer past at
    /// most `steps` terminal submissions, so the scan in claim and
    /// reopenUnclaimed never has to cover more than one call's worth of gas.
    function advanceScan(uint256 jobId, uint256 steps) external nonReentrant {
        _walk(jobs[jobId], steps);
    }

    function finalizeFail(uint256 subId) external nonReentrant {
        Sub storage s = subs[subId];
        if (s.status != PassTypes.SubStatus.Failed) revert BadStatus();
        if (block.timestamp < s.challengeEnd) revert TooEarly();
        Job storage j = jobs[s.jobId];
        panel.release(s.round1);
        _failFinal(subId, s, j);
    }

    // ============================================================== withdrawals

    function withdraw(address to) external nonReentrant {
        uint256 amt = owed[msg.sender];
        if (amt == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        emit Withdrawn(msg.sender, to, amt);
        _push(to, amt);
    }

    /// ETH deployment only: route the caller's owed balance into its linked
    /// Relay agent through the sink. A failing route restores owed.
    function withdrawToRelay() external nonReentrant {
        if (relaySink == address(0)) revert NoRelay();
        uint256 agentId = registry.relayAgentOf(msg.sender);
        if (agentId == 0) revert NoRelay();
        uint256 amt = owed[msg.sender];
        if (amt == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        try IRelaySink(relaySink).route{value: amt}(agentId) {
            emit Withdrawn(msg.sender, relaySink, amt);
        } catch {
            owed[msg.sender] = amt;
            emit RouteFailed(msg.sender, amt);
        }
    }

    // ==================================================================== views

    function job(uint256 jobId) external view returns (Job memory) {
        return jobs[jobId];
    }

    function sub(uint256 subId) external view returns (Sub memory) {
        return subs[subId];
    }

    function subsOf(uint256 jobId) external view returns (uint256[] memory) {
        return jobs[jobId].subs;
    }

    /// Exposure cap: capMultiplier * stake + earnedCapBps * earned / 1e4.
    function capOf(address provider) public view returns (uint256) {
        (uint256 total,) = registry.stakeOf(provider);
        return capMultiplier * total + (earnedCapBps * ledger.earned(provider)) / 10_000;
    }

    /// True when a Passed submission is final (no appeal possible any more).
    function isFinalPass(uint256 subId) external view returns (bool) {
        Sub storage s = subs[subId];
        return s.status == PassTypes.SubStatus.Passed && (s.round2 != 0 || block.timestamp >= s.challengeEnd);
    }

    // ================================================================ internals

    function _resolve(uint256 roundId) internal returns (uint8 outcome, address[] memory majority) {
        (uint8 st,,,, uint64 revealEnd,) = panel.roundInfo(roundId);
        if (st != PassTypes.ROUND_NO_POOL && (st != PassTypes.ROUND_VOTING || block.timestamp <= revealEnd)) {
            revert TooEarly();
        }
        (outcome, majority,) = panel.resolve(roundId);
        if (outcome == PassTypes.OUT_NO_POOL) majority = new address[](0);
    }

    /// Escrow holds n*fee for a round. Each seat in `paidSeats` (the majority,
    /// or every revealer on NO_QUORUM) earns fee; the rest go back to refundTo.
    function _settleFees(uint128 fee, uint8 n, address[] memory paidSeats, address refundTo)
        internal
        returns (uint128 paid)
    {
        uint256 m = paidSeats.length;
        if (m > n) m = n;
        for (uint256 i; i < m; i++) {
            _credit(paidSeats[i], fee, R_FEE);
        }
        paid = uint128(m) * fee;
        _credit(refundTo, uint256(n - m) * fee, R_FEE_REFUND);
    }

    function _failFinal(uint256 subId, Sub storage s, Job storage j) internal {
        s.status = PassTypes.SubStatus.FailedFinal;
        _terminate(j, s);
        _credit(s.provider, j.claimBond, R_CLAIM_BOND);
        if (j.hiddenTestsHash != bytes32(0)) j.lastFail = subId;
        ledger.recordProvider(s.provider, s.jobId, subId, j.buyerOp, PassTypes.REP_FAILED, j.reward, s.feesPaid);
        emit FailFinal(subId);
    }

    function _terminate(Job storage j, Sub storage s) internal {
        j.liveSubs -= 1;
        s.doneAt = uint64(block.timestamp);
        liveSubOf[s.jobId][s.provider] = false;
    }

    /// The first non-terminal submission of the job (callers pass a live
    /// submission, so one exists).
    function _head(Job storage j) internal returns (uint256) {
        return j.subs[_walk(j, type(uint256).max)];
    }

    /// Advance the scan pointer past at most `steps` terminal submissions,
    /// folding their terminal times into scanAt, and save the progress.
    function _walk(Job storage j, uint256 steps) internal returns (uint256 i) {
        i = j.scan;
        uint256 end = j.subs.length;
        uint64 at = j.scanAt;
        for (; steps != 0 && i < end; --steps) {
            Sub storage x = subs[j.subs[i]];
            if (!_isTerminal(x.status)) break;
            if (x.doneAt > at) at = x.doneAt;
            ++i;
        }
        j.scan = uint32(i);
        j.scanAt = at;
    }

    /// End of the claim window of the head submission `s`.
    function _claimBy(Job storage j, Sub storage s) internal view returns (uint256) {
        uint256 a = s.claimDeadline;
        uint256 b = uint256(j.scanAt) + j.w.claim;
        return a > b ? a : b;
    }

    function _b(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    /// Refund the reward. The testsBond is refunded too, unless a submission
    /// of this job failed while hidden tests were committed: then the buyer
    /// must reveal the hidden tests within HIDDEN_REVEAL_WINDOW of now to get
    /// it back (revealHiddenTests), else it is forfeited (forfeitTestsBond).
    function _refundJob(Job storage j) internal {
        uint256 amt = j.reward;
        if (j.lastFail == 0) {
            amt += j.testsBond;
            j.testsSettled = true;
        } else {
            j.completedAt = uint64(block.timestamp);
        }
        _credit(j.refundTo, amt, R_REFUND);
    }

    /// Party operators (0..3) and party addresses (4..7): the panel excludes
    /// a candidate whose address or snapshot operator matches any of them.
    function _parties(Job storage j, address provider) internal view returns (bytes32[] memory ex) {
        ex = new bytes32[](8);
        ex[0] = registry.operatorOf(j.payer);
        ex[1] = registry.operatorOf(j.controller);
        ex[2] = registry.operatorOf(j.refundTo);
        ex[3] = registry.operatorOf(provider);
        ex[4] = _b(j.payer);
        ex[5] = _b(j.controller);
        ex[6] = _b(j.refundTo);
        ex[7] = _b(provider);
    }

    function _lockPerSeat(uint128 reward, uint8 k) internal view returns (uint128) {
        uint256 l = (uint256(reward) + k - 1) / k;
        return uint128(l > minLock ? l : minLock);
    }

    function _passClass(uint8 v) internal pure returns (bool) {
        return v == PassTypes.OUT_PASS || v == PassTypes.OUT_PASS_PUBLIC_ONLY;
    }

    function _isTerminal(PassTypes.SubStatus st) internal pure returns (bool) {
        return st == PassTypes.SubStatus.Claimed || st == PassTypes.SubStatus.Lapsed
            || st == PassTypes.SubStatus.FailedFinal || st == PassTypes.SubStatus.Inconclusive;
    }

    function _credit(address to, uint256 amt, bytes32 reason) internal {
        if (amt == 0) return;
        owed[to] += amt;
        emit Credited(to, amt, reason);
    }

    /// Exact funding: ETH must equal msg.value; ERC-20 must arrive in full.
    function _pull(uint256 amt) internal {
        if (asset == address(0)) {
            if (msg.value != amt) revert BadValue();
            return;
        }
        if (msg.value != 0) revert BadValue();
        if (amt == 0) return;
        uint256 before = _balance();
        (bool ok, bytes memory ret) =
            asset.call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amt)); // transferFrom
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || (ret.length == 0 && asset.code.length == 0)) {
            revert TransferFailed();
        }
        if (_balance() - before != amt) revert FeeToken();
    }

    function _push(address to, uint256 amt) internal {
        if (asset == address(0)) {
            (bool ok,) = to.call{value: amt}("");
            if (!ok) revert TransferFailed();
        } else {
            (bool ok, bytes memory ret) = asset.call(abi.encodeWithSelector(0xa9059cbb, to, amt)); // transfer
            if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        }
    }

    function _balance() internal view returns (uint256 b) {
        (bool ok, bytes memory ret) = asset.staticcall(abi.encodeWithSelector(0x70a08231, address(this))); // balanceOf
        if (!ok || ret.length < 32) revert TransferFailed();
        b = abi.decode(ret, (uint256));
    }
}
