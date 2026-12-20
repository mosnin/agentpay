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
// Draw inputs are fixed before the seed is known (see README Deviations,
// "Draw snapshot"): openRound and reanchor read the registry's verifier
// snapshot, store its hash, emit it in DrawSnapshot and set the anchor to a
// future block. draw() takes that snapshot back as calldata, checks the hash
// and samples from it, so stake, unbonding, registration and link changes
// made after the anchor block is known cannot steer the committee.
//
// Draw algorithm (deterministic from the seed and the snapshot, gas bounded):
//   seed   = keccak256(abi.encode(blockhash(anchor), roundId))
//   cands  = snapshot verifiers (at most maxVerifiers <= 128) with
//            freeStake >= lockPerSeat, and neither the address nor its
//            snapshot operator in excludeOps (which holds party addresses
//            and party operators) or among the excluded round's member
//            addresses and member operators recorded at its draw
//   need   = max(minPool, n), or n + max(minPool, reserve) when reserve > 0
//   if distinct operators among cands < need: NoPool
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
        bytes32 snapHash; // keccak256(abi.encode(addrs, free, ops)) of the draw snapshot
        uint8 reserve; // extra distinct operators a later appeal round will need
        bytes32[] memberOps; // snapshot operator of each member, recorded at draw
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
    /// Non-reveal slashes go to this sink, which nobody can withdraw from.
    /// Paying them to the round payer let a payer profit from inputs it
    /// controls (unfetchable terms make honest members abstain).
    address public constant SLASH_SINK = 0x000000000000000000000000000000000000dEaD;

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
    event DrawSnapshot(
        uint256 indexed roundId, uint64 anchorBlock, address[] addrs, uint256[] free, bytes32[] ops
    );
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
    error BadSnapshot();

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
        uint32 revealWindow,
        uint8 reserve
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
        uint64 anchor = _arm(r, roundId);
        r.reserve = reserve;
        r.createdAt = uint64(block.timestamp);
        r.commitWindow = commitWindow;
        r.revealWindow = revealWindow;
        r.lockPerSeat = lockPerSeat;
        r.excludeRound = excludeRound;
        for (uint256 i; i < excludeOps.length; ++i) r.excludeOps.push(excludeOps[i]);

        emit RoundOpened(roundId, subRef, n, k, anchor);
        emit ValidationRequested(roundId, subRef, requestHashOf(roundId));
    }

    /// @notice Resolve a round. Non-revealers lose their full seat lock to
    /// SLASH_SINK. Revealers outside the quorum (and every revealer on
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

        r.status = PassTypes.ROUND_RESOLVED;
        r.outcome = outcome;

        for (uint256 i; i < len; ++i) {
            address a = mem[i];
            Vote storage v = votes[roundId][a];
            uint128 seat = v.seatLocked;
            if (!v.revealed) {
                others[oi++] = a;
                v.seatLocked = 0;
                if (seat != 0) registry.slashLocked(a, seat, SLASH_SINK);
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

    /// @notice An overturned majority pays at most `cap` in total to `to`,
    /// split evenly over its quorum seats. With burnRest the rest of each
    /// quorum seat's lock is slashed to SLASH_SINK, otherwise it is unlocked.
    /// Every other lock of the round is unlocked. Marks the round released.
    /// The escrow passes the appeal fees the appellant lost as the cap, so an
    /// overturn never pays an appellant more than it spent, and sets burnRest
    /// only when the appellant could not have caused the overturn (README
    /// Deviations, "Overturn restitution", and Review fixes round 2).
    function slashMajority(uint256 roundId, address to, uint256 cap, bool burnRest)
        external
        onlyEscrow
        nonReentrant
    {
        Round storage r = _round(roundId);
        if (r.status != PassTypes.ROUND_RESOLVED) revert WrongStatus();
        if (to == address(0)) revert BadParams();
        r.status = PassTypes.ROUND_RELEASED;
        address[] memory mem = r.members;
        uint256 count;
        for (uint256 i; i < mem.length; ++i) {
            if (votes[roundId][mem[i]].majority) ++count;
        }
        uint256 per = count == 0 ? 0 : cap / count;
        uint256 total;
        for (uint256 i; i < mem.length; ++i) {
            Vote storage v = votes[roundId][mem[i]];
            uint128 seat = v.seatLocked;
            v.seatLocked = 0;
            uint256 cut;
            if (v.majority) {
                cut = per < seat ? per : seat;
                if (cut != 0) registry.slashLocked(mem[i], cut, to);
                total += cut;
                if (burnRest && seat > cut) {
                    registry.slashLocked(mem[i], seat - cut, SLASH_SINK);
                    cut = seat;
                }
                ledger.recordVerifier(mem[i], roundId, PassTypes.VREP_OVERTURNED);
            }
            if (seat > cut) registry.unlock(mem[i], seat - cut);
        }
        emit MajoritySlashed(roundId, to, total);
    }

    // ------------------------------------------------------------------
    // Permissionless draw lifecycle
    // ------------------------------------------------------------------

    /// @notice Draw the committee from the snapshot emitted in the round's
    /// latest DrawSnapshot event (passed back here as calldata).
    function draw(uint256 roundId, address[] calldata addrs, uint256[] calldata free, bytes32[] calldata ops)
        external
        nonReentrant
    {
        Round storage r = _round(roundId);
        if (r.status != PassTypes.ROUND_PENDING) revert WrongStatus();
        uint256 anchor = r.anchorBlock;
        if (block.number <= anchor) revert TooEarly();
        if (block.number > anchor + BLOCKHASH_WINDOW) revert AnchorExpired();
        if (keccak256(abi.encode(addrs, free, ops)) != r.snapHash) revert BadSnapshot();
        bytes32 seed = keccak256(abi.encode(blockhash(anchor), roundId));

        (uint256[] memory idx, uint256 eligibleOps) = _sample(r, seed, addrs, free, ops);
        if (eligibleOps < _need(r)) {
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
        address[] memory picked = new address[](idx.length);
        for (uint256 i; i < idx.length; ++i) {
            address a = addrs[idx[i]];
            picked[i] = a;
            r.members.push(a);
            r.memberOps.push(ops[idx[i]]);
            // Unbonding stake is still lockable, so unbonding after the
            // snapshot cannot shrink a seat lock. A member whose stake was
            // locked by another round's draw since the snapshot locks what it
            // still has; its seat is kept so the draw cannot be re-rolled.
            uint256 f = registry.lockableStake(a);
            uint128 l = f < seat ? uint128(f) : seat;
            Vote storage v = votes[roundId][a];
            v.member = true;
            v.seatLocked = l;
        }
        for (uint256 i; i < picked.length; ++i) {
            uint128 l = votes[roundId][picked[i]].seatLocked;
            if (l != 0) registry.lock(picked[i], l);
        }
        emit Drawn(roundId, picked, commitEnd, revealEnd);
    }

    /// @notice Re-commit to a future block (with a fresh snapshot) when the
    /// anchor's blockhash expired.
    function reanchor(uint256 roundId) external {
        Round storage r = _round(roundId);
        if (r.status != PassTypes.ROUND_PENDING) revert WrongStatus();
        if (block.number <= uint256(r.anchorBlock) + BLOCKHASH_WINDOW) revert NotExpired();
        emit Reanchored(roundId, _arm(r, roundId));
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

    /// @notice Run the exact draw sampler against the CURRENT registry state
    /// (not the round's snapshot) with an arbitrary seed. Pure function of (round exclusions, registry state,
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
        (address[] memory addrs, uint256[] memory free, bytes32[] memory ops) =
            IBondRegistrySnapshot(address(registry)).verifierSnapshot();
        uint256[] memory idx;
        (idx, eligibleOps) = _sample(r, seed, addrs, free, ops);
        members = new address[](idx.length);
        for (uint256 i; i < idx.length; ++i) members[i] = addrs[idx[i]];
        noPool = eligibleOps < _need(r);
    }

    /// @notice Hash of the snapshot draw() must be given.
    function snapshotHashOf(uint256 roundId) external view returns (bytes32) {
        return _round(roundId).snapHash;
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

    function _need(Round storage r) internal view returns (uint256 need) {
        uint256 n = r.n;
        uint256 res = r.reserve;
        if (res == 0) return n > minPool ? n : minPool;
        return n + (res > minPool ? res : minPool);
    }

    /// Snapshot the registry, store its hash and set a future anchor.
    function _arm(Round storage r, uint256 roundId) internal returns (uint64 anchor) {
        (address[] memory addrs, uint256[] memory free, bytes32[] memory ops) =
            IBondRegistrySnapshot(address(registry)).verifierSnapshot();
        r.snapHash = keccak256(abi.encode(addrs, free, ops));
        anchor = uint64(block.number) + DRAW_DELAY;
        r.anchorBlock = anchor;
        emit DrawSnapshot(roundId, anchor, addrs, free, ops);
    }

    /// Weighted sampling without replacement with operator dedup over a
    /// snapshot. Returns up to n picked indexes into the snapshot and the
    /// number of distinct eligible operators.
    function _sample(
        Round storage r,
        bytes32 seed,
        address[] memory addrs,
        uint256[] memory free,
        bytes32[] memory ops
    ) internal view returns (uint256[] memory picked, uint256 eligibleOps) {
        uint256 m = addrs.length;
        if (free.length != m || ops.length != m) revert BadSnapshot();
        uint256 lockPerSeat = r.lockPerSeat;

        // Exclusion set (memory hash set): excludeOps (party addresses and
        // operators) plus the excluded round's member addresses and the
        // operators recorded for them at its draw.
        bytes32[] memory excluded = new bytes32[](EXCLUDE_SET_SIZE);
        {
            bytes32[] memory exOps = r.excludeOps;
            for (uint256 j; j < exOps.length; ++j) _setAdd(excluded, exOps[j]);
            if (r.excludeRound != 0) {
                Round storage x = rounds[r.excludeRound];
                address[] memory exAddrs = x.members;
                bytes32[] memory exMemOps = x.memberOps;
                for (uint256 j; j < exAddrs.length; ++j) {
                    _setAdd(excluded, bytes32(uint256(uint160(exAddrs[j]))));
                    _setAdd(excluded, exMemOps[j]);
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
            if (_setHas(excluded, op) || _setHas(excluded, bytes32(uint256(uint160(addrs[i]))))) continue;
            weight[i] = free[i];
            if (_setAdd(seen, op)) ++eligibleOps;
        }

        uint256 n = r.n;
        uint256 count = n < eligibleOps ? n : eligibleOps;
        picked = new uint256[](count);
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
            picked[s] = idx;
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
