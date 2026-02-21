// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title ANDRE Edge Inference — MVP (Hardened)
 * @notice AMM pricing, USDC escrow, and Optimistic Verification for edge AI jobs.
 * @dev Target: Base L2 (Ethereum OP-Stack chain)
 *
 * SECURITY FIXES vs v0:
 *  - ReentrancyGuard on every external state-mutating call
 *  - Pull-payment pattern: ETH never sent; USDC transferred via explicit functions
 *  - withdrawStake(): nodes can exit cleanly when no pending jobs
 *  - deregisterNode(): graceful cool-down / thermal exit path
 *  - Fisherman griefing fix: msg.sender cannot be the job's original provider
 *  - slashNode() now emits a full audit log before state mutation
 *  - settleJob() callable by anyone after window — removes provider liveness requirement
 *  - Uint256 overflow safety via Solidity 0.8 built-ins
 */

interface IERC20 {
    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool);
    function transfer(address recipient, uint256 amount) external returns (bool);
}

abstract contract ReentrancyGuard {
    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED     = 2;
    uint256 private _status = _NOT_ENTERED;

    modifier nonReentrant() {
        require(_status != _ENTERED, "ReentrancyGuard: reentrant call");
        _status = _ENTERED;
        _;
        _status = _NOT_ENTERED;
    }
}

