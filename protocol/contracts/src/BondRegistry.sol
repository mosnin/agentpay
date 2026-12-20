// SPDX-License-Identifier: MIT
// PassPay BondRegistry: identity, stake, locks and slash proceeds for
// providers and verifiers. UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// One asset per deployment (address(0) = native ETH). There is no admin,
// owner, pause or upgrade path. Only the immutable VerifierPanel can lock,
// unlock or slash stake. Slash proceeds are credited to a pull ledger
// (owed) and leave only through withdraw(to).
//
// Conservation invariant (asserted by the tests):
//   assetBalance(this) == totalStake + totalUnbonding + totalOwed
pragma solidity 0.8.30;

import "./PassTypes.sol";

contract BondRegistry is IBondRegistry {
    struct Member {
        uint8 roles;
        bytes32 encKey;
        string metaCID;
        uint256 relayAgentId;
        address relayOwner;
        uint256 stake; // total stake, free + locked (excludes unbonding)
        uint256 locked;
        uint256 unbonding;
        uint64 unbondReadyAt;
        uint32 verifierIndexPlus1;
    }

    uint256 public constant UNBOND_DELAY = 7 days;
    uint256 public constant MAX_VERIFIERS_CAP = 128;

    address public immutable asset;
    address public immutable escrow;
    address public immutable panel;
    address public immutable relay; // 0 disables Relay linking
    uint256 public immutable minVerifierStake;
    uint256 public immutable minProviderStake;
    uint256 public immutable maxVerifiers;

    mapping(address => Member) internal members;
    address[] internal verifiers;
    mapping(address => uint256) public owed;

    uint256 public totalStake;
    uint256 public totalUnbonding;
    uint256 public totalOwed;

    uint256 private _lock = 1;

    event Registered(
        address indexed addr,
        uint8 roles,
        bytes32 encKey,
        string metaCID,
        uint256 indexed relayAgentId,
        bytes32 indexed operatorId
    );
    event Staked(address indexed addr, uint256 amount, uint256 stake);
    event UnbondRequested(address indexed addr, uint256 amount, uint64 readyAt);
    event Unbonded(address indexed addr, uint256 amount);
    event Locked(address indexed addr, uint256 amount);
    event Unlocked(address indexed addr, uint256 amount);
    event Slashed(address indexed v, uint256 amount, address indexed to);
    event LinkCleared(address indexed addr, uint256 relayAgentId);
    event KeySet(address indexed addr, bytes32 encKey);
    event MetaSet(address indexed addr, string metaCID);
    event Withdrawn(address indexed account, address indexed to, uint256 amount);
    event VerifierListed(address indexed addr);
    event VerifierDelisted(address indexed addr);

    error BadConfig();
    error AlreadyRegistered();
    error NotRegistered();
    error BadRoles();
    error BadLink();
    error BadAmount();
    error FeeToken();
    error NotPanel();
    error InsufficientFree();
    error InsufficientLocked();
    error NotReady();
    error NothingOwed();
    error TransferFailed();
    error Reentrancy();
    error BadRecipient();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyPanel() {
        if (msg.sender != panel) revert NotPanel();
        _;
    }

    constructor(
        address asset_,
        address escrow_,
        address panel_,
        address relay_,
        uint256 minVerifierStake_,
        uint256 minProviderStake_,
        uint256 maxVerifiers_
    ) {
        if (escrow_ == address(0) || panel_ == address(0)) revert BadConfig();
        if (maxVerifiers_ == 0 || maxVerifiers_ > MAX_VERIFIERS_CAP) revert BadConfig();
        if (minVerifierStake_ == 0) revert BadConfig();
        asset = asset_;
        escrow = escrow_;
        panel = panel_;
        relay = relay_;
        minVerifierStake = minVerifierStake_;
        minProviderStake = minProviderStake_;
        maxVerifiers = maxVerifiers_;
    }

    // ------------------------------------------------------------------
    // Registration and identity
    // ------------------------------------------------------------------

    /// @notice Register as provider (1), verifier (2) or both (3). For the
    /// ETH deployment msg.value is added as stake; ERC-20 stake goes through
    /// addStake after registering.
    function register(uint8 roles, bytes32 encKey_, string calldata metaCID, uint256 relayAgentId)
        external
        payable
        nonReentrant
    {
        Member storage m = members[msg.sender];
        if (m.roles != 0) revert AlreadyRegistered();
        if (roles == 0 || roles > (PassTypes.ROLE_PROVIDER | PassTypes.ROLE_VERIFIER)) revert BadRoles();
        if (msg.value != 0 && asset != address(0)) revert BadAmount();

        address relayOwner;
        if (relayAgentId != 0) relayOwner = _checkLink(msg.sender, relayAgentId);

        m.roles = roles;
        m.encKey = encKey_;
        m.metaCID = metaCID;
        m.relayAgentId = relayAgentId;
        m.relayOwner = relayOwner;
        emit Registered(msg.sender, roles, encKey_, metaCID, relayAgentId, operatorOf(msg.sender));

        if (msg.value != 0) {
            m.stake += msg.value;
            totalStake += msg.value;
            emit Staked(msg.sender, msg.value, m.stake);
        }
        _syncVerifier(msg.sender);
    }

    /// @notice Add stake. ETH: msg.value must equal amt. ERC-20: pulled with
    /// transferFrom and an exact balance-delta check.
    function addStake(uint256 amt) external payable nonReentrant {
        Member storage m = members[msg.sender];
        if (m.roles == 0) revert NotRegistered();
        if (amt == 0) revert BadAmount();
        // Effects before the token pull; the pull is checked by balance delta.
        m.stake += amt;
        totalStake += amt;
        _syncVerifier(msg.sender);
        _pullAsset(msg.sender, amt);
        emit Staked(msg.sender, amt, m.stake);
    }

    function setKey(bytes32 encKey_) external {
        Member storage m = members[msg.sender];
        if (m.roles == 0) revert NotRegistered();
        m.encKey = encKey_;
        emit KeySet(msg.sender, encKey_);
    }

    function setMeta(string calldata metaCID) external {
        Member storage m = members[msg.sender];
        if (m.roles == 0) revert NotRegistered();
        m.metaCID = metaCID;
        emit MetaSet(msg.sender, metaCID);
    }

    /// @notice Anyone may call. Re-reads Relay and clears the link when the
    /// agent no longer exists, its owner changed, or `who` is no longer the
    /// owner or the compute address.
    function refreshLink(address who) external {
        Member storage m = members[who];
        uint256 id = m.relayAgentId;
        if (id == 0) return;
        bool keep;
        try IRelayView(relay).get(id) returns (IRelayView.Agent memory a) {
            keep = a.owner == m.relayOwner && (a.owner == who || a.terms.compute == who);
        } catch {
            keep = false;
        }
        if (!keep) {
            m.relayAgentId = 0;
            m.relayOwner = address(0);
            emit LinkCleared(who, id);
        }
    }

    function _checkLink(address who, uint256 id) internal view returns (address owner) {
        if (relay == address(0)) revert BadLink();
        try IRelayView(relay).get(id) returns (IRelayView.Agent memory a) {
            if (a.owner == address(0)) revert BadLink();
            if (a.owner != who && a.terms.compute != who) revert BadLink();
            owner = a.owner;
        } catch {
            revert BadLink();
        }
    }

    // ------------------------------------------------------------------
    // Unbonding and withdrawals
    // ------------------------------------------------------------------

    /// @notice Move `amt` of free stake into unbonding. Each request restarts
    /// the 7 day timer for the whole unbonding balance.
    function requestUnbond(uint256 amt) external nonReentrant {
        Member storage m = members[msg.sender];
        if (m.roles == 0) revert NotRegistered();
        if (amt == 0) revert BadAmount();
        if (amt > m.stake - m.locked) revert InsufficientFree();
        m.stake -= amt;
        totalStake -= amt;
        m.unbonding += amt;
        totalUnbonding += amt;
        uint64 readyAt = uint64(block.timestamp + UNBOND_DELAY);
        m.unbondReadyAt = readyAt;
        _syncVerifier(msg.sender);
        emit UnbondRequested(msg.sender, amt, readyAt);
    }

    function withdrawUnbonded() external nonReentrant {
        Member storage m = members[msg.sender];
        uint256 amt = m.unbonding;
        if (amt == 0) revert BadAmount();
        if (block.timestamp < m.unbondReadyAt) revert NotReady();
        m.unbonding = 0;
        totalUnbonding -= amt;
        emit Unbonded(msg.sender, amt);
        _pushAsset(msg.sender, amt);
    }

    /// @notice Pay the caller's slash proceeds to any address.
    function withdraw(address to) external nonReentrant {
        if (to == address(0)) revert BadRecipient();
        uint256 amt = owed[msg.sender];
        if (amt == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        totalOwed -= amt;
        emit Withdrawn(msg.sender, to, amt);
        _pushAsset(to, amt);
    }

    // ------------------------------------------------------------------
    // Panel-only stake operations
    // ------------------------------------------------------------------

    /// Unbonding stake stays lockable until it is withdrawn: when free stake
    /// is short, the shortfall is moved back from unbonding into stake and
    /// locked, so requestUnbond after a draw snapshot cannot leave a drawn
    /// member with a smaller seat lock (README Review fixes round 2).
    function lock(address v, uint256 amt) external onlyPanel {
        Member storage m = members[v];
        uint256 free = m.stake - m.locked;
        if (amt > free) {
            uint256 d = amt - free;
            if (d > m.unbonding) revert InsufficientFree();
            m.unbonding -= d;
            totalUnbonding -= d;
            m.stake += d;
            totalStake += d;
            _syncVerifier(v);
        }
        m.locked += amt;
        emit Locked(v, amt);
    }

    function unlock(address v, uint256 amt) external onlyPanel {
        Member storage m = members[v];
        if (amt > m.locked) revert InsufficientLocked();
        m.locked -= amt;
        emit Unlocked(v, amt);
    }

    /// @notice Burn `amt` of v's locked stake and credit it to owed[to].
    function slashLocked(address v, uint256 amt, address to) external onlyPanel {
        Member storage m = members[v];
        if (amt > m.locked) revert InsufficientLocked();
        if (to == address(0)) revert BadRecipient();
        m.locked -= amt;
        m.stake -= amt;
        totalStake -= amt;
        owed[to] += amt;
        totalOwed += amt;
        _syncVerifier(v);
        emit Slashed(v, amt, to);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function stakeOf(address a) external view returns (uint256 total, uint256 locked) {
        Member storage m = members[a];
        return (m.stake, m.locked);
    }

    function freeStake(address a) public view returns (uint256) {
        Member storage m = members[a];
        return m.stake - m.locked;
    }

    /// @notice Stake a lock can still take: free stake plus unbonding stake.
    function lockableStake(address a) external view returns (uint256) {
        Member storage m = members[a];
        return m.stake - m.locked + m.unbonding;
    }

    function isVerifier(address a) external view returns (bool) {
        return members[a].verifierIndexPlus1 != 0;
    }

    function isProvider(address a) external view returns (bool) {
        Member storage m = members[a];
        return (m.roles & PassTypes.ROLE_PROVIDER) != 0 && m.stake >= minProviderStake;
    }

    function encKey(address a) external view returns (bytes32) {
        return members[a].encKey;
    }

    function operatorOf(address a) public view returns (bytes32) {
        address o = members[a].relayOwner;
        return o != address(0) ? bytes32(uint256(uint160(o))) : bytes32(uint256(uint160(a)));
    }

    function relayAgentOf(address a) external view returns (uint256) {
        return members[a].relayAgentId;
    }

    function verifierCount() external view returns (uint256) {
        return verifiers.length;
    }

    function verifierAt(uint256 i) external view returns (address) {
        return verifiers[i];
    }

    /// @notice One-call snapshot of the verifier list for the panel's draw:
    /// address, free stake and operator of each listed verifier.
    function verifierSnapshot()
        external
        view
        returns (address[] memory addrs, uint256[] memory free, bytes32[] memory ops)
    {
        uint256 len = verifiers.length;
        addrs = new address[](len);
        free = new uint256[](len);
        ops = new bytes32[](len);
        for (uint256 i; i < len; ++i) {
            address v = verifiers[i];
            Member storage m = members[v];
            addrs[i] = v;
            free[i] = m.stake - m.locked;
            ops[i] = operatorOf(v);
        }
    }

    function member(address a)
        external
        view
        returns (
            uint8 roles,
            bytes32 key,
            string memory metaCID,
            uint256 relayAgentId,
            address relayOwner,
            uint256 stake,
            uint256 locked,
            uint256 unbonding,
            uint64 unbondReadyAt
        )
    {
        Member storage m = members[a];
        return (m.roles, m.encKey, m.metaCID, m.relayAgentId, m.relayOwner, m.stake, m.locked, m.unbonding, m.unbondReadyAt);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    /// Keeps verifiers[] a subset of the members with the VERIFIER role and
    /// stake >= minVerifierStake. While the list has room every such member is
    /// listed. When it is full, a newly eligible member replaces the listed
    /// verifier with the lowest stake if its own stake is strictly higher, and
    /// otherwise stays unlisted (it can retry with addStake). Listing never
    /// reverts, so a full list cannot block register or addStake (README
    /// Deviations, "Verifier list eviction").
    function _syncVerifier(address a) internal {
        Member storage m = members[a];
        bool eligible = (m.roles & PassTypes.ROLE_VERIFIER) != 0 && m.stake >= minVerifierStake;
        uint32 idx = m.verifierIndexPlus1;
        if (eligible && idx == 0) {
            uint256 len = verifiers.length;
            if (len < maxVerifiers) {
                verifiers.push(a);
                m.verifierIndexPlus1 = uint32(len + 1);
                emit VerifierListed(a);
                return;
            }
            uint256 low;
            uint256 lowStake = type(uint256).max;
            for (uint256 i; i < len; ++i) {
                uint256 st = members[verifiers[i]].stake;
                if (st < lowStake) {
                    lowStake = st;
                    low = i;
                }
            }
            if (m.stake <= lowStake) return;
            address out = verifiers[low];
            members[out].verifierIndexPlus1 = 0;
            emit VerifierDelisted(out);
            verifiers[low] = a;
            m.verifierIndexPlus1 = uint32(low + 1);
            emit VerifierListed(a);
        } else if (!eligible && idx != 0) {
            uint256 last = verifiers.length - 1;
            uint256 pos = uint256(idx) - 1;
            if (pos != last) {
                address moved = verifiers[last];
                verifiers[pos] = moved;
                members[moved].verifierIndexPlus1 = uint32(pos + 1);
            }
            verifiers.pop();
            m.verifierIndexPlus1 = 0;
            emit VerifierDelisted(a);
        }
    }

    function _pullAsset(address from, uint256 amt) internal {
        if (asset == address(0)) {
            if (msg.value != amt) revert BadAmount();
            return;
        }
        if (msg.value != 0) revert BadAmount();
        uint256 before = _balance();
        (bool ok, bytes memory ret) =
            asset.call(abi.encodeWithSelector(0x23b872dd, from, address(this), amt)); // transferFrom
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        if (_balance() - before != amt) revert FeeToken();
    }

    function _pushAsset(address to, uint256 amt) internal {
        bool ok;
        bytes memory ret;
        if (asset == address(0)) {
            (ok, ret) = to.call{value: amt}("");
            if (!ok) revert TransferFailed();
            return;
        }
        if (asset.code.length == 0) revert TransferFailed();
        (ok, ret) = asset.call(abi.encodeWithSelector(0xa9059cbb, to, amt)); // transfer
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _balance() internal view returns (uint256) {
        if (asset == address(0)) return address(this).balance;
        (bool ok, bytes memory ret) = asset.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }
}
