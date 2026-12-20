// SPDX-License-Identifier: MIT
// PassPay HiringGrants: a Relay agent owner prefunds a grant that a delegate
// spends on PassPay jobs within fixed limits. The delegate holds the buyer
// actions (controller) and every refund goes to the Relay owner (refundTo),
// so refunds never sit in this contract. ETH deployments only.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY. Do not use with real funds.
//
// Owned by build unit U4. See protocol/SPEC.md (contracts spec, HiringGrants).
// Invariant: address(this).balance == totalRemaining + totalOwed.
pragma solidity 0.8.30;

import "./PassTypes.sol";

contract HiringGrants {
    struct Grant {
        uint256 agentId;
        address owner;
        address delegate;
        uint128 remaining;
        uint128 maxPerJob;
        uint64 until;
        bool closed;
    }

    IPassEscrow public immutable escrow;
    IRelayView public immutable relay;

    mapping(uint256 => Grant) internal _grants;
    mapping(address => uint256) public owed;
    uint256 public grantCount;
    uint256 public totalRemaining;
    uint256 public totalOwed;

    uint256 private _lock = 1;

    error BadConfig();
    error BadParams();
    error BadValue();
    error NotOwner();
    error NotDelegate();
    error UnknownAgent();
    error Closed();
    error Expired();
    error OverLimit();
    error NothingOwed();
    error TransferFailed();
    error Reentrancy();

    event GrantOpened(
        uint256 indexed grantId,
        uint256 indexed agentId,
        address indexed owner,
        address delegate,
        uint128 budget,
        uint128 maxPerJob,
        uint64 until
    );
    event GrantToppedUp(uint256 indexed grantId, uint256 amount, uint128 remaining);
    event GrantRevoked(uint256 indexed grantId, uint256 returned, bool credited);
    event GrantJobPosted(uint256 indexed grantId, uint256 indexed jobId, uint256 cost);
    event Withdrawn(address indexed account, address indexed to, uint256 amount);

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address escrow_, address relay_) {
        if (escrow_ == address(0) || relay_ == address(0)) revert BadConfig();
        escrow = IPassEscrow(escrow_);
        relay = IRelayView(relay_);
    }

    /// @notice Open a grant for a Relay agent. Only that agent's Relay owner. msg.value is the budget.
    function openGrant(uint256 agentId, address delegate, uint128 maxPerJob, uint64 until)
        external
        payable
        nonReentrant
        returns (uint256 grantId)
    {
        if (_ownerOf(agentId) != msg.sender) revert NotOwner();
        if (delegate == address(0) || maxPerJob == 0 || until <= block.timestamp) revert BadParams();
        if (msg.value == 0 || msg.value > type(uint128).max) revert BadValue();
        grantId = ++grantCount;
        Grant storage g = _grants[grantId];
        g.agentId = agentId;
        g.owner = msg.sender;
        g.delegate = delegate;
        g.remaining = uint128(msg.value);
        g.maxPerJob = maxPerJob;
        g.until = until;
        totalRemaining += msg.value;
        emit GrantOpened(grantId, agentId, msg.sender, delegate, uint128(msg.value), maxPerJob, until);
    }

    /// @notice Add budget to an open grant. Owner only.
    function topUp(uint256 grantId) external payable nonReentrant {
        Grant storage g = _grants[grantId];
        if (msg.sender != g.owner) revert NotOwner();
        if (g.closed) revert Closed();
        if (msg.value == 0 || uint256(g.remaining) + msg.value > type(uint128).max) revert BadValue();
        g.remaining += uint128(msg.value);
        totalRemaining += msg.value;
        emit GrantToppedUp(grantId, msg.value, g.remaining);
    }

    /// @notice Close the grant and return what remains to the owner. If the transfer
    /// fails the amount is credited to owed[owner] for withdraw.
    function revoke(uint256 grantId) external nonReentrant {
        Grant storage g = _grants[grantId];
        if (msg.sender != g.owner) revert NotOwner();
        if (g.closed) revert Closed();
        uint256 amt = g.remaining;
        g.closed = true;
        g.remaining = 0;
        totalRemaining -= amt;
        bool credited;
        if (amt > 0) {
            (bool ok,) = payable(msg.sender).call{value: amt}("");
            if (!ok) {
                owed[msg.sender] += amt;
                totalOwed += amt;
                credited = true;
            }
        }
        emit GrantRevoked(grantId, amt, credited);
    }

    /// @notice Post a PassPay job paid from the grant. Delegate only, until `until`.
    /// cost = reward + testsBond + 3 * verifierFee must fit maxPerJob and remaining.
    /// The controller is forced to the delegate and refundTo to the Relay owner.
    function postJob(uint256 grantId, PassTypes.JobParams calldata p) external nonReentrant returns (uint256 jobId) {
        Grant storage g = _grants[grantId];
        if (g.owner == address(0)) revert BadParams();
        if (msg.sender != g.delegate) revert NotDelegate();
        if (g.closed) revert Closed();
        if (block.timestamp > g.until) revert Expired();
        uint256 cost = uint256(p.reward) + uint256(p.testsBond) + 3 * uint256(p.verifierFee);
        if (cost > g.maxPerJob || cost > g.remaining) revert OverLimit();
        g.remaining -= uint128(cost);
        totalRemaining -= cost;

        PassTypes.JobParams memory q = p;
        q.controller = g.delegate;
        q.refundTo = g.owner;
        jobId = escrow.postJob{value: cost}(q);
        emit GrantJobPosted(grantId, jobId, cost);
    }

    /// @notice Pay the caller's owed balance (failed revoke transfers) to `to`.
    function withdraw(address to) external nonReentrant {
        if (to == address(0)) revert BadParams();
        uint256 amt = owed[msg.sender];
        if (amt == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        totalOwed -= amt;
        emit Withdrawn(msg.sender, to, amt);
        (bool ok,) = payable(to).call{value: amt}("");
        if (!ok) revert TransferFailed();
    }

    function grant(uint256 grantId) external view returns (Grant memory) {
        return _grants[grantId];
    }

    function _ownerOf(uint256 agentId) internal view returns (address owner) {
        try relay.get(agentId) returns (IRelayView.Agent memory a) {
            owner = a.owner;
        } catch {
            revert UnknownAgent();
        }
    }
}
