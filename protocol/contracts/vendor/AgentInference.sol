// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import "./Relay.sol";

/// ETH credit for interactive inference. Each wallet-approved order names its operator and immutable rates.
contract AgentInference {
    Relay public immutable registry;
    enum State { None, Reserved, Paid, Released }
    struct Order {
        address owner; address operator; uint256 agent; bytes32 model;
        uint64 inRate; uint64 outRate; uint32 maxIn; uint32 maxOut;
        uint64 expiry; State state; bytes32 resultHash;
    }
    mapping(bytes32 => Order) public orders;
    mapping(uint256 => uint256) public available;
    mapping(address => uint256) public earned;
    struct Grant {address delegate; address operator; bytes32 product; uint128 remaining; uint128 maxOrder; uint64 until; uint32 interval; uint64 nextPurchase;}
    mapping(uint256=>mapping(uint8=>Grant)) public grants;
    mapping(uint256=>bytes32) public deliveryKey;
    struct Slot {address buyer; address operator; uint256 agent; bytes32 product; uint64 rate; uint32 duration; uint64 deadline; uint64 start; State state;}
    mapping(bytes32=>Slot) public slots;
    mapping(address=>bytes32) public activeSlot;
    event SpendingSet(uint256 indexed agent,uint8 indexed service,address indexed delegate);
    event SlotBooked(bytes32 indexed request,uint256 indexed agent,address indexed operator);
    event SlotStarted(bytes32 indexed request,uint64 start);
    event SlotClosed(bytes32 indexed request,uint256 secondsUsed,uint256 charge);
    function setSpending(uint256 agent,uint8 service,address delegate,address operator,bytes32 product,uint128 budget,uint128 maxOrder,uint64 until,uint32 interval,bytes32 recipient) external ownerOf(agent) {
        require(recipient!=0 && service<3 && delegate!=address(0) && operator!=address(0) && product!=0 && maxOrder>0 && maxOrder<=budget && until>block.timestamp && interval>0,"grant");
        deliveryKey[agent]=recipient;
        grants[agent][service]=Grant(delegate,operator,product,budget,maxOrder,until,interval,0);
        emit SpendingSet(agent,service,delegate);
    }
    function revoke(uint256 agent,uint8 service) external ownerOf(agent) {delete grants[agent][service];emit SpendingSet(agent,service,address(0));}
    function authorize(uint256 agent,uint8 service,address operator,bytes32 product,uint256 maximum,uint64 expiry) private returns(address owner) {
        Relay.Agent memory current = registry.get(agent);
        owner = current.owner;
        if (msg.sender == owner) return owner;
        require(!current.paused, "agent paused");
        Grant storage g=grants[agent][service];
        require(g.delegate==msg.sender && g.operator==operator && g.product==product && expiry<=g.until && block.timestamp>=g.nextPurchase && maximum<=g.maxOrder && maximum<=g.remaining,"spending policy");
        require(maximum <= freeGrant(agent,service,g), CodingAllowanceReserved());
        g.remaining-=uint128(maximum);g.nextPurchase=uint64(block.timestamp)+g.interval;
    }
    function bookSlot(bytes32 request,uint256 agent,address operator,bytes32 product,uint64 rate,uint32 duration,uint64 deadline) external {
        require(request!=0 && slots[request].state==State.None && operator!=address(0) && product!=0 && rate>0 && duration>0 && duration<=1 days && deadline>block.timestamp && deadline<=block.timestamp+15 minutes,"slot");
        uint256 cap=uint256(rate)*duration; authorize(agent,1,operator,product,cap,deadline+duration);
        takeCredit(agent,cap,0);
        slots[request]=Slot(msg.sender,operator,agent,product,rate,duration,deadline,0,State.Reserved);
        emit SlotBooked(request,agent,operator);
    }
    function activateSlot(bytes32 request) external {
        Slot storage s=slots[request];require(s.operator==msg.sender && s.state==State.Reserved && s.start==0 && block.timestamp<s.deadline,"pending slot");
        bytes32 prior=activeSlot[msg.sender];if(prior!=0)closeSlot(prior);
        require(activeSlot[msg.sender]==0,"capacity");s.start=uint64(block.timestamp);activeSlot[msg.sender]=request;emit SlotStarted(request,s.start);
    }
    function closeSlot(bytes32 request) public {
        Slot storage s=slots[request];require(s.state==State.Reserved,"closed slot");
        uint256 elapsed; bool expired;
        if(s.start==0){expired=block.timestamp>=s.deadline;}else{elapsed=block.timestamp-s.start;expired=elapsed>=s.duration;if(expired)elapsed=s.duration;}
        require(expired || msg.sender==s.buyer || msg.sender==registry.get(s.agent).owner || (s.start==0 && msg.sender==s.operator),"active lease");
        if(s.start!=0)delete activeSlot[s.operator];s.state=elapsed==0?State.Released:State.Paid;
        uint256 charge=elapsed*s.rate;earned[s.operator]+=charge;available[s.agent]+=(uint256(s.duration)*s.rate)-charge;
        emit SlotClosed(request,elapsed,charge);
    }
    event Funded(uint256 indexed agent, uint256 amount);
    event Reserved(bytes32 indexed request, uint256 indexed agent, address indexed operator, uint256 maximum);
    event Paid(bytes32 indexed request, uint256 inputTokens, uint256 outputTokens, uint256 charge, bytes32 resultHash);
    event Released(bytes32 indexed request, uint256 amount);
    constructor(address relay) { registry = Relay(relay); }
    modifier ownerOf(uint256 agent) {require(registry.get(agent).owner==msg.sender,"agent owner");_;}
    function fund(uint256 agent) external payable ownerOf(agent) {require(msg.value>0,"amount");available[agent]+=msg.value;emit Funded(agent,msg.value);}
    uint16 public constant purchasingVersion = 2;

    /// An irrevocable credit to an existing agent. The payer receives no spending or withdrawal rights.
    function sponsorPurchases(uint256 agent) external payable {
        registry.get(agent);
        require(msg.value > 0, "amount");
        available[agent] += msg.value;
        emit Funded(agent, msg.value);
    }
    // Both encrypted packets are carried in transaction calldata. Exact block references
    // let readers recover them without indexing an agent's entire history.
    uint8 public constant deliveryVersion = 1;
    struct Delivery { uint128 fee; uint64 requestBlock; uint64 replyBlock; }
    mapping(bytes32 => Delivery) public deliveries;
    mapping(address => bytes32) public inboxKeys;
    event DeliveryRequested(address indexed operator, bytes32 indexed request, bytes32 packetDigest);
    event ReplyDelivered(bytes32 indexed request, bytes32 indexed digest, uint128 fee);
    function setInboxKey(bytes32 key) external { require(key != 0, "key"); inboxKeys[msg.sender] = key; }

    function reserveWithDelivery(bytes32 request,uint256 agent,address operator,bytes32 model,uint64 inRate,uint64 outRate,uint32 maxIn,uint32 maxOut,uint64 expiry,uint128 fee,bytes32 key,bytes calldata packet) external payable {
        WorkspaceQuote memory noLease;
        reserveDelivery(request,agent,expiry,CodingTerms(operator,model,inRate,outRate,maxIn,maxOut,fee,key,noLease),packet);
    }

    uint8 public constant workspaceBillingVersion = 1;
    uint32 private constant sandboxDepositUact = 500000;
    struct WorkspaceQuote {
        bytes32 offer;
        bytes32 akashAccount;
        address verifier;
        uint64 weiPerUact;
        uint64 weiPerUakt;
        uint32 gasCapUakt;
    }
    struct WorkspaceExpense {
        WorkspaceQuote quote;
        uint64 dseq;
        uint64 deadline;
        State state;
        uint128 charge;
        bytes32 closure;
    }
    error InvalidDeliveryTerms();
    error InvalidPacketSize();
    error InvalidWorkspace();
    error WorkspaceCredit();
    error InvalidExpenseClaim();
    error InvalidCodingTask();
    error CodingTaskActive();
    error CodingWindowClosed();
    error WrongCodingDelegate();
    error CodingTermsChanged();
    error CodingCreditReserved();
    error CodingAllowanceReserved();
    uint8 public constant codingQueueVersion = 1;
    bytes8 private constant scheduledPrefix = 0x524c59574a4f4231;
    struct CodingTerms {
        address operator;
        bytes32 model;
        uint64 inRate;
        uint64 outRate;
        uint32 maxIn;
        uint32 maxOut;
        uint128 fee;
        bytes32 key;
        WorkspaceQuote workspace;
    }
    struct CodingJob {
        bytes32 request;
        bytes32 digest;
        bytes32 recipient;
        bytes32 offer;
        address operator;
        address delegate;
        uint64 firstStart;
        uint64 lastStart;
        uint64 submittedBlock;
        uint256 maximum;
    }
    mapping(uint256 => CodingJob) public codingJobs;
    struct CodingAllowances { bytes32 model; bytes32 workspace; uint256 modelMaximum; }
    mapping(uint256 => CodingAllowances) private codingAllowances;
    event CodingQueued(uint256 indexed agent, bytes32 indexed request, address indexed delegate);
    event CodingCancelled(uint256 indexed agent, bytes32 indexed request);

    function heldCredit(uint256 agent) private view returns (uint256) {
        CodingJob storage job = codingJobs[agent];
        if (block.timestamp > job.lastStart) return 0;
        uint256 balance = available[agent];
        return balance < job.maximum ? balance : job.maximum;
    }

    function freeGrant(uint256 agent,uint8 service,Grant storage grant) private view returns (uint256) {
        CodingJob storage job = codingJobs[agent];
        if (block.timestamp > job.lastStart || grant.delegate != job.delegate ||
            grant.operator != job.operator) return grant.remaining;
        CodingAllowances storage terms = codingAllowances[agent];
        uint256 required;
        if (service == 0 && grant.product == terms.model) required = terms.modelMaximum;
        else if (service == 2 && grant.product == terms.workspace) required = job.maximum - terms.modelMaximum;
        else return grant.remaining;
        if (block.timestamp + grant.interval > job.firstStart || grant.remaining <= required) return 0;
        unchecked { return grant.remaining - required; }
    }

    /// Credit and grant capacity left for purchases other than the queued job.
    function purchaseBudget(uint256 agent,uint8 service) external view returns (uint256 held,uint256 freeCredit,uint256 allowance) {
        held = heldCredit(agent);
        freeCredit = available[agent] - held;
        allowance = freeGrant(agent,service,grants[agent][service]);
    }

    function takeCredit(uint256 agent,uint256 amount,uint256 contribution) private {
        uint256 balance = available[agent] + contribution;
        require(amount > 0 && balance >= amount, "credit");
        uint256 remaining = balance - amount;
        require(remaining >= heldCredit(agent), CodingCreditReserved());
        available[agent] = remaining;
    }

    function codingRequest(uint256 agent, bytes32 seed) public view returns (bytes32) {
        uint256 hash = uint256(keccak256(abi.encode(block.chainid,address(this),agent,seed)));
        return bytes32(scheduledPrefix) | bytes32(hash & type(uint192).max);
    }
    function isQueuedId(bytes32 request) private pure returns (bool) {
        return bytes8(request) == scheduledPrefix;
    }
    function queueCoding(uint256 agent,bytes32 seed,address delegate,bytes32 recipient,uint64 firstStart,uint64 lastStart,CodingTerms calldata terms,bytes calldata packet) external ownerOf(agent) {
        require(seed != 0 && delegate != address(0) && delegate != msg.sender && recipient != 0, WrongCodingDelegate());
        require(firstStart <= lastStart && block.timestamp <= lastStart && lastStart <= block.timestamp + 30 days, CodingWindowClosed());
        require(terms.operator != address(0) && terms.key != 0 && inboxKeys[terms.operator] == terms.key && packet.length > 0 && packet.length <= 24000, InvalidCodingTask());
        require(terms.model != 0 && terms.fee > 0 && terms.maxIn > 0 && terms.maxOut > 0, InvalidCodingTask());
        uint256 modelMaximum = modelQuoteMaximum(terms);
        uint256 maximum = modelMaximum;
        bytes32 leaseProduct;
        if (terms.workspace.offer != 0) {
            checkWorkspaceQuote(terms.workspace,terms.operator);
            require(!usedWorkspaceOffers[keccak256(abi.encode(agent,terms.operator,terms.workspace.offer))], CodingTaskActive());
            maximum += workspaceMaximum(terms.workspace);
            leaseProduct = workspaceProduct(terms.workspace);
        } else {
            WorkspaceQuote memory empty;
            require(keccak256(abi.encode(terms.workspace)) == keccak256(abi.encode(empty)), InvalidCodingTask());
        }
        bytes32 request = codingRequest(agent,seed);
        CodingJob storage prior = codingJobs[agent];
        require(prior.request == 0 || block.timestamp > prior.lastStart, CodingTaskActive());
        if (prior.request != 0) emit CodingCancelled(agent,prior.request);
        require(orders[request].state == State.None, InvalidCodingTask());
        codingJobs[agent] = CodingJob(request,keccak256(abi.encode(terms,keccak256(packet))),recipient,
            terms.workspace.offer,terms.operator,delegate,firstStart,lastStart,uint64(block.number),maximum);
        codingAllowances[agent] = CodingAllowances(terms.model,leaseProduct,modelMaximum);
        emit CodingQueued(agent,request,delegate);
    }

    function cancelCoding(uint256 agent, bytes32 request) external {
        CodingJob storage job = codingJobs[agent];
        require(request != 0 && request == job.request, InvalidCodingTask());
        require(block.timestamp > job.lastStart || registry.get(agent).owner == msg.sender, WrongCodingDelegate());
        delete codingJobs[agent];
        emit CodingCancelled(agent,request);
    }

    function activateCodingJob(bytes32 request,uint256 agent,uint64 expiry,CodingTerms memory terms,bytes calldata packet) private {
        CodingJob storage job = codingJobs[agent];
        require(job.request == request && job.delegate == msg.sender && msg.value == 0, WrongCodingDelegate());
        require(block.timestamp >= job.firstStart && block.timestamp <= job.lastStart &&
            expiry > block.timestamp + 600 && expiry <= block.timestamp + 840 && expiry <= job.lastStart + 840, CodingWindowClosed());
        require(deliveryKey[agent] == job.recipient && job.digest == keccak256(abi.encode(terms,keccak256(packet))), CodingTermsChanged());
        delete codingJobs[agent];
    }

    mapping(bytes32 => WorkspaceExpense) private workspaceExpenses;
    mapping(bytes32 => bool) public processedClosures;
    mapping(bytes32 => bool) private usedWorkspaceOffers;
    event WorkspaceReserved(bytes32 indexed request, bytes32 indexed offer, address indexed verifier, uint256 maximum);
    event WorkspaceReported(bytes32 indexed request, address indexed verifier, uint64 dseq);
    event WorkspaceSettled(bytes32 indexed request, bytes32 indexed closure, uint32 paidUact, uint32 refundUact, uint64 gasUakt, uint256 charge, uint256 released);
    event WorkspaceReleased(bytes32 indexed request, uint256 released);

    function workspaceExpense(bytes32 request) external view returns (WorkspaceExpense memory) {
        return workspaceExpenses[request];
    }

    // Grants bind prices, settlement authority and the Akash account across single-use offers.
    function workspaceProduct(WorkspaceQuote memory q) public pure returns (bytes32) {
        return keccak256(abi.encode("akash.sandbox-2.cpu.v1", q.akashAccount, q.verifier, q.weiPerUact, q.weiPerUakt, q.gasCapUakt));
    }

    function workspaceMaximum(WorkspaceQuote memory q) public pure returns (uint256) {
        return uint256(sandboxDepositUact) * q.weiPerUact + uint256(q.gasCapUakt) * q.weiPerUakt;
    }

    function reserveWorkspaceDelivery(bytes32 request,uint256 agent,address operator,bytes32 model,uint64 inRate,uint64 outRate,uint32 maxIn,uint32 maxOut,uint64 expiry,uint128 fee,bytes32 key,bytes calldata packet,WorkspaceQuote calldata quote) external payable {
        checkWorkspaceQuote(quote,operator);
        reserveDelivery(request,agent,expiry,CodingTerms(operator,model,inRate,outRate,maxIn,maxOut,fee,key,quote),packet);
    }

    function checkWorkspaceQuote(WorkspaceQuote memory quote,address operator) private pure {
        require(quote.offer != 0 && quote.akashAccount != 0 && quote.verifier != address(0) && quote.verifier != operator, InvalidWorkspace());
        require(quote.weiPerUact > 0 && quote.weiPerUakt > 0 && quote.gasCapUakt > 0, InvalidWorkspace());
    }
    function reportWorkspace(bytes32 request, uint64 dseq) external {
        WorkspaceExpense storage e = workspaceExpenses[request];
        require(msg.sender == orders[request].operator && e.state == State.Reserved && block.timestamp < e.deadline, InvalidExpenseClaim());
        require(dseq > 0 && (e.dseq == 0 || e.dseq == dseq), InvalidExpenseClaim());
        if (e.dseq != 0) return;
        e.dseq = dseq;
        emit WorkspaceReported(request,e.quote.verifier,dseq);
    }

    // The named verifier attests to a reconciled Akash sandbox closure. Base enforces the quoted ceiling.
    function settleWorkspace(bytes32 request,bytes32 closure,uint32 paidUact,uint32 refundUact,uint64 gasUakt) external {
        WorkspaceExpense storage e = workspaceExpenses[request];
        require(e.state == State.Reserved && block.timestamp < e.deadline && e.dseq != 0 && msg.sender == e.quote.verifier, InvalidExpenseClaim());
        require(closure != 0 && !processedClosures[closure] && uint256(paidUact) + refundUact == sandboxDepositUact, InvalidExpenseClaim());
        uint256 reimbursableGas = gasUakt < e.quote.gasCapUakt ? gasUakt : e.quote.gasCapUakt;
        uint256 charge = uint256(paidUact) * e.quote.weiPerUact + reimbursableGas * e.quote.weiPerUakt;
        uint256 released = workspaceMaximum(e.quote) - charge;
        e.state = State.Paid;
        processedClosures[closure] = true;
        e.charge = uint128(charge);
        e.closure = closure;
        Order storage order = orders[request];
        earned[order.operator] += charge;
        available[order.agent] += released;
        emit WorkspaceSettled(request,closure,paidUact,refundUact,gasUakt,charge,released);
    }

    function releaseWorkspace(bytes32 request) external {
        WorkspaceExpense storage e = workspaceExpenses[request];
        require(e.state == State.Reserved && block.timestamp >= e.deadline, InvalidExpenseClaim());
        e.state = State.Released;
        uint256 maximum = workspaceMaximum(e.quote);
        available[orders[request].agent] += maximum;
        emit WorkspaceReleased(request,maximum);
    }

    function reserveDelivery(bytes32 request,uint256 agent,uint64 expiry,CodingTerms memory terms,bytes calldata packet) private {
        require(terms.fee > 0 && terms.key != 0 && inboxKeys[terms.operator] == terms.key, InvalidDeliveryTerms());
        require(packet.length > 0 && packet.length <= 24000, InvalidPacketSize());
        WorkspaceQuote memory quote = terms.workspace;
        if (isQueuedId(request)) {
            activateCodingJob(request,agent,expiry,terms,packet);
        } else if (quote.offer != 0) {
            CodingJob storage job = codingJobs[agent];
            require(job.offer != quote.offer || job.operator != terms.operator || block.timestamp > job.lastStart,CodingTaskActive());
        }
        uint256 leaseMaximum = quote.offer == 0 ? 0 : workspaceMaximum(quote);
        reserveOrder(request,agent,expiry,terms,leaseMaximum);
        deliveries[request] = Delivery(terms.fee,uint64(block.number),0);
        emit DeliveryRequested(terms.operator,request,keccak256(packet));
        if (leaseMaximum == 0) return;
        bytes32 offerKey = keccak256(abi.encode(agent, terms.operator, quote.offer));
        require(!usedWorkspaceOffers[offerKey], CodingTaskActive());
        usedWorkspaceOffers[offerKey] = true;
        uint64 deadline = expiry + 30 minutes;
        authorize(agent,2,terms.operator,workspaceProduct(quote),leaseMaximum,deadline);
        workspaceExpenses[request] = WorkspaceExpense(quote,0,deadline,State.Reserved,0,0);
        emit WorkspaceReserved(request,quote.offer,quote.verifier,leaseMaximum);
    }

    function reserve(bytes32 request,uint256 agent,address operator,bytes32 model,uint64 inRate,uint64 outRate,uint32 maxIn,uint32 maxOut,uint64 expiry) external payable {
        require(!isQueuedId(request), InvalidCodingTask());
        WorkspaceQuote memory noLease;
        reserveOrder(request,agent,expiry,CodingTerms(operator,model,inRate,outRate,maxIn,maxOut,0,0,noLease),0);
    }
    function modelQuoteMaximum(CodingTerms memory terms) private pure returns (uint256) {
        return uint256(terms.inRate)*terms.maxIn + uint256(terms.outRate)*terms.maxOut + terms.fee;
    }
    function reserveOrder(bytes32 request,uint256 agent,uint64 expiry,CodingTerms memory terms,uint256 leaseMaximum) private {
        require(orders[request].state==State.None && terms.operator!=address(0) && request!=bytes32(0),"order");
        require(expiry>block.timestamp && expiry<=block.timestamp+15 minutes && terms.maxIn>0 && terms.maxOut>0,"bounds");
        uint256 maximum = modelQuoteMaximum(terms);
        address owner=authorize(agent,0,terms.operator,terms.model,maximum,expiry);
        takeCredit(agent,maximum + leaseMaximum,msg.value);
        orders[request]=Order(owner,terms.operator,agent,terms.model,terms.inRate,terms.outRate,terms.maxIn,terms.maxOut,expiry,State.Reserved,bytes32(0));
        emit Reserved(request,agent,terms.operator,maximum);
    }
    function settle(bytes32 request,uint32 inputTokens,uint32 outputTokens,bytes32 resultHash) external {
        require(deliveries[request].fee == 0, InvalidDeliveryTerms());
        settleOrder(request,inputTokens,outputTokens,resultHash,0);
    }
    function settleWithDelivery(bytes32 request,uint32 inputTokens,uint32 outputTokens,bytes calldata envelope) external {
        Delivery storage d = deliveries[request];
        require(d.fee > 0 && envelope.length > 0 && envelope.length <= 24000, InvalidDeliveryTerms());
        bytes32 digest = keccak256(envelope);
        settleOrder(request,inputTokens,outputTokens,digest,d.fee);
        d.replyBlock = uint64(block.number);
        emit ReplyDelivered(request,digest,d.fee);
    }
    function settleOrder(bytes32 request,uint32 inputTokens,uint32 outputTokens,bytes32 resultHash,uint128 fee) private {
        Order storage o=orders[request];
        require(o.state==State.Reserved && o.operator==msg.sender && block.timestamp<o.expiry,"operator or expiry");
        require(inputTokens<=o.maxIn && outputTokens<=o.maxOut && resultHash!=bytes32(0),"meter");
        uint256 charge=uint256(inputTokens)*o.inRate+uint256(outputTokens)*o.outRate+fee;
        uint256 maximum=uint256(o.maxIn)*o.inRate+uint256(o.maxOut)*o.outRate+deliveries[request].fee;
        o.state=State.Paid;o.resultHash=resultHash;available[o.agent]+=maximum-charge;earned[msg.sender]+=charge;
        emit Paid(request,inputTokens,outputTokens,charge,resultHash);
    }
    function release(bytes32 request) external {
        Order storage o=orders[request];require(o.state==State.Reserved && (o.operator==msg.sender || block.timestamp>=o.expiry),"active");
        o.state=State.Released; uint256 maximum=uint256(o.maxIn)*o.inRate+uint256(o.maxOut)*o.outRate+deliveries[request].fee;
        available[o.agent]+=maximum;emit Released(request,maximum);
    }
    function withdrawUnused(uint256 agent) external ownerOf(agent) {
        uint256 value=available[agent]-heldCredit(agent);available[agent]-=value;pay(value);
    }
    event EarningsWithdrawn(address indexed operator, uint256 amount);
    function withdrawEarned() external {
        uint256 value = earned[msg.sender];
        earned[msg.sender] = 0;
        pay(value);
        emit EarningsWithdrawn(msg.sender,value);
    }
    error EmptyWithdrawal();
    error TransferFailed();
    function pay(uint256 value) private {
        require(value > 0, EmptyWithdrawal());
        (bool ok,) = msg.sender.call{value:value}("");
        require(ok, TransferFailed());
    }
}
