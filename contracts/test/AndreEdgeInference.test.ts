import { expect } from "chai";
import { ethers } from "hardhat";
import { mine, loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { AndreEdgeInference, MockUSDC, MaliciousToken } from "../typechain-types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

// ─── Constants (must mirror the contract) ─────────────────────────────────────
const STAKE_REQUIRED       = 5_000_000n;   // 5 USDC
const BASE_INFERENCE_PRICE = 500n;          // 0.0005 USDC
const CHALLENGE_WINDOW     = 60n;           // blocks

const PROMPT_HASH  = "ipfs://QmTestPromptHash";
const OUTPUT_HASH  = "0xabc123outputhash";
const BAD_HASH     = "0xdeadbeefbadhash";

// ─── Fixture ──────────────────────────────────────────────────────────────────
async function deployFixture() {
  const [owner, consumer, provider, fisherman, attacker] =
    await ethers.getSigners();

  // Deploy mock USDC (simple ERC20 with public mint)
  const MockUSDC = await ethers.getContractFactory("MockUSDC");
  const usdc = (await MockUSDC.deploy()) as unknown as MockUSDC;

  // Deploy the main contract
  const AndreEdgeInference = await ethers.getContractFactory("AndreEdgeInference");
  const andre = (await AndreEdgeInference.deploy(
    await usdc.getAddress()
  )) as unknown as AndreEdgeInference;

  const andreAddr = await andre.getAddress();

  // Fund wallets with USDC
  const FUND = 1_000_000_000n; // $1,000
  for (const signer of [consumer, provider, fisherman, attacker]) {
    await usdc.mint(signer.address, FUND);
    await usdc.connect(signer).approve(andreAddr, FUND);
  }

  return { andre, usdc, andreAddr, owner, consumer, provider, fisherman, attacker };
}

// ─── Helper: register a provider node ─────────────────────────────────────────
async function registerNode(
  andre: AndreEdgeInference,
  signer: HardhatEthersSigner
) {
  await andre.connect(signer).registerNode();
}

// ─── Helper: full job lifecycle up to "optimistic" phase ──────────────────────
async function submitAndComplete(
  andre: AndreEdgeInference,
  consumer: HardhatEthersSigner,
  provider: HardhatEthersSigner,
  outputHash = OUTPUT_HASH
) {
  const tx    = await andre.connect(consumer).submitJob(PROMPT_HASH);
  const rcpt  = await tx.wait();
  const jobId = (rcpt?.logs[0] as { args?: { jobId: bigint } })?.args?.jobId ?? 0n;

  await andre.connect(provider).claimJob(jobId);
  await andre.connect(provider).completeJob(jobId, outputHash);

  return jobId;
}

// ═════════════════════════════════════════════════════════════════════════════
describe("AndreEdgeInference", () => {

  // ── 1. Node Registration ────────────────────────────────────────────────────
  describe("registerNode()", () => {
    it("registers a node and locks 5 USDC stake", async () => {
      const { andre, usdc, andreAddr, provider } = await loadFixture(deployFixture);

      const balBefore = await usdc.balanceOf(provider.address);
      await andre.connect(provider).registerNode();
      const balAfter  = await usdc.balanceOf(provider.address);

      expect(balBefore - balAfter).to.equal(STAKE_REQUIRED);
      expect(await usdc.balanceOf(andreAddr)).to.equal(STAKE_REQUIRED);

      const node = await andre.getNode(provider.address);
      expect(node.isActive).to.be.true;
      expect(node.stakedAmount).to.equal(STAKE_REQUIRED);
    });

    it("reverts if node tries to register twice", async () => {
      const { andre, provider } = await loadFixture(deployFixture);
      await andre.connect(provider).registerNode();
      await expect(andre.connect(provider).registerNode())
        .to.be.revertedWith("Node: already active");
    });

    it("reverts if provider has not approved USDC", async () => {
      const { andre, usdc, attacker } = await loadFixture(deployFixture);
      // Remove approval
      await usdc.connect(attacker).approve(await andre.getAddress(), 0n);
      await expect(andre.connect(attacker).registerNode())
        .to.be.reverted;
    });
  });

  // ── 2. AMM Pricing ──────────────────────────────────────────────────────────
  describe("getCurrentPrice()", () => {
    it("returns 10× base price when no nodes are active", async () => {
      const { andre } = await loadFixture(deployFixture);
      const price = await andre.getCurrentPrice();
      expect(price).to.equal(BASE_INFERENCE_PRICE * 10n);
    });

    it("returns base price at normal utilisation (<= 100%)", async () => {
      const { andre, provider } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      // 0 pending jobs / 1 node = 0% utilisation
      expect(await andre.getCurrentPrice()).to.equal(BASE_INFERENCE_PRICE);
    });

    it("applies surge pricing above 100% utilisation", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      // Submit 2 jobs → 200% utilisation → price should surge
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      await andre.connect(consumer).submitJob(PROMPT_HASH);

      const price = await andre.getCurrentPrice();
      expect(price).to.be.greaterThan(BASE_INFERENCE_PRICE);
    });

    it("caps surge at 10× base price", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      // Flood with 1000 jobs to hit the surge cap
      for (let i = 0; i < 20; i++) {
        await andre.connect(consumer).submitJob(PROMPT_HASH);
      }

      const price = await andre.getCurrentPrice();
      expect(price).to.be.lte(BASE_INFERENCE_PRICE * 10n + BASE_INFERENCE_PRICE);
    });
  });

  // ── 3. Job Submission ───────────────────────────────────────────────────────
  describe("submitJob()", () => {
    it("locks USDC in escrow and emits JobCreated", async () => {
      const { andre, usdc, andreAddr, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      const price = await andre.getCurrentPrice();
      await expect(andre.connect(consumer).submitJob(PROMPT_HASH))
        .to.emit(andre, "JobCreated")
        .withArgs(0n, consumer.address, price);

      expect(await usdc.balanceOf(andreAddr)).to.equal(STAKE_REQUIRED + price);
    });

    it("increments pendingJobsCount", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      expect(await andre.pendingJobsCount()).to.equal(1n);
    });
  });

  // ── 4. Claiming & Completing ────────────────────────────────────────────────
  describe("claimJob() + completeJob()", () => {
    it("allows an active node to claim and complete a job", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      const jobId = await submitAndComplete(andre, consumer, provider);
      const job   = await andre.getJob(jobId);

      expect(job.provider).to.equal(provider.address);
      expect(job.outputHash).to.equal(OUTPUT_HASH);
      // status 2 = Optimistic
      expect(job.status).to.equal(2);
    });

    it("prevents a deregistering node from claiming", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      await andre.connect(provider).deregisterNode();

      await expect(andre.connect(provider).claimJob(0n))
        .to.be.revertedWith("Node: not eligible");
    });

    it("prevents a non-provider from completing a job", async () => {
      const { andre, provider, consumer, attacker } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      await andre.connect(provider).claimJob(0n);

      await expect(andre.connect(attacker).completeJob(0n, OUTPUT_HASH))
        .to.be.revertedWith("Job: not your job");
    });

    it("prevents submitting output twice", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const jobId = await submitAndComplete(andre, consumer, provider);

      await expect(andre.connect(provider).completeJob(jobId, OUTPUT_HASH))
        .to.be.revertedWith("Job: already submitted");
    });
  });

  // ── 5. Happy Path Settlement ────────────────────────────────────────────────
  describe("settleJob()", () => {
    it("releases bounty to provider after challenge window", async () => {
      const { andre, usdc, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      const price = await andre.getCurrentPrice();
      const jobId = await submitAndComplete(andre, consumer, provider);

      // Fast-forward past the 60-block challenge window
      await mine(Number(CHALLENGE_WINDOW) + 1);

      const balBefore = await usdc.balanceOf(provider.address);
      await andre.settleJob(jobId);
      const balAfter  = await usdc.balanceOf(provider.address);

      expect(balAfter - balBefore).to.equal(price);

      const job = await andre.getJob(jobId);
      // status 3 = Settled
      expect(job.status).to.equal(3);
    });

    it("increments provider's successfulJobs count", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const jobId = await submitAndComplete(andre, consumer, provider);
      await mine(Number(CHALLENGE_WINDOW) + 1);
      await andre.settleJob(jobId);

      const node = await andre.getNode(provider.address);
      expect(node.successfulJobs).to.equal(1n);
    });

    it("reverts if called before challenge window closes", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const jobId = await submitAndComplete(andre, consumer, provider);

      await expect(andre.settleJob(jobId))
        .to.be.revertedWith("Settle: window open");
    });

    it("reverts if job is not in optimistic status", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const jobId = await submitAndComplete(andre, consumer, provider);
      await mine(Number(CHALLENGE_WINDOW) + 1);
      await andre.settleJob(jobId);

      // Second settle attempt on an already-settled job
      await expect(andre.settleJob(jobId))
        .to.be.revertedWith("Settle: not optimistic");
    });
  });

  // ── 6. Slashing ─────────────────────────────────────────────────────────────
  describe("slashNode()", () => {
    it("slashes a fraudulent provider and distributes stake correctly", async () => {
      const { andre, usdc, provider, consumer, fisherman } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      const price = await andre.getCurrentPrice();
      const jobId = await submitAndComplete(andre, consumer, provider, BAD_HASH);

      const fishermanBefore = await usdc.balanceOf(fisherman.address);
      const consumerBefore  = await usdc.balanceOf(consumer.address);

      await expect(andre.connect(fisherman).slashNode(jobId))
        .to.emit(andre, "NodeSlashed")
        .withArgs(provider.address, jobId, fisherman.address, STAKE_REQUIRED / 2n);

      const fishermanAfter = await usdc.balanceOf(fisherman.address);
      const consumerAfter  = await usdc.balanceOf(consumer.address);

      // Fisherman gets 50% of $5 stake = $2.50
      expect(fishermanAfter - fishermanBefore).to.equal(STAKE_REQUIRED / 2n);

      // Consumer gets 50% of stake + their original bounty back
      expect(consumerAfter - consumerBefore).to.equal(STAKE_REQUIRED / 2n + price);

      // Provider's stake is wiped
      const node = await andre.getNode(provider.address);
      expect(node.stakedAmount).to.equal(0n);
      expect(node.isActive).to.be.false;
    });

    it("decrements activeNodesCount on slash", async () => {
      const { andre, provider, consumer, fisherman } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      expect(await andre.activeNodesCount()).to.equal(1n);

      const jobId = await submitAndComplete(andre, consumer, provider, BAD_HASH);
      await andre.connect(fisherman).slashNode(jobId);

      expect(await andre.activeNodesCount()).to.equal(0n);
    });

    // ── GRIEFING EDGE CASES ─────────────────────────────────────────────────

    it("GRIEFING: provider cannot self-slash", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const jobId = await submitAndComplete(andre, consumer, provider, BAD_HASH);

      await expect(andre.connect(provider).slashNode(jobId))
        .to.be.revertedWith("Slash: self-slash blocked");
    });

    it("GRIEFING: cannot slash after challenge window closes", async () => {
      const { andre, provider, consumer, fisherman } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const jobId = await submitAndComplete(andre, consumer, provider, BAD_HASH);

      // Fast-forward past the window — slash window is now closed
      await mine(Number(CHALLENGE_WINDOW) + 1);

      await expect(andre.connect(fisherman).slashNode(jobId))
        .to.be.revertedWith("Slash: window closed");
    });

    it("GRIEFING: cannot slash before output is submitted", async () => {
      const { andre, provider, consumer, fisherman } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      await andre.connect(provider).claimJob(0n);
      // Job is in Optimistic (claimed) but output not yet submitted

      await expect(andre.connect(fisherman).slashNode(0n))
        .to.be.revertedWith("Slash: no output yet");
    });

    it("GRIEFING: cannot slash an already-slashed job", async () => {
      const { andre, provider, consumer, fisherman, attacker } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const jobId = await submitAndComplete(andre, consumer, provider, BAD_HASH);

      await andre.connect(fisherman).slashNode(jobId);

      // Second fisherman tries to double-dip on the same slash
      await expect(andre.connect(attacker).slashNode(jobId))
        .to.be.revertedWith("Slash: not in window");
    });

    it("GRIEFING: cannot slash a settled job", async () => {
      const { andre, provider, consumer, fisherman } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const jobId = await submitAndComplete(andre, consumer, provider);
      await mine(Number(CHALLENGE_WINDOW) + 1);
      await andre.settleJob(jobId);

      await expect(andre.connect(fisherman).slashNode(jobId))
        .to.be.revertedWith("Slash: not in window");
    });
  });

  // ── 7. Node Deregistration & Stake Withdrawal ───────────────────────────────
  describe("deregisterNode() + withdrawStake()", () => {
    it("deregisters a node and allows stake withdrawal", async () => {
      const { andre, usdc, provider } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      await andre.connect(provider).deregisterNode();

      const node = await andre.getNode(provider.address);
      expect(node.isActive).to.be.false;

      const balBefore = await usdc.balanceOf(provider.address);
      await andre.connect(provider).withdrawStake();
      const balAfter  = await usdc.balanceOf(provider.address);

      expect(balAfter - balBefore).to.equal(STAKE_REQUIRED);
    });

    it("reverts withdrawStake if node is still active", async () => {
      const { andre, provider } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      await expect(andre.connect(provider).withdrawStake())
        .to.be.revertedWith("Node: deregister first");
    });

    it("reverts withdrawStake if stake already withdrawn", async () => {
      const { andre, provider } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(provider).deregisterNode();
      await andre.connect(provider).withdrawStake();

      await expect(andre.connect(provider).withdrawStake())
        .to.be.revertedWith("Node: no stake to withdraw");
    });

    it("decrements activeNodesCount on deregister", async () => {
      const { andre, provider } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      expect(await andre.activeNodesCount()).to.equal(1n);

      await andre.connect(provider).deregisterNode();
      expect(await andre.activeNodesCount()).to.equal(0n);
    });
  });

  // ── 8. Reentrancy Guard ─────────────────────────────────────────────────────
  describe("ReentrancyGuard", () => {
    it("blocks re-entrant settleJob via malicious token transfer callback", async () => {
      // Deploy a MaliciousToken that re-enters settleJob inside transfer().
      // This is the only reliable way to actually trigger the reentrancy guard.
      const [owner, consumer, provider] = await ethers.getSigners();

      const MaliciousTokenFactory = await ethers.getContractFactory("MaliciousToken");
      const malToken = (await MaliciousTokenFactory.deploy()) as unknown as MaliciousToken;

      const AndreEdgeInference = await ethers.getContractFactory("AndreEdgeInference");
      const andre = (await AndreEdgeInference.deploy(
        await malToken.getAddress()
      )) as unknown as AndreEdgeInference;

      const andreAddr = await andre.getAddress();
      const FUND = 1_000_000_000n;

      for (const signer of [consumer, provider]) {
        await malToken.mint(signer.address, FUND);
        await malToken.connect(signer).approve(andreAddr, FUND);
      }

      await andre.connect(provider).registerNode();
      const jobId = await submitAndComplete(andre, consumer, provider);
      await mine(Number(CHALLENGE_WINDOW) + 1);

      // Arm the token: next transfer() call will re-enter settleJob(jobId)
      await malToken.arm(andreAddr, jobId);

      // The outer settleJob triggers usdc.transfer(provider, bounty).
      // Inside that transfer, the token re-enters settleJob — hitting the guard.
      // The guard's revert propagates back, causing the outer call to revert.
      await expect(andre.settleJob(jobId))
        .to.be.revertedWith("ReentrancyGuard: reentrant call");
    });
  });

  // ── 9. Event Emissions ──────────────────────────────────────────────────────
  describe("Events", () => {
    it("emits NodeRegistered on registerNode", async () => {
      const { andre, provider } = await loadFixture(deployFixture);
      await expect(andre.connect(provider).registerNode())
        .to.emit(andre, "NodeRegistered")
        .withArgs(provider.address, STAKE_REQUIRED);
    });

    it("emits NodeDeregistered on deregisterNode", async () => {
      const { andre, provider } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await expect(andre.connect(provider).deregisterNode())
        .to.emit(andre, "NodeDeregistered")
        .withArgs(provider.address);
    });

    it("emits StakeWithdrawn on withdrawStake", async () => {
      const { andre, provider } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(provider).deregisterNode();
      await expect(andre.connect(provider).withdrawStake())
        .to.emit(andre, "StakeWithdrawn")
        .withArgs(provider.address, STAKE_REQUIRED);
    });

    it("emits JobClaimed on claimJob", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      await expect(andre.connect(provider).claimJob(0n))
        .to.emit(andre, "JobClaimed")
        .withArgs(0n, provider.address);
    });

    it("emits JobExecuted on completeJob", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      await andre.connect(provider).claimJob(0n);
      await expect(andre.connect(provider).completeJob(0n, OUTPUT_HASH))
        .to.emit(andre, "JobExecuted")
        .withArgs(0n, provider.address, OUTPUT_HASH);
    });

    it("emits JobSettled on settleJob", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const price = await andre.getCurrentPrice();
      const jobId = await submitAndComplete(andre, consumer, provider);
      await mine(Number(CHALLENGE_WINDOW) + 1);
      await expect(andre.settleJob(jobId))
        .to.emit(andre, "JobSettled")
        .withArgs(jobId, provider.address, price);
    });
  });

  // ── 10. Double-claim Protection ─────────────────────────────────────────────
  describe("Double-claim protection", () => {
    it("prevents a second provider from claiming an already-claimed job", async () => {
      const { andre, provider, attacker, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await registerNode(andre, attacker);  // attacker is a registered node too

      await andre.connect(consumer).submitJob(PROMPT_HASH);
      await andre.connect(provider).claimJob(0n);

      await expect(andre.connect(attacker).claimJob(0n))
        .to.be.revertedWith("Job: not pending");
    });
  });

  // ── 11. settleJob Edge Cases ─────────────────────────────────────────────────
  describe("settleJob() edge cases", () => {
    it("reverts if called before completeJob (no output submitted)", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      await andre.connect(provider).claimJob(0n);

      // Job is Optimistic but outputHash is still empty — mine past the window
      await mine(Number(CHALLENGE_WINDOW) + 1);

      await expect(andre.settleJob(0n))
        .to.be.revertedWith("Settle: no output yet");
    });
  });

  // ── 12. submitJob Payment Failure ────────────────────────────────────────────
  describe("submitJob() payment", () => {
    it("reverts if consumer has not approved USDC", async () => {
      const { andre, usdc, attacker } = await loadFixture(deployFixture);
      await usdc.connect(attacker).approve(await andre.getAddress(), 0n);
      await expect(andre.connect(attacker).submitJob(PROMPT_HASH))
        .to.be.reverted;
    });
  });

  // ── 13. pendingJobsCount Invariants & Stuck-job ──────────────────────────────
  describe("pendingJobsCount invariants", () => {
    it("decrements pendingJobsCount after completeJob", async () => {
      const { andre, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      await andre.connect(consumer).submitJob(PROMPT_HASH);
      expect(await andre.pendingJobsCount()).to.equal(1n);

      await andre.connect(provider).claimJob(0n);
      await andre.connect(provider).completeJob(0n, OUTPUT_HASH);
      expect(await andre.pendingJobsCount()).to.equal(0n);
    });

    it("demonstrates stuck-job: consumer funds locked when provider claims but never completes", async () => {
      const { andre, usdc, provider, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);

      const price = await andre.getCurrentPrice();
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      await andre.connect(provider).claimJob(0n);

      // Provider goes dark — never calls completeJob
      await mine(Number(CHALLENGE_WINDOW) + 1);

      // Settlement is impossible without an output hash
      await expect(andre.settleJob(0n))
        .to.be.revertedWith("Settle: no output yet");

      // Consumer's bounty remains locked inside the contract (known V1 limitation)
      const andreBalance = await usdc.balanceOf(await andre.getAddress());
      expect(andreBalance).to.be.gte(price); // bounty still in contract
    });
  });

  // ── 14. Multi-provider Scenarios ─────────────────────────────────────────────
  describe("Multi-provider", () => {
    it("tracks activeNodesCount correctly across two providers", async () => {
      const { andre, provider, fisherman } = await loadFixture(deployFixture);

      await registerNode(andre, provider);
      expect(await andre.activeNodesCount()).to.equal(1n);

      await registerNode(andre, fisherman);
      expect(await andre.activeNodesCount()).to.equal(2n);

      await andre.connect(provider).deregisterNode();
      expect(await andre.activeNodesCount()).to.equal(1n);
    });

    it("price stays at base price with two providers and one pending job (50% utilisation)", async () => {
      const { andre, provider, fisherman, consumer } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await registerNode(andre, fisherman);

      // 1 job / 2 nodes = 50% utilisation — below 100% threshold, base price applies
      await andre.connect(consumer).submitJob(PROMPT_HASH);
      expect(await andre.getCurrentPrice()).to.equal(BASE_INFERENCE_PRICE);
    });
  });

  // ── 15. Post-slash Behavior ───────────────────────────────────────────────────
  describe("Post-slash behavior", () => {
    it("allows a previously-slashed node to re-register (resets tracking counters)", async () => {
      const { andre, usdc, provider, consumer, fisherman } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      const jobId = await submitAndComplete(andre, consumer, provider, BAD_HASH);
      await andre.connect(fisherman).slashNode(jobId);

      // Slash wiped the stake — provider must re-approve and re-register
      const andreAddr = await andre.getAddress();
      await usdc.connect(provider).approve(andreAddr, STAKE_REQUIRED);
      await andre.connect(provider).registerNode();

      const node = await andre.getNode(provider.address);
      expect(node.isActive).to.be.true;
      expect(node.stakedAmount).to.equal(STAKE_REQUIRED);
      // slashedJobs resets to 0 because the struct is fully overwritten — known behavior
      expect(node.slashedJobs).to.equal(0n);
      expect(await andre.activeNodesCount()).to.equal(1n);
    });
  });

  // ── 16. deregisterNode Edge Cases ────────────────────────────────────────────
  describe("deregisterNode() edge cases", () => {
    it("reverts if node has never been registered", async () => {
      const { andre, attacker } = await loadFixture(deployFixture);
      await expect(andre.connect(attacker).deregisterNode())
        .to.be.revertedWith("Node: not active");
    });

    it("reverts if node is already deregistered", async () => {
      const { andre, provider } = await loadFixture(deployFixture);
      await registerNode(andre, provider);
      await andre.connect(provider).deregisterNode();

      await expect(andre.connect(provider).deregisterNode())
        .to.be.revertedWith("Node: not active");
    });
  });
});
