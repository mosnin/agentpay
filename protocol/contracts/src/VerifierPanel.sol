// SPDX-License-Identifier: MIT
// PassPay VerifierPanel: stake-weighted, operator-distinct committee draws
// from a future blockhash, onchain commit and reveal, and k-of-n resolution.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// The panel holds no funds. It locks, unlocks and slashes verifier stake in
// the immutable BondRegistry and records verifier outcomes in the immutable
// ReputationLedger. Only the immutable escrow can open, resolve, release or
// slash a round. draw, reanchor, abandon, commitVote and revealVote are
// permissionless (votes are member-only).
//
// Draw algorithm (deterministic from the seed, gas bounded):
//   seed   = keccak256(abi.encode(blockhash(anchor), roundId))
//   cands  = listed verifiers (at most maxVerifiers <= 128) with
//            freeStake >= lockPerSeat, operator not in excludeOps, and
//            neither the address nor its operator a member of excludeRound
//   if distinct operators among cands < max(minPool, n): NoPool
//   for i in 0..n-1:
//     total = sum of weights still in play (weight = free stake)
//     r     = uint256(keccak256(abi.encode(seed, i))) % total
//     pick  = first candidate whose running weight sum exceeds r
//     remove every candidate sharing pick's operator
// Cost is O(n * m) for m candidates (memory hash sets make exclusion and
// operator-dedup lookups O(1) on average), with m <= 128 and n <= MAX_SEATS.
pragma solidity 0.8.30;

import "./PassTypes.sol";

interface IBondRegistrySnapshot {
    function verifierSnapshot()
        external
        view
        returns (address[] memory addrs, uint256[] memory free, bytes32[] memory ops);
}

