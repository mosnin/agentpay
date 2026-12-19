// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface ISkill {
    function observe(uint256 budget, uint256 price) external view returns (uint256);
}

/// Skills run with STATICCALL. They can observe the chain, never spend a wallet allowance.
contract RunwaySkill is ISkill {
    function observe(uint256 budget, uint256 price) external pure returns (uint256) {
        return budget / price;
    }
}

interface IPair {
    function token0() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
}

contract PoolSkill is ISkill {
    IPair public immutable pool;
    bool public immutable nativeFirst;
    constructor(IPair pair, address wrappedNative) {
        pool = pair;
        nativeFirst = pair.token0() == wrappedNative;
    }
    // Six-decimal test dollars per ETH. This is a spot observation, not an oracle for trades.
    function observe(uint256, uint256) external view returns (uint256) {
        (uint256 x, uint256 y,) = pool.getReserves();
        return nativeFirst ? y * 1 ether / x : x * 1 ether / y;
    }
}

contract Relay {
    struct Terms {
        address skill;
        address compute; // zero selects fully replicated deterministic execution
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
        string goal; // public by design
        Terms terms;
        uint256 credit;
        uint64 due;
        uint64 sequence;
        bool paused;
        uint256 lastValue;
        bytes32 memoryRoot; // raw SHA-256 IPFS block for model turns
    }
    struct Sponsorship { address sponsor; uint128 reward; uint128 remaining; }
    struct Standby { address executor; bytes32 primaryKey; bytes32 backupKey; uint32 grace; }
    mapping(uint256 => Standby) public standbys;
    uint256 public count;
    mapping(uint256 => Agent) private agents;
    mapping(uint256 => Sponsorship) public sponsors;
    mapping(address => uint256) public payableCredit;
    event Created(uint256 indexed id, address indexed owner, string name);
    event Funded(uint256 indexed id, address indexed payer, uint256 amount);
    event Turn(uint256 indexed id, uint64 sequence, address indexed executor, uint256 observed, bool signal, bytes32 memoryRoot, uint256 cost, uint256 earned);
    event Configuration(uint256 indexed id, bool paused, address compute);
    event Sponsored(uint256 indexed id, address indexed payer, uint256 deposit, uint256 reward);
    event Withdrawn(address indexed payee, uint256 amount);
    error Unauthorized(); error Invalid(); error NotReady(); error Stale(); error Insufficient();
    function get(uint256 id) public view returns (Agent memory) {
        if (agents[id].owner == address(0)) revert Invalid();
        return agents[id];
    }
    function price(Terms memory t) public pure returns (uint256) {
        return uint256(t.executorFee) + t.computeFee + t.storageFee;
    }
    function create(string calldata name, string calldata goal, Terms calldata t) external payable returns (uint256) {
        return _create(name,goal,t);
    }
    function createWithStandby(string calldata name,string calldata goal,Terms calldata t,Standby calldata backup) external payable returns(uint256 id){
        if(t.compute==address(0) || backup.executor==address(0) || backup.executor==t.compute ||
           backup.primaryKey==0 || backup.backupKey==0 || backup.primaryKey==backup.backupKey || backup.grace<5) revert Invalid();
        id=_create(name,goal,t); standbys[id]=backup;
    }
    function _create(string calldata name, string calldata goal, Terms calldata t) private returns (uint256 id) {
        if (bytes(name).length == 0 || bytes(name).length > 64 || bytes(goal).length == 0 || bytes(goal).length > 512 ||
            t.skill.code.length == 0 || t.executorFee == 0 || t.cadence < 5 || t.cadence > 30 days ||
            (t.compute == address(0) && (t.computeFee != 0 || t.storageFee != 0)) ||
            (t.compute != address(0) && (t.ownerEncryptionKey == 0 || t.computeFee == 0)) ||
            (t.storageFee != 0 && t.storagePayee == address(0))) revert Invalid();
        if (msg.value < price(t)) revert Insufficient();
        id = ++count;
        Agent storage a = agents[id];
        a.owner = msg.sender; a.name = name; a.goal = goal; a.terms = t;
        a.credit = msg.value; a.due = uint64(block.timestamp);
        emit Created(id, msg.sender, name);
        emit Funded(id, msg.sender, msg.value);
    }
    function fund(uint256 id) external payable {
        Agent storage a = agents[id];
        if (a.owner == address(0) || msg.value == 0) revert Invalid();
        a.credit += msg.value;
        emit Funded(id, msg.sender, msg.value);
    }
    function pause(uint256 id, bool paused) external {
        Agent storage a = agents[id];
        if (msg.sender != a.owner) revert Unauthorized();
        a.paused = paused;
        emit Configuration(id, paused, a.terms.compute);
    }
    function replaceCompute(uint256 id, address next, bytes32 resealedRoot) external {
        Agent storage a = agents[id];
        if (msg.sender != a.owner) revert Unauthorized();
        if (!a.paused || a.terms.compute == address(0) || next == address(0)) revert Invalid();
        if ((a.memoryRoot == 0) != (resealedRoot == 0)) revert Invalid();
        a.terms.compute = next; a.memoryRoot = resealedRoot; delete standbys[id];
        emit Configuration(id, true, next);
    }
    function refund(uint256 id) external {
        Agent storage a = agents[id];
        if (msg.sender != a.owner) revert Unauthorized();
        if (!a.paused || a.credit == 0) revert Invalid();
        payableCredit[msg.sender] += a.credit;
        a.credit = 0;
    }
    function sponsor(uint256 id, uint128 reward) external payable {
        if (agents[id].owner == address(0) || reward == 0 || msg.value < reward || msg.value > type(uint128).max) revert Invalid();
        Sponsorship storage s = sponsors[id];
        if (s.remaining != 0 && s.sponsor != msg.sender) revert Unauthorized();
        s.sponsor = msg.sender; s.reward = reward; s.remaining += uint128(msg.value);
        emit Sponsored(id, msg.sender, msg.value, reward);
    }
    function reclaimSponsor(uint256 id) external {
        Sponsorship storage s = sponsors[id];
        if (msg.sender != s.sponsor) revert Unauthorized();
        payableCredit[msg.sender] += s.remaining;
        delete sponsors[id];
    }
    function turn(uint256 id, uint64 expected, bytes32 root) external {
        Agent storage a = agents[id];
        Terms memory t = a.terms;
        if (a.owner == address(0) || a.paused || block.timestamp < a.due) revert NotReady();
        if (a.sequence != expected) revert Stale();
        if (t.compute == address(0)) {
            if (root != 0) revert Unauthorized();
        } else {
            Standby memory backup = standbys[id];
            bool takeover = msg.sender == backup.executor && block.timestamp >= uint256(a.due) + backup.grace;
            if (root == 0 || (msg.sender != t.compute && !takeover)) revert Unauthorized();
        }
        uint256 cost = price(t);
        if (a.credit < cost) revert Insufficient();
        uint256 value = ISkill(t.skill).observe{gas: 65000}(a.credit, cost);
        bool signal = value <= t.threshold;
        a.credit -= cost; a.sequence++; a.due = uint64(block.timestamp + t.cadence);
        a.memoryRoot = root; a.lastValue = value;
        payableCredit[msg.sender] += t.executorFee;
        if (t.computeFee != 0) payableCredit[msg.sender] += t.computeFee;
        if (t.storageFee != 0) payableCredit[t.storagePayee] += t.storageFee;
        Sponsorship storage s = sponsors[id];
        uint256 earned;
        if (signal && s.reward != 0 && s.remaining >= s.reward) {
            earned = s.reward; s.remaining -= s.reward; a.credit += earned;
        }
        emit Turn(id, a.sequence, msg.sender, value, signal, root, cost, earned);
    }
    function withdraw() external {
        uint256 amount = payableCredit[msg.sender];
        if (amount == 0) revert Insufficient();
        payableCredit[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value:amount}("");
        if (!ok) revert Invalid();
        emit Withdrawn(msg.sender, amount);
    }
}

// Six decimal local asset used only to exercise the original Uniswap V2 contracts.
contract TestDollar {
    string public constant name = "Test USD Coin";
    string public constant symbol = "tUSDC";
    uint8 public constant decimals = 6;
    mapping(address=>uint256) public balanceOf;
    mapping(address=>mapping(address=>uint256)) public allowance;
    event Transfer(address indexed from,address indexed to,uint256 value);
    event Approval(address indexed owner,address indexed spender,uint256 value);
    constructor() { balanceOf[msg.sender] = 10000000e6; emit Transfer(address(0),msg.sender,10000000e6); }
    function transfer(address to,uint256 value) external returns(bool) { _move(msg.sender,to,value); return true; }
    function approve(address who,uint256 value) external returns(bool) { allowance[msg.sender][who]=value; emit Approval(msg.sender,who,value); return true; }
    function transferFrom(address from,address to,uint256 value) external returns(bool) {
        allowance[from][msg.sender]-=value; _move(from,to,value); return true;
    }
    function _move(address from,address to,uint256 value) private {
        require(to!=address(0)); balanceOf[from]-=value; balanceOf[to]+=value; emit Transfer(from,to,value);
    }
}
