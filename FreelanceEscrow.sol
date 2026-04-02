// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

/**
 * @title DeFreelance - Decentralized Freelance Escrow
 * @dev Compiles on Remix without --via-ir. All view functions return
 *      narrow tuples (≤5 values) to avoid ABI-encoder stack overflow.
 */
contract FreelanceEscrow {

    // ═══════════════════════════════════════════════════════════
    //  SECURITY
    // ═══════════════════════════════════════════════════════════

    uint256 private _locked = 1;
    modifier nonReentrant() {
        require(_locked == 1, "Reentrant");
        _locked = 2;
        _;
        _locked = 1;
    }

    bool public paused;
    modifier whenNotPaused() { require(!paused, "Paused"); _; }

    // ═══════════════════════════════════════════════════════════
    //  ENUMS & STRUCTS
    // ═══════════════════════════════════════════════════════════

    enum MilestoneState { PENDING, IN_PROGRESS, SUBMITTED, APPROVED, PAID, DISPUTED, RESOLVED }
    enum Verdict        { NONE, FREELANCER_WINS, CLIENT_WINS, SPLIT }
    enum JobState       { ACTIVE, COMPLETED, CANCELLED }

    struct UserProfile {
        string  displayName;
        bool    isRegistered;
        bool    isBanned;
        uint256 jobsAsClient;
        uint256 jobsAsFreelancer;
        uint256 totalEarned;
        uint256 totalSpent;
        uint256 disputesWon;
        uint256 disputesLost;
        uint256 totalRatingScore;
        uint256 ratingCount;
    }

    struct Milestone {
        uint256        id;
        string         description;
        uint256        amount;
        MilestoneState state;
        string         deliverableHash;
        uint256        reviewDeadline;
    }

    /// @dev Input struct for createJob — keeps stack depth under 16.
    struct CreateParams {
        string    title;
        string    scope;
        address   freelancer;
        address   arbitrator;
        uint256[] amounts;
        string[]  descs;
    }

    struct Job {
        uint256  jobId;
        string   title;
        string   scopeHash;
        address  client;
        address  freelancer;
        address  arbitrator;
        uint256  totalBudget;
        uint256  platformFee;
        uint256  escrowBalance;
        uint256  releasedAmount;
        uint256  milestoneCount;
        JobState state;
        bool     clientRated;
        bool     freelancerRated;
    }

    // ═══════════════════════════════════════════════════════════
    //  STATE
    // ═══════════════════════════════════════════════════════════

    address public admin;
    uint256 public feeBasisPoints      = 250;          // 2.5 %
    uint256 public minEscrowAmount     = 0.001 ether;
    uint256 public maxReviewWindowDays = 30;
    uint256 public accumulatedFees;
    uint256 public totalJobsCreated;
    uint256 public totalValueEscrowed;
    uint256 public nextJobId = 1;

    // Internal mappings — no auto-generated public getters
    // (returning a 14-field Job struct causes stack overflow)
    mapping(uint256 => Job)                            internal _jobs;
    mapping(uint256 => mapping(uint256 => Milestone))  internal _ms;
    mapping(address => UserProfile)                    internal _users;
    mapping(address => bool) public approvedArbitrators;

    // ═══════════════════════════════════════════════════════════
    //  EVENTS
    // ═══════════════════════════════════════════════════════════

    event UserRegistered(address indexed user, string name);
    event UserBanned(address indexed user);
    event UserUnbanned(address indexed user);
    event ArbitratorAdded(address indexed arb);
    event ArbitratorRemoved(address indexed arb);
    event JobCreated(uint256 indexed jobId, address indexed client, address indexed freelancer, uint256 budget);
    event JobCancelled(uint256 indexed jobId, uint256 refund);
    event MilestoneStarted(uint256 indexed jobId, uint256 mid);
    event MilestoneSubmitted(uint256 indexed jobId, uint256 mid, string hash, uint256 deadline);
    event MilestoneApproved(uint256 indexed jobId, uint256 mid, uint256 amount);
    event DisputeRaised(uint256 indexed jobId, uint256 mid, address by, string evidence);
    event DisputeResolved(uint256 indexed jobId, uint256 mid, Verdict verdict);
    event ReviewExtended(uint256 indexed jobId, uint256 mid, uint256 newDeadline);
    event UserRated(uint256 indexed jobId, address indexed rater, address indexed ratee, uint256 score);
    event FeeCollected(uint256 indexed jobId, uint256 fee);
    event FeesWithdrawn(address indexed to, uint256 amount);
    event ContractPaused(address indexed by);
    event ContractUnpaused(address indexed by);

    // ═══════════════════════════════════════════════════════════
    //  MODIFIERS
    // ═══════════════════════════════════════════════════════════

    modifier onlyAdmin()                    { require(msg.sender == admin, "Only admin"); _; }
    modifier onlyRegistered()               { require(_users[msg.sender].isRegistered, "Not registered"); _; }
    modifier notBanned()                    { require(!_users[msg.sender].isBanned, "Banned"); _; }
    modifier onlyClient(uint256 j)          { require(msg.sender == _jobs[j].client, "Only client"); _; }
    modifier onlyFreelancer(uint256 j)      { require(msg.sender == _jobs[j].freelancer, "Only freelancer"); _; }
    modifier onlyJobArbitrator(uint256 j)   { require(msg.sender == _jobs[j].arbitrator, "Only arbitrator"); _; }
    modifier jobActive(uint256 j)           { require(_jobs[j].state == JobState.ACTIVE, "Not active"); _; }

    // ═══════════════════════════════════════════════════════════
    //  CONSTRUCTOR
    // ═══════════════════════════════════════════════════════════

    constructor() {
        admin = msg.sender;
        _users[msg.sender] = UserProfile("Platform Admin", true, false, 0,0,0,0,0,0,0,0);
        approvedArbitrators[msg.sender] = true;
        emit UserRegistered(msg.sender, "Platform Admin");
        emit ArbitratorAdded(msg.sender);
    }

    // ═══════════════════════════════════════════════════════════
    //  ADMIN
    // ═══════════════════════════════════════════════════════════

    function setFeePercent(uint256 bps) external onlyAdmin {
        require(bps <= 1000, "Max 10%");
        feeBasisPoints = bps;
    }
    function setMinEscrow(uint256 v) external onlyAdmin { minEscrowAmount = v; }
    function setMaxReviewWindow(uint256 d) external onlyAdmin {
        require(d >= 1 && d <= 90, "1-90");
        maxReviewWindowDays = d;
    }
    function addArbitrator(address a) external onlyAdmin {
        require(a != address(0) && _users[a].isRegistered, "Invalid");
        approvedArbitrators[a] = true;
        emit ArbitratorAdded(a);
    }
    function removeArbitrator(address a) external onlyAdmin {
        approvedArbitrators[a] = false;
        emit ArbitratorRemoved(a);
    }
    function banUser(address u) external onlyAdmin {
        require(u != admin, "Cannot ban admin");
        _users[u].isBanned = true;
        emit UserBanned(u);
    }
    function unbanUser(address u) external onlyAdmin {
        _users[u].isBanned = false;
        emit UserUnbanned(u);
    }
    function togglePause() external onlyAdmin {
        paused = !paused;
        if (paused) emit ContractPaused(msg.sender);
        else emit ContractUnpaused(msg.sender);
    }
    function withdrawFees(address payable to) external onlyAdmin nonReentrant {
        uint256 a = accumulatedFees;
        require(a > 0, "No fees");
        accumulatedFees = 0;
        (bool ok,) = to.call{value: a}("");
        require(ok, "Transfer failed");
        emit FeesWithdrawn(to, a);
    }

    // ═══════════════════════════════════════════════════════════
    //  REGISTRATION
    // ═══════════════════════════════════════════════════════════

    function registerUser(string calldata name) external whenNotPaused {
        require(!_users[msg.sender].isRegistered, "Already registered");
        require(bytes(name).length > 0 && bytes(name).length <= 50, "1-50 chars");
        _users[msg.sender] = UserProfile(name, true, false, 0,0,0,0,0,0,0,0);
        emit UserRegistered(msg.sender, name);
    }

    // ═══════════════════════════════════════════════════════════
    //  CREATE JOB  (struct input keeps stack ≤ 12 slots)
    // ═══════════════════════════════════════════════════════════

    function createJob(CreateParams calldata p)
        external payable whenNotPaused onlyRegistered notBanned nonReentrant
        returns (uint256)
    {
        _validateCreate(p);

        uint256 total = _sumAmounts(p.amounts);
        require(total >= minEscrowAmount, "Below min");

        uint256 fee = (total * feeBasisPoints) / 10000;
        require(msg.value == total + fee, "Wrong ETH");
        accumulatedFees += fee;

        uint256 jid = nextJobId++;
        _storeJob(jid, p, total, fee);
        _storeMilestones(jid, p.amounts, p.descs);

        _users[msg.sender].jobsAsClient++;
        _users[p.freelancer].jobsAsFreelancer++;
        totalJobsCreated++;
        totalValueEscrowed += total;

        emit JobCreated(jid, msg.sender, p.freelancer, total);
        emit FeeCollected(jid, fee);
        return jid;
    }

    function cancelJob(uint256 jid) external onlyClient(jid) jobActive(jid) nonReentrant {
        Job storage j = _jobs[jid];
        for (uint256 i = 0; i < j.milestoneCount; i++)
            require(_ms[jid][i].state == MilestoneState.PENDING, "Already started");
        j.state = JobState.CANCELLED;
        uint256 r = j.escrowBalance;
        j.escrowBalance = 0;
        (bool ok,) = payable(j.client).call{value: r}("");
        require(ok, "Refund failed");
        emit JobCancelled(jid, r);
    }

    // ═══════════════════════════════════════════════════════════
    //  MILESTONE LIFECYCLE
    // ═══════════════════════════════════════════════════════════

    function startMilestone(uint256 jid, uint256 mid)
        external whenNotPaused onlyFreelancer(jid) notBanned jobActive(jid)
    {
        require(_ms[jid][mid].state == MilestoneState.PENDING, "Not PENDING");
        _ms[jid][mid].state = MilestoneState.IN_PROGRESS;
        emit MilestoneStarted(jid, mid);
    }

    function submitMilestone(uint256 jid, uint256 mid, string calldata hash, uint256 reviewDays)
        external whenNotPaused onlyFreelancer(jid) notBanned jobActive(jid)
    {
        require(reviewDays >= 1 && reviewDays <= maxReviewWindowDays, "Bad window");
        Milestone storage m = _ms[jid][mid];
        require(m.state == MilestoneState.IN_PROGRESS, "Not IN_PROGRESS");
        m.state = MilestoneState.SUBMITTED;
        m.deliverableHash = hash;
        m.reviewDeadline = block.timestamp + (reviewDays * 1 days);
        emit MilestoneSubmitted(jid, mid, hash, m.reviewDeadline);
    }

    function approveMilestone(uint256 jid, uint256 mid)
        external whenNotPaused onlyClient(jid) jobActive(jid) nonReentrant
    {
        require(_ms[jid][mid].state == MilestoneState.SUBMITTED, "Not SUBMITTED");
        _pay(jid, mid);
    }

    function timeoutRelease(uint256 jid, uint256 mid)
        external whenNotPaused onlyFreelancer(jid) jobActive(jid) nonReentrant
    {
        Milestone storage m = _ms[jid][mid];
        require(m.state == MilestoneState.SUBMITTED, "Not SUBMITTED");
        require(block.timestamp > m.reviewDeadline, "Window active");
        _pay(jid, mid);
    }

    function extendReviewWindow(uint256 jid, uint256 mid, uint256 extra)
        external onlyClient(jid) jobActive(jid)
    {
        require(extra >= 1 && extra <= maxReviewWindowDays, "Bad ext");
        require(_ms[jid][mid].state == MilestoneState.SUBMITTED, "Not SUBMITTED");
        _ms[jid][mid].reviewDeadline += (extra * 1 days);
        emit ReviewExtended(jid, mid, _ms[jid][mid].reviewDeadline);
    }

    // ═══════════════════════════════════════════════════════════
    //  DISPUTES
    // ═══════════════════════════════════════════════════════════

    function raiseDispute(uint256 jid, uint256 mid, string calldata evidence)
        external whenNotPaused notBanned jobActive(jid)
    {
        Job storage j = _jobs[jid];
        require(msg.sender == j.client || msg.sender == j.freelancer, "Not party");
        MilestoneState s = _ms[jid][mid].state;
        require(s == MilestoneState.SUBMITTED || s == MilestoneState.IN_PROGRESS, "Bad state");
        _ms[jid][mid].state = MilestoneState.DISPUTED;
        emit DisputeRaised(jid, mid, msg.sender, evidence);
    }

    function resolveDispute(uint256 jid, uint256 mid, Verdict v, uint256 splitPct)
        external whenNotPaused onlyJobArbitrator(jid) jobActive(jid) nonReentrant
    {
        require(_ms[jid][mid].state == MilestoneState.DISPUTED, "Not DISPUTED");
        require(v != Verdict.NONE, "Bad verdict");
        _ms[jid][mid].state = MilestoneState.RESOLVED;
        _applyVerdict(jid, mid, v, splitPct);
        _checkComplete(jid);
        emit DisputeResolved(jid, mid, v);
    }

    // ═══════════════════════════════════════════════════════════
    //  RATING
    // ═══════════════════════════════════════════════════════════

    function rateCounterparty(uint256 jid, uint256 score) external {
        require(score >= 1 && score <= 5, "1-5");
        Job storage j = _jobs[jid];
        require(_anyDone(jid, j.milestoneCount), "No done MS");

        if (msg.sender == j.client) {
            require(!j.clientRated, "Already rated");
            j.clientRated = true;
            _users[j.freelancer].totalRatingScore += score;
            _users[j.freelancer].ratingCount++;
            emit UserRated(jid, msg.sender, j.freelancer, score);
        } else if (msg.sender == j.freelancer) {
            require(!j.freelancerRated, "Already rated");
            j.freelancerRated = true;
            _users[j.client].totalRatingScore += score;
            _users[j.client].ratingCount++;
            emit UserRated(jid, msg.sender, j.client, score);
        } else {
            revert("Not party");
        }
    }

    // ═══════════════════════════════════════════════════════════
    //  INTERNAL HELPERS  (each gets its own stack frame)
    // ═══════════════════════════════════════════════════════════

    function _validateCreate(CreateParams calldata p) internal view {
        require(p.freelancer != address(0) && p.freelancer != msg.sender, "Bad FL");
        require(_users[p.freelancer].isRegistered && !_users[p.freelancer].isBanned, "FL issue");
        require(approvedArbitrators[p.arbitrator], "Arb not approved");
        require(p.arbitrator != msg.sender && p.arbitrator != p.freelancer, "Arb must be 3rd party");
        require(p.amounts.length == p.descs.length && p.amounts.length > 0 && p.amounts.length <= 20, "Bad MS count");
    }

    function _sumAmounts(uint256[] calldata a) internal pure returns (uint256 t) {
        for (uint256 i = 0; i < a.length; i++) {
            require(a[i] > 0, "Zero amt");
            t += a[i];
        }
    }

    function _storeJob(uint256 jid, CreateParams calldata p, uint256 budget, uint256 fee) internal {
        Job storage j    = _jobs[jid];
        j.jobId          = jid;
        j.title          = p.title;
        j.scopeHash      = p.scope;
        j.client         = msg.sender;
        j.freelancer     = p.freelancer;
        j.arbitrator     = p.arbitrator;
        j.totalBudget    = budget;
        j.platformFee    = fee;
        j.escrowBalance  = budget;
        j.milestoneCount = p.amounts.length;
        j.state          = JobState.ACTIVE;
    }

    function _storeMilestones(uint256 jid, uint256[] calldata a, string[] calldata d) internal {
        for (uint256 i = 0; i < a.length; i++) {
            _ms[jid][i] = Milestone(i, d[i], a[i], MilestoneState.PENDING, "", 0);
        }
    }

    function _pay(uint256 jid, uint256 mid) internal {
        Job storage j       = _jobs[jid];
        uint256 amt         = _ms[jid][mid].amount;
        j.escrowBalance    -= amt;
        j.releasedAmount   += amt;
        _ms[jid][mid].state = MilestoneState.PAID;
        _users[j.freelancer].totalEarned += amt;
        _users[j.client].totalSpent      += amt;
        _send(j.freelancer, amt);
        _checkComplete(jid);
        emit MilestoneApproved(jid, mid, amt);
    }

    function _applyVerdict(uint256 jid, uint256 mid, Verdict v, uint256 pct) internal {
        Job storage j  = _jobs[jid];
        uint256 amt    = _ms[jid][mid].amount;
        uint256 fPay;
        uint256 cRef;

        if (v == Verdict.FREELANCER_WINS) {
            fPay = amt;
            _users[j.freelancer].disputesWon++;
            _users[j.client].disputesLost++;
        } else if (v == Verdict.CLIENT_WINS) {
            cRef = amt;
            _users[j.client].disputesWon++;
            _users[j.freelancer].disputesLost++;
        } else {
            require(pct <= 100, "Bad split");
            fPay = (amt * pct) / 100;
            cRef = amt - fPay;
        }

        j.escrowBalance  -= amt;
        j.releasedAmount += fPay;
        if (fPay > 0) { _users[j.freelancer].totalEarned += fPay; _send(j.freelancer, fPay); }
        if (cRef > 0) { _send(j.client, cRef); }
    }

    function _send(address to, uint256 amt) internal {
        (bool ok,) = payable(to).call{value: amt}("");
        require(ok, "ETH failed");
    }

    function _checkComplete(uint256 jid) internal {
        Job storage j = _jobs[jid];
        for (uint256 i = 0; i < j.milestoneCount; i++) {
            MilestoneState s = _ms[jid][i].state;
            if (s != MilestoneState.PAID && s != MilestoneState.RESOLVED) return;
        }
        j.state = JobState.COMPLETED;
    }

    function _anyDone(uint256 jid, uint256 cnt) internal view returns (bool) {
        for (uint256 i = 0; i < cnt; i++) {
            MilestoneState s = _ms[jid][i].state;
            if (s == MilestoneState.PAID || s == MilestoneState.RESOLVED) return true;
        }
        return false;
    }

    // ═══════════════════════════════════════════════════════════
    //  VIEW FUNCTIONS  (narrow returns — max 5 values each)
    // ═══════════════════════════════════════════════════════════

    /// @notice Core job identifiers and parties
    function getJobCore(uint256 jid) external view returns (
        uint256 jobId, address client, address freelancer, address arbitrator, JobState state
    ) {
        Job storage j = _jobs[jid];
        return (j.jobId, j.client, j.freelancer, j.arbitrator, j.state);
    }

    /// @notice Financial info for a job
    function getJobFinances(uint256 jid) external view returns (
        uint256 totalBudget, uint256 platformFee, uint256 escrowBalance,
        uint256 releasedAmount, uint256 milestoneCount
    ) {
        Job storage j = _jobs[jid];
        return (j.totalBudget, j.platformFee, j.escrowBalance, j.releasedAmount, j.milestoneCount);
    }

    /// @notice Metadata for a job
    function getJobMeta(uint256 jid) external view returns (
        string memory title, string memory scopeHash, bool clientRated, bool freelancerRated
    ) {
        Job storage j = _jobs[jid];
        return (j.title, j.scopeHash, j.clientRated, j.freelancerRated);
    }

    /// @notice All milestones for a job
    function getMilestones(uint256 jid) external view returns (Milestone[] memory r) {
        uint256 c = _jobs[jid].milestoneCount;
        r = new Milestone[](c);
        for (uint256 i = 0; i < c; i++) r[i] = _ms[jid][i];
    }

    /// @notice Single milestone
    function getMilestone(uint256 jid, uint256 mid) external view returns (
        uint256 id, string memory desc, uint256 amount, MilestoneState state,
        string memory delivHash, uint256 deadline
    ) {
        Milestone storage m = _ms[jid][mid];
        return (m.id, m.description, m.amount, m.state, m.deliverableHash, m.reviewDeadline);
    }

    /// @notice User basic info
    function getUserBasic(address u) external view returns (
        string memory name, bool isRegistered, bool isBanned
    ) {
        return (_users[u].displayName, _users[u].isRegistered, _users[u].isBanned);
    }

    /// @notice User activity stats
    function getUserActivity(address u) external view returns (
        uint256 jobsClient, uint256 jobsFL, uint256 earned, uint256 spent
    ) {
        UserProfile storage p = _users[u];
        return (p.jobsAsClient, p.jobsAsFreelancer, p.totalEarned, p.totalSpent);
    }

    /// @notice User reputation stats
    function getUserReputation(address u) external view returns (
        uint256 dWon, uint256 dLost, uint256 ratingScore, uint256 ratingCount
    ) {
        UserProfile storage p = _users[u];
        return (p.disputesWon, p.disputesLost, p.totalRatingScore, p.ratingCount);
    }

    /// @notice Check arbitrator status
    function isArbitrator(address a) external view returns (bool) {
        return approvedArbitrators[a];
    }

    /// @notice Platform-wide stats
    function getPlatformStats() external view returns (
        uint256 jobs, uint256 escrowed, uint256 fees, uint256 feePct
    ) {
        return (totalJobsCreated, totalValueEscrowed, accumulatedFees, feeBasisPoints);
    }

    /// @notice Fee calculator
    function calculateFee(uint256 msTotal) external view returns (uint256 fee, uint256 total) {
        fee   = (msTotal * feeBasisPoints) / 10000;
        total = msTotal + fee;
    }
}