contract VerifierPanel is IVerifierPanel {
    struct Round {
        uint256 subRef;
        address payer;
        uint8 n;
        uint8 k;
        uint8 status; // PassTypes.ROUND_*
        uint8 outcome; // PassTypes.OUT_*
        uint64 anchorBlock;
        uint64 createdAt;
        uint64 commitEnd;
        uint64 revealEnd;
        uint32 commitWindow;
        uint32 revealWindow;
        uint128 lockPerSeat;
        uint256 excludeRound;
        address[] members;
        bytes32[] excludeOps;
    }

    struct Vote {
        bytes32 commit;
        uint8 verdict;
        bytes32 resultHash;
        bool revealed;
        bool member;
        bool majority;
        uint128 seatLocked; // stake of this seat still locked in the registry
    }

    uint64 public constant DRAW_DELAY = 2;
    uint256 public constant BLOCKHASH_WINDOW = 256;
    uint256 public constant MAX_SEATS = 16;
    uint256 public constant MAX_EXCLUDE_OPS = 32;
    // Open-addressing memory hash sets used by the sampler. Sizes are powers
    // of two and at least twice the most keys they can hold: exclusions hold
    // at most MAX_EXCLUDE_OPS + 2 * MAX_SEATS keys, operators at most 128.
    uint256 internal constant EXCLUDE_SET_SIZE = 128;
    uint256 internal constant SEEN_SET_SIZE = 256;

    IBondRegistry public immutable registry;
    address public immutable escrow;
    IReputationLedger public immutable ledger;
    uint256 public immutable minPool;
    uint64 public immutable drawTimeout;

    mapping(uint256 => Round) internal rounds;
    mapping(uint256 => mapping(address => Vote)) internal votes;
    uint256 public roundCount;

    uint256 private _lock = 1;

    event RoundOpened(uint256 indexed roundId, uint256 indexed subRef, uint8 n, uint8 k, uint64 anchorBlock);
    event Drawn(uint256 indexed roundId, address[] members, uint64 commitEnd, uint64 revealEnd);
    event Reanchored(uint256 indexed roundId, uint64 anchorBlock);
    event NoPool(uint256 indexed roundId);
    event VoteCommitted(uint256 indexed roundId, address indexed voter);
    event VoteRevealed(uint256 indexed roundId, address indexed voter, uint8 verdict, bytes32 resultHash);
    event Resolved(uint256 indexed roundId, uint8 outcome, address[] majority);
    event Released(uint256 indexed roundId);
    event MajoritySlashed(uint256 indexed roundId, address indexed to, uint256 total);
    // Shaped after ERC-8004 Validation.
    event ValidationRequested(uint256 indexed roundId, uint256 indexed subject, bytes32 requestHash);
    event ValidationResponded(uint256 indexed roundId, address indexed verifier, uint8 response, bytes32 resultHash);

    error BadConfig();
    error NotEscrow();
    error BadRound();
    error BadParams();
    error WrongStatus();
    error TooEarly();
    error AnchorExpired();
    error NotExpired();
    error NotMember();
    error AlreadyCommitted();
    error NotCommitted();
    error AlreadyRevealed();
    error CommitClosed();
    error RevealClosed();
    error BadVerdict();
    error BadReveal();
    error AlreadyResolved();
    error Reentrancy();

    modifier onlyEscrow() {
        if (msg.sender != escrow) revert NotEscrow();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address registry_, address escrow_, address ledger_, uint256 minPool_, uint64 drawTimeout_) {
        if (registry_ == address(0) || escrow_ == address(0) || ledger_ == address(0)) revert BadConfig();
        if (minPool_ == 0 || drawTimeout_ == 0) revert BadConfig();
        registry = IBondRegistry(registry_);
        escrow = escrow_;
        ledger = IReputationLedger(ledger_);
        minPool = minPool_;
        drawTimeout = drawTimeout_;
    }

    // ------------------------------------------------------------------
    // Escrow-only round management
    // ------------------------------------------------------------------

    function openRound(
        uint256 subRef,
        uint8 n,
        uint8 k,
        uint128 lockPerSeat,
        address payer,
        bytes32[] calldata excludeOps,
        uint256 excludeRound,
        uint32 commitWindow,
        uint32 revealWindow
    ) external onlyEscrow returns (uint256 roundId) {
        if (n == 0 || n > MAX_SEATS || k == 0 || k > n || 2 * uint256(k) <= n) revert BadParams();
        if (lockPerSeat == 0 || payer == address(0)) revert BadParams();
        if (commitWindow == 0 || revealWindow == 0) revert BadParams();
        if (excludeOps.length > MAX_EXCLUDE_OPS) revert BadParams();
        if (excludeRound != 0 && excludeRound > roundCount) revert BadRound();

        roundId = ++roundCount;
        Round storage r = rounds[roundId];
        r.subRef = subRef;
        r.payer = payer;
        r.n = n;
        r.k = k;
        r.status = PassTypes.ROUND_PENDING;
        uint64 anchor = uint64(block.number) + DRAW_DELAY;
        r.anchorBlock = anchor;
        r.createdAt = uint64(block.timestamp);
        r.commitWindow = commitWindow;
        r.revealWindow = revealWindow;
        r.lockPerSeat = lockPerSeat;
        r.excludeRound = excludeRound;
        for (uint256 i; i < excludeOps.length; ++i) r.excludeOps.push(excludeOps[i]);

        emit RoundOpened(roundId, subRef, n, k, anchor);
        emit ValidationRequested(roundId, subRef, requestHashOf(roundId));
    }

    /// @notice Resolve a round. Non-revealers lose their full seat lock to the
    /// round payer. Revealers outside the quorum (and every revealer on
    /// NO_QUORUM) are unlocked. Quorum members keep their locks until release
    /// or slashMajority.
    /// @return outcome PassTypes.OUT_*
    /// @return majority the seats that earn the fee: quorum members for a
    ///         definite outcome, every revealer on NO_QUORUM, empty on NO_POOL
    /// @return others every other member (revealers outside the quorum and
    ///         non-revealers); empty on NO_QUORUM revealers-only rounds
    function resolve(uint256 roundId)
        external
        onlyEscrow
        nonReentrant
        returns (uint8 outcome, address[] memory majority, address[] memory others)
    {
        Round storage r = _round(roundId);
        if (r.outcome != PassTypes.OUT_NONE) revert AlreadyResolved();

        if (r.status == PassTypes.ROUND_PENDING) {
            // An undrawn round past its draw timeout resolves as NO_POOL.
            if (block.timestamp <= uint256(r.createdAt) + drawTimeout) revert WrongStatus();
            r.status = PassTypes.ROUND_NO_POOL;
            emit NoPool(roundId);
        }
        if (r.status == PassTypes.ROUND_NO_POOL) {
            r.outcome = PassTypes.OUT_NO_POOL;
            emit Resolved(roundId, PassTypes.OUT_NO_POOL, majority);
            return (PassTypes.OUT_NO_POOL, majority, others);
        }
        if (r.status != PassTypes.ROUND_VOTING) revert WrongStatus();
        if (block.timestamp <= r.revealEnd) revert TooEarly();

        address[] memory mem = r.members;
        uint256 len = mem.length;
        uint256[5] memory counts;
        for (uint256 i; i < len; ++i) {
            Vote storage v = votes[roundId][mem[i]];
            if (v.revealed) counts[v.verdict] += 1;
        }
        outcome = PassTypes.OUT_NO_QUORUM;
        for (uint8 verdict = 1; verdict <= 4; ++verdict) {
            if (counts[verdict] >= r.k) {
                outcome = verdict; // verdict codes equal OUT_PASS..OUT_FLAKY
                break;
            }
        }

        uint256 paid;
        if (outcome == PassTypes.OUT_NO_QUORUM) {
            paid = counts[1] + counts[2] + counts[3] + counts[4];
        } else {
            paid = counts[outcome];
        }
        majority = new address[](paid);
        others = new address[](len - paid);
        uint256 mi;
        uint256 oi;
        address payer = r.payer;

        r.status = PassTypes.ROUND_RESOLVED;
        r.outcome = outcome;

        for (uint256 i; i < len; ++i) {
            address a = mem[i];
            Vote storage v = votes[roundId][a];
            uint128 seat = v.seatLocked;
            if (!v.revealed) {
                others[oi++] = a;
                v.seatLocked = 0;
                if (seat != 0) registry.slashLocked(a, seat, payer);
                ledger.recordVerifier(a, roundId, PassTypes.VREP_NON_REVEAL);
            } else if (outcome != PassTypes.OUT_NO_QUORUM && v.verdict == outcome) {
                majority[mi++] = a;
                v.majority = true;
                ledger.recordVerifier(a, roundId, PassTypes.VREP_MAJORITY);
            } else {
                if (outcome == PassTypes.OUT_NO_QUORUM) majority[mi++] = a;
                else others[oi++] = a;
                v.seatLocked = 0;
                if (seat != 0) registry.unlock(a, seat);
                ledger.recordVerifier(a, roundId, PassTypes.VREP_MINORITY);
            }
        }
        emit Resolved(roundId, outcome, majority);
    }

    /// @notice Unlock every remaining seat lock of a resolved round.
    /// A no-op for rounds already released or that never drew a committee.
    function release(uint256 roundId) external onlyEscrow nonReentrant {
        Round storage r = _round(roundId);
        if (r.status == PassTypes.ROUND_RELEASED || r.status == PassTypes.ROUND_NO_POOL) return;
        if (r.status != PassTypes.ROUND_RESOLVED) revert WrongStatus();
        r.status = PassTypes.ROUND_RELEASED;
        address[] memory mem = r.members;
        for (uint256 i; i < mem.length; ++i) {
            Vote storage v = votes[roundId][mem[i]];
            uint128 seat = v.seatLocked;
            if (seat != 0) {
                v.seatLocked = 0;
                registry.unlock(mem[i], seat);
            }
        }
        emit Released(roundId);
    }

    /// @notice Move the full remaining lock of each quorum member to `to`
    /// (an overturned majority). Marks the round released.
    function slashMajority(uint256 roundId, address to) external onlyEscrow nonReentrant {
        Round storage r = _round(roundId);
        if (r.status != PassTypes.ROUND_RESOLVED) revert WrongStatus();
        if (to == address(0)) revert BadParams();
        r.status = PassTypes.ROUND_RELEASED;
        address[] memory mem = r.members;
        uint256 total;
        for (uint256 i; i < mem.length; ++i) {
            Vote storage v = votes[roundId][mem[i]];
            uint128 seat = v.seatLocked;
            if (seat == 0) continue;
            v.seatLocked = 0;
            total += seat;
            if (v.majority) {
                registry.slashLocked(mem[i], seat, to);
                ledger.recordVerifier(mem[i], roundId, PassTypes.VREP_OVERTURNED);
            } else {
                registry.unlock(mem[i], seat);
            }
        }
        emit MajoritySlashed(roundId, to, total);
    }

    // ------------------------------------------------------------------
    // Permissionless draw lifecycle
    // ------------------------------------------------------------------

    function draw(uint256 roundId) external nonReentrant {
        Round storage r = _round(roundId);
        if (r.status != PassTypes.ROUND_PENDING) revert WrongStatus();
        uint256 anchor = r.anchorBlock;
        if (block.number <= anchor) revert TooEarly();
        if (block.number > anchor + BLOCKHASH_WINDOW) revert AnchorExpired();
        bytes32 seed = keccak256(abi.encode(blockhash(anchor), roundId));

        (address[] memory picked, uint256 eligibleOps) = _sample(r, seed);
        uint256 need = r.n > minPool ? r.n : minPool;
        if (eligibleOps < need) {
            r.status = PassTypes.ROUND_NO_POOL;
            emit NoPool(roundId);
            return;
        }

        uint128 seat = r.lockPerSeat;
        r.status = PassTypes.ROUND_VOTING;
        uint64 commitEnd = uint64(block.timestamp) + r.commitWindow;
        uint64 revealEnd = commitEnd + r.revealWindow;
        r.commitEnd = commitEnd;
        r.revealEnd = revealEnd;
        for (uint256 i; i < picked.length; ++i) {
            r.members.push(picked[i]);
            Vote storage v = votes[roundId][picked[i]];
            v.member = true;
            v.seatLocked = seat;
        }
        for (uint256 i; i < picked.length; ++i) registry.lock(picked[i], seat);
        emit Drawn(roundId, picked, commitEnd, revealEnd);
    }

    /// @notice Re-commit to a future block when the anchor's blockhash expired.
    function reanchor(uint256 roundId) external {
        Round storage r = _round(roundId);
        if (r.status != PassTypes.ROUND_PENDING) revert WrongStatus();
        if (block.number <= uint256(r.anchorBlock) + BLOCKHASH_WINDOW) revert NotExpired();
        uint64 anchor = uint64(block.number) + DRAW_DELAY;
        r.anchorBlock = anchor;
        emit Reanchored(roundId, anchor);
    }

    /// @notice Close a round nobody drew within drawTimeout as NO_POOL.
    function abandon(uint256 roundId) external {
        Round storage r = _round(roundId);
        if (r.status != PassTypes.ROUND_PENDING) revert WrongStatus();
        if (block.timestamp <= uint256(r.createdAt) + drawTimeout) revert TooEarly();
        r.status = PassTypes.ROUND_NO_POOL;
        emit NoPool(roundId);
    }

    // ------------------------------------------------------------------
    // Voting
    // ------------------------------------------------------------------

    /// @param h keccak256(abi.encode(roundId, member, verdict, resultHash, salt))
    function commitVote(uint256 roundId, bytes32 h) external {
        Round storage r = _round(roundId);
        if (r.status != PassTypes.ROUND_VOTING) revert WrongStatus();
        Vote storage v = votes[roundId][msg.sender];
        if (!v.member) revert NotMember();
        if (block.timestamp > r.commitEnd) revert CommitClosed();
        if (v.commit != bytes32(0)) revert AlreadyCommitted();
        if (h == bytes32(0)) revert BadReveal();
        v.commit = h;
        emit VoteCommitted(roundId, msg.sender);
    }

    function revealVote(uint256 roundId, uint8 verdict, bytes32 resultHash, bytes32 salt) external {
        Round storage r = _round(roundId);
        if (r.status != PassTypes.ROUND_VOTING) revert WrongStatus();
        Vote storage v = votes[roundId][msg.sender];
        if (!v.member) revert NotMember();
        if (block.timestamp <= r.commitEnd) revert TooEarly();
        if (block.timestamp > r.revealEnd) revert RevealClosed();
        if (v.revealed) revert AlreadyRevealed();
        if (v.commit == bytes32(0)) revert NotCommitted();
        if (verdict < PassTypes.PASS || verdict > PassTypes.FLAKY) revert BadVerdict();
        if (keccak256(abi.encode(roundId, msg.sender, verdict, resultHash, salt)) != v.commit) revert BadReveal();
        v.revealed = true;
        v.verdict = verdict;
        v.resultHash = resultHash;
        emit VoteRevealed(roundId, msg.sender, verdict, resultHash);
        bool pass = verdict == PassTypes.PASS || verdict == PassTypes.PASS_PUBLIC_ONLY;
        emit ValidationResponded(roundId, msg.sender, pass ? 100 : 0, resultHash);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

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
        )
    {
        Round storage r = _round(roundId);
        return (r.status, r.outcome, r.anchorBlock, r.commitEnd, r.revealEnd, r.members);
    }

    function roundParams(uint256 roundId)
        external
        view
        returns (
            uint256 subRef,
            address payer,
            uint8 n,
            uint8 k,
            uint128 lockPerSeat,
            uint64 createdAt,
            uint32 commitWindow,
            uint32 revealWindow,
            uint256 excludeRound,
            bytes32[] memory excludeOps
        )
    {
        Round storage r = _round(roundId);
        return (
            r.subRef, r.payer, r.n, r.k, r.lockPerSeat, r.createdAt,
            r.commitWindow, r.revealWindow, r.excludeRound, r.excludeOps
        );
    }

    function vote(uint256 roundId, address who)
        external
        view
        returns (bytes32 commit, uint8 verdict, bytes32 resultHash, bool revealed, bool isMember, uint128 seatLocked)
    {
        Vote storage v = votes[roundId][who];
        return (v.commit, v.verdict, v.resultHash, v.revealed, v.member, v.seatLocked);
    }

    /// @notice Stake still locked in the registry by this round.
    function lockedInRound(uint256 roundId) external view returns (uint256 total) {
        Round storage r = _round(roundId);
        for (uint256 i; i < r.members.length; ++i) total += votes[roundId][r.members[i]].seatLocked;
    }

    /// @notice The seed draw() will use, once the anchor block is mined.
    function seedOf(uint256 roundId) public view returns (bytes32) {
        Round storage r = _round(roundId);
        if (block.number <= r.anchorBlock || block.number > uint256(r.anchorBlock) + BLOCKHASH_WINDOW) revert BadRound();
        return keccak256(abi.encode(blockhash(r.anchorBlock), roundId));
    }

    /// @notice Run the exact draw sampler against current registry state with
    /// an arbitrary seed. Pure function of (round exclusions, registry state,
    /// seed); used by tests and by anyone auditing a draw.
    /// @return members the committee that seed would select (may be shorter
    ///         than n when the pool is too small)
    /// @return eligibleOps distinct eligible operators
    /// @return noPool whether draw() would end the round as NO_POOL
    function previewDraw(uint256 roundId, bytes32 seed)
        external
        view
        returns (address[] memory members, uint256 eligibleOps, bool noPool)
    {
        Round storage r = _round(roundId);
        (members, eligibleOps) = _sample(r, seed);
        uint256 need = r.n > minPool ? r.n : minPool;
        noPool = eligibleOps < need;
    }

    /// @notice ERC-8004 style request hash for a round: binds chain, escrow
    /// and the escrow's subject reference. The escrow's JobPosted event binds
    /// subRef to the job's termsHash.
    function requestHashOf(uint256 roundId) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, escrow, rounds[roundId].subRef));
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _round(uint256 roundId) internal view returns (Round storage r) {
        if (roundId == 0 || roundId > roundCount) revert BadRound();
        r = rounds[roundId];
    }

    /// Weighted sampling without replacement with operator dedup. Returns up
    /// to n picks and the number of distinct eligible operators.
    function _sample(Round storage r, bytes32 seed)
        internal
        view
        returns (address[] memory picked, uint256 eligibleOps)
    {
        (address[] memory addrs, uint256[] memory free, bytes32[] memory ops) =
            IBondRegistrySnapshot(address(registry)).verifierSnapshot();
        uint256 m = addrs.length;
        uint256 lockPerSeat = r.lockPerSeat;

        // Exclusion set (memory hash set): excludeOps plus the addresses and
        // current operators of the excluded round's members.
        bytes32[] memory excluded = new bytes32[](EXCLUDE_SET_SIZE);
        {
            bytes32[] memory exOps = r.excludeOps;
            for (uint256 j; j < exOps.length; ++j) _setAdd(excluded, exOps[j]);
            if (r.excludeRound != 0) {
                address[] memory exAddrs = rounds[r.excludeRound].members;
                for (uint256 j; j < exAddrs.length; ++j) {
                    _setAdd(excluded, bytes32(uint256(uint160(exAddrs[j]))));
                    _setAdd(excluded, registry.operatorOf(exAddrs[j]));
                }
            }
        }

        // weight[i] == 0 marks a removed or ineligible candidate. Distinct
        // eligible operators are counted with a second memory hash set.
        uint256[] memory weight = new uint256[](m);
        bytes32[] memory seen = new bytes32[](SEEN_SET_SIZE);
        for (uint256 i; i < m; ++i) {
            if (free[i] < lockPerSeat || free[i] == 0) continue;
            bytes32 op = ops[i];
            if (_setHas(excluded, op)) continue;
            weight[i] = free[i];
            if (_setAdd(seen, op)) ++eligibleOps;
        }

        uint256 n = r.n;
        uint256 count = n < eligibleOps ? n : eligibleOps;
        picked = new address[](count);
        uint256 total;
        for (uint256 i; i < m; ++i) total += weight[i];
        for (uint256 s; s < count; ++s) {
            uint256 x = uint256(keccak256(abi.encode(seed, s))) % total;
            uint256 idx;
            for (uint256 i; i < m; ++i) {
                uint256 w = weight[i];
                if (w == 0) continue;
                if (x < w) {
                    idx = i;
                    break;
                }
                x -= w;
            }
            picked[s] = addrs[idx];
            bytes32 op = ops[idx];
            for (uint256 i; i < m; ++i) {
                if (weight[i] != 0 && ops[i] == op) {
                    total -= weight[i];
                    weight[i] = 0;
                }
            }
        }
    }

    /// Insert a nonzero key; returns true if it was not present.
    function _setAdd(bytes32[] memory t, bytes32 key) internal pure returns (bool) {
        uint256 mask = t.length - 1;
        uint256 i = uint256(key) & mask;
        while (true) {
            bytes32 cur = t[i];
            if (cur == bytes32(0)) {
                t[i] = key;
                return true;
            }
            if (cur == key) return false;
            i = (i + 1) & mask;
        }
        return false;
    }

    function _setHas(bytes32[] memory t, bytes32 key) internal pure returns (bool) {
        uint256 mask = t.length - 1;
        uint256 i = uint256(key) & mask;
        while (true) {
            bytes32 cur = t[i];
            if (cur == bytes32(0)) return false;
            if (cur == key) return true;
            i = (i + 1) & mask;
        }
        return false;
    }
}