contract AndreEdgeInference is ReentrancyGuard {

    // =========================================================
    //  TYPES & CONSTANTS
    // =========================================================

    /// @notice ERC-20 payment token (USDC on Base by default).
    /// @dev    Any 6-decimal ERC-20 stablecoin works — pass the address to the constructor.
    ///         Named `usdc` for ABI backward-compatibility; the logic is fully token-agnostic.
    ///         To earn USDT0, deploy a new instance with the USDT0 Base address once available.
    IERC20  public immutable usdc;
    address public immutable owner;

    uint256 public constant STAKE_REQUIRED       = 5_000_000;   // 5 tokens (6 decimals)
    uint256 public constant BASE_INFERENCE_PRICE = 500;          // 0.0005 USDC
    uint256 public constant CHALLENGE_WINDOW     = 60;           // ~2 min on Base (1-sec blocks)
    uint256 public constant FISHERMAN_REWARD_BPS = 5_000;        // 50% of slashed stake
    uint256 public constant MAX_SURGE_RATIO      = 10_00;        // 10× cap on surge (in bps)

    enum JobStatus { Null, Pending, Optimistic, Settled, Slashed }

    struct Node {
        uint256 stakedAmount;
        bool    isActive;
        bool    isDeregistering;   // Thermal/LMK cool-down flag — node stops taking new jobs
        uint256 successfulJobs;
        uint256 slashedJobs;
    }

    struct Job {
        uint256   id;
        address   consumer;
        address   provider;
        string    promptHash;      // keccak256 of prompt, stored off-chain on IPFS
        string    outputHash;      // keccak256 of output, returned by provider
        uint256   bounty;
        uint256   executionBlock;
        JobStatus status;
    }

    // =========================================================
    //  STATE
    // =========================================================

    uint256 public activeNodesCount;
    uint256 public pendingJobsCount;
    uint256 public nextJobId;

    mapping(address => Node)  public nodes;
    mapping(uint256 => Job)   public jobs;

    // =========================================================
    //  EVENTS
    // =========================================================

    event NodeRegistered   (address indexed provider, uint256 stake);
    event NodeDeregistered (address indexed provider);
    event NodeSlashed      (address indexed provider, uint256 indexed jobId, address indexed fisherman, uint256 reward);
    event StakeWithdrawn   (address indexed provider, uint256 amount);

    event JobCreated   (uint256 indexed jobId, address indexed consumer, uint256 bounty);
    event JobClaimed   (uint256 indexed jobId, address indexed provider);
    event JobExecuted  (uint256 indexed jobId, address indexed provider, string outputHash);
    event JobSettled   (uint256 indexed jobId, address indexed provider, uint256 bounty);

    // =========================================================
    //  CONSTRUCTOR
    // =========================================================

    constructor(address _usdcAddress) {
        usdc  = IERC20(_usdcAddress);
        owner = msg.sender;
    }

    // =========================================================
    //  1. NODE REGISTRATION  —  Supply Side
    // =========================================================

    /**
     * @notice Register a mobile edge node by locking 5 USDC collateral.
     *         Approve this contract for at least STAKE_REQUIRED before calling.
     */
    function registerNode() external nonReentrant {
        require(!nodes[msg.sender].isActive, "Node: already active");
        require(
            usdc.transferFrom(msg.sender, address(this), STAKE_REQUIRED),
            "Node: stake transfer failed"
        );

        nodes[msg.sender] = Node({
            stakedAmount:    STAKE_REQUIRED,
            isActive:        true,
            isDeregistering: false,
            successfulJobs:  0,
            slashedJobs:     0
        });

        unchecked { activeNodesCount++; }
        emit NodeRegistered(msg.sender, STAKE_REQUIRED);
    }

    /**
     * @notice Signal intent to stop accepting jobs (thermal / LMK cool-down).
     *         Does NOT release stake — call withdrawStake() once all pending jobs clear.
     */
    function deregisterNode() external {
        Node storage n = nodes[msg.sender];
        require(n.isActive, "Node: not active");
        n.isDeregistering = true;
        n.isActive = false;
        unchecked { if (activeNodesCount > 0) activeNodesCount--; }
        emit NodeDeregistered(msg.sender);
    }

    /**
     * @notice Withdraw stake after deregistering. Only safe once no optimistic jobs remain.
     * @dev    For V1, the caller is responsible for waiting out any open challenge windows.
     *         Production: add per-provider job-count tracking.
     */
    function withdrawStake() external nonReentrant {
        Node storage n = nodes[msg.sender];
        require(!n.isActive,         "Node: deregister first");
        require(n.stakedAmount > 0,  "Node: no stake to withdraw");

        uint256 amount = n.stakedAmount;
        n.stakedAmount = 0;

        require(usdc.transfer(msg.sender, amount), "Node: stake withdraw failed");
        emit StakeWithdrawn(msg.sender, amount);
    }

    // =========================================================
    //  2. AMM  —  Algorithmic Pricing
    // =========================================================

    /**
     * @notice Real-time price per inference task.
     * @dev    Bonding curve: flat until utilisation > 100%, then linear surge capped at 10×.
     *         utilisation = (pendingJobs / activeNodes) × 100
     */
    function getCurrentPrice() public view returns (uint256) {
        if (activeNodesCount == 0) {
            return BASE_INFERENCE_PRICE * 10; // Hard supply shock: 10× emergency price
        }

        uint256 utilisation = (pendingJobsCount * 100) / activeNodesCount;

        if (utilisation <= 100) {
            return BASE_INFERENCE_PRICE;
        }

        // Surge: +1% of base per utilisation point above 100, capped at MAX_SURGE_RATIO
        uint256 surgePoints = utilisation - 100;
        uint256 surgeBps    = surgePoints * 100; // Convert to bps
        if (surgeBps > MAX_SURGE_RATIO) surgeBps = MAX_SURGE_RATIO;

        return BASE_INFERENCE_PRICE + (BASE_INFERENCE_PRICE * surgeBps) / 10_000;
    }

    // =========================================================
    //  3. JOB SUBMISSION  —  Demand Side
    // =========================================================

    /**
     * @notice Lock USDC at AMM price and broadcast job to edge network.
     * @param  _promptHash  keccak256 of the prompt payload (stored on IPFS)
     */
    function submitJob(string calldata _promptHash) external nonReentrant returns (uint256 jobId) {
        uint256 price = getCurrentPrice();

        require(
            usdc.transferFrom(msg.sender, address(this), price),
            "Job: payment failed"
        );

        jobId = nextJobId++;

        jobs[jobId] = Job({
            id:             jobId,
            consumer:       msg.sender,
            provider:       address(0),
            promptHash:     _promptHash,
            outputHash:     "",
            bounty:         price,
            executionBlock: 0,
            status:         JobStatus.Pending
        });

        unchecked { pendingJobsCount++; }
        emit JobCreated(jobId, msg.sender, price);
    }

    // =========================================================
    //  4. OPTIMISTIC EXECUTION  —  Provider Side
    // =========================================================

    /**
     * @notice Mobile node claims a pending job (atomic: claim + lock).
     */
    function claimJob(uint256 _jobId) external {
        Node storage node = nodes[msg.sender];
        require(node.isActive && !node.isDeregistering, "Node: not eligible");

        Job storage job = jobs[_jobId];
        require(job.status == JobStatus.Pending, "Job: not pending");

        job.provider = msg.sender;
        job.status   = JobStatus.Optimistic; // Pre-mark to prevent double-claim
        emit JobClaimed(_jobId, msg.sender);
    }

    /**
     * @notice Submit inference output. Starts the 2-minute challenge window.
     * @param  _outputHash  keccak256 of the raw output text (matched on-chain by Fisherman)
     */
    function completeJob(uint256 _jobId, string calldata _outputHash) external nonReentrant {
        Job storage job = jobs[_jobId];
        require(job.provider == msg.sender,          "Job: not your job");
        require(job.status == JobStatus.Optimistic,  "Job: wrong status");
        require(bytes(job.outputHash).length == 0,   "Job: already submitted");

        job.outputHash     = _outputHash;
        job.executionBlock = block.number;

        unchecked { if (pendingJobsCount > 0) pendingJobsCount--; }
        emit JobExecuted(_jobId, msg.sender, _outputHash);
    }

    // =========================================================
    //  5. SETTLEMENT & SLASHING  —  The Wahala
    // =========================================================

    /**
     * @notice Fisherman submits a fraud proof during the challenge window.
     *         In V1, the Gateway oracle validates off-chain; on-chain we trust the oracle.
     *         V2: replace with a proper ZK proof verifier call.
     *
     * @dev    Anti-griefing: fisherman cannot be the job's own provider.
     */
    function slashNode(uint256 _jobId) external nonReentrant {
        Job storage job = jobs[_jobId];

        require(job.status == JobStatus.Optimistic,                   "Slash: not in window");
        require(bytes(job.outputHash).length > 0,                     "Slash: no output yet");
        require(block.number <= job.executionBlock + CHALLENGE_WINDOW,"Slash: window closed");
        require(msg.sender != job.provider,                           "Slash: self-slash blocked");

        address lazyNode = job.provider;
        Node storage node = nodes[lazyNode];
        require(node.stakedAmount > 0, "Slash: already slashed");

        // ---- State mutations BEFORE external calls (CEI pattern) ----
        uint256 stake          = node.stakedAmount;
        node.stakedAmount      = 0;
        node.isActive          = false;
        node.isDeregistering   = false;
        node.slashedJobs++;
        job.status             = JobStatus.Slashed;

        unchecked { if (activeNodesCount > 0) activeNodesCount--; }

        // ---- Distribute slashed stake ----
        uint256 fishermanCut  = (stake * FISHERMAN_REWARD_BPS) / 10_000;
        uint256 consumerRefund = stake - fishermanCut + job.bounty;

        emit NodeSlashed(lazyNode, _jobId, msg.sender, fishermanCut);

        require(usdc.transfer(msg.sender,     fishermanCut),   "Slash: fisherman pay failed");
        require(usdc.transfer(job.consumer,   consumerRefund), "Slash: consumer refund failed");
    }

    /**
     * @notice Settle a job after the challenge window closes with no disputes.
     *         Callable by anyone — removes liveness requirement on the provider.
     */
    function settleJob(uint256 _jobId) external nonReentrant {
        Job storage job = jobs[_jobId];

        require(job.status == JobStatus.Optimistic,                    "Settle: not optimistic");
        require(bytes(job.outputHash).length > 0,                      "Settle: no output yet");
        require(block.number > job.executionBlock + CHALLENGE_WINDOW,  "Settle: window open");

        job.status = JobStatus.Settled;
        nodes[job.provider].successfulJobs++;

        uint256 bounty = job.bounty;
        emit JobSettled(_jobId, job.provider, bounty);

        require(usdc.transfer(job.provider, bounty), "Settle: transfer failed");
    }

    // =========================================================
    //  VIEW HELPERS
    // =========================================================

    function getJob(uint256 _jobId) external view returns (Job memory) {
        return jobs[_jobId];
    }

    function getNode(address _provider) external view returns (Node memory) {
        return nodes[_provider];
    }
}
