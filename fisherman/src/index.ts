/**
 * ANDRE Fisherman Bot — v1.1
 * ════════════════════════════════
 * Autonomous fraud detection daemon for the ANDRE optimistic settlement layer.
 *
 * Loop:
 *   1. Poll gateway for jobs in the optimistic challenge window
 *   2. Sample a subset (default 20%) to re-verify
 *   3. Fetch each job's prompt payload from IPFS
 *   4. Re-run inference OR score semantically (based on verificationMode)
 *   5. Compare hash OR semantic score against what the provider submitted
 *   6. If fraud → call slashNode() and collect 50% of the $5 stake
 *
 * Verification modes (VERIFICATION_MODE env var):
 *   "hash"     → SHA-256 comparison — works for deterministic Ollama providers
 *   "semantic" → Judge-LLM scoring  — works for Claude API / OpenClaw / GPT providers
 *   "auto"     → Hash first; if mismatch, escalate to semantic (default, safest)
 *
 * Economic incentive:
 *   Each successful slash earns ~$2.50 USDC.
 *   At 5% fraud rate and 20% sample rate, a Fisherman watching 1,000 jobs/day
 *   expects to catch ~10 frauds/day → ~$25/day in rewards.
 */

import { config } from "./config";
import { sampleOptimisticJobs, recordOutcome } from "./sampler";
import { fetchFromIpfs } from "./ipfs";
import { rerunInference } from "./verifier";
import { slashJob } from "./slasher";

const STATS = {
  jobsInspected:   0,
  hashFrauds:      0,
  semanticFrauds:  0,
  slashesLanded:   0,
  slashesFailed:   0,
  totalRewardUsdc: 0,
};

async function runFishermanLoop() {
  console.log(`
╔══════════════════════════════════════════════╗
║  ANDRE Fisherman  v1.1                       ║
║  Sample rate : ${(config.sampleRate * 100).toFixed(0).padStart(3)}%                        ║
║  Poll interval: ${String(config.pollIntervalMs / 1000).padStart(2)}s                         ║
║  LLM backend : ${config.llmBackend.padEnd(6)}                      ║
║  Verify mode : ${config.verificationMode.padEnd(8)}                    ║
║  Judge       : ${config.judgeBackend.padEnd(9)}                   ║
║  Dev mode    : ${config.devMode ? "YES (no real slashes)  " : "NO  (live slashing!)  "} ║
╚══════════════════════════════════════════════╝
  `);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      await tick();
    } catch (err) {
      console.error("[Fisherman] Unhandled tick error:", err);
    }
    await sleep(config.pollIntervalMs);
  }
}

async function tick() {
  const jobs = await sampleOptimisticJobs();
  if (jobs.length === 0) return;

  // Verify jobs concurrently (capped at 3 parallel to avoid hammering the LLM)
  const chunks = chunkArray(jobs, 3);

  for (const chunk of chunks) {
    await Promise.all(chunk.map(verifyJob));
  }

  printStats();
}

async function verifyJob(job: Awaited<ReturnType<typeof sampleOptimisticJobs>>[number]) {
  STATS.jobsInspected++;
  const label = `job ${job.gatewayJobId} (chain #${job.onChainJobId})`;

  try {
    // ── 1. Fetch the original prompt from IPFS ─────────────────────────────
    console.log(`[Fisherman] Fetching prompt for ${label}...`);
    const payload = await fetchFromIpfs(job.promptCid);

    // ── 2. Fetch provider's raw output text (needed for semantic mode) ─────
    //      Gateway exposes this via /v1/inference/jobs/:id/output
    let providerOutputText = "";
    try {
      const r = await fetch(
        `${config.gatewayUrl}/v1/inference/jobs/${job.gatewayJobId}/output`,
        { signal: AbortSignal.timeout(5_000) }
      );
      if (r.ok) {
        const data = await r.json() as { output?: string };
        providerOutputText = data.output ?? "";
      }
    } catch {
      // Non-fatal: semantic mode will skip gracefully if empty
    }

    // ── 3. Re-run verification ─────────────────────────────────────────────
    console.log(`[Fisherman] Verifying ${label} [mode=${config.verificationMode}]...`);
    const result = await rerunInference(payload, job.outputHash, providerOutputText);
    console.log(
      `[Fisherman] Verification done in ${result.durationMs}ms ` +
      `[mode=${result.mode}${result.semanticScore ? `, score=${result.semanticScore.score}` : ""}]`,
    );

    // ── 4. Record outcome for adaptive sampling ────────────────────────────
    recordOutcome(job.providerAddr, result.isFraud);

    if (!result.isFraud) {
      if (result.mode === "semantic" && result.semanticScore) {
        console.log(
          `[Fisherman] ✓ ${label} — semantic score ${result.semanticScore.score}/100. ` +
          `"${result.semanticScore.rationale}"`,
        );
      } else {
        console.log(`[Fisherman] ✓ ${label} — hashes match. Provider honest.`);
      }
      return;
    }

    // ── 5. Fraud detected ─────────────────────────────────────────────────
    if (result.mode === "hash") {
      STATS.hashFrauds++;
      console.warn(`[Fisherman] ✗ HASH FRAUD on ${label}`);
      console.warn(`  Provider  : ${job.providerAddr}`);
      console.warn(`  Submitted : ${job.outputHash}`);
      console.warn(`  Expected  : ${result.outputHash}`);
    } else {
      STATS.semanticFrauds++;
      console.warn(`[Fisherman] ✗ SEMANTIC FRAUD on ${label}`);
      console.warn(`  Provider  : ${job.providerAddr}`);
      console.warn(`  Score     : ${result.semanticScore?.score ?? "?"}/100`);
      console.warn(`  Rationale : ${result.semanticScore?.rationale ?? "(none)"}`);
    }

    // ── 6. Slash the fraudulent node ──────────────────────────────────────
    try {
      const slashResult = await slashJob(job.onChainJobId);
      STATS.slashesLanded++;
      STATS.totalRewardUsdc += 2.5;
      console.log(
        `[Fisherman] ⚡ Slashed! tx=${slashResult.txHash} ` +
        `reward=$${slashResult.fishermanReward}`,
      );
    } catch (slashErr) {
      STATS.slashesFailed++;
      console.error(`[Fisherman] Slash FAILED for ${label}:`, slashErr);
    }

  } catch (err) {
    // Verification failure ≠ fraud — log and move on.
    // Never slash if we can't complete our own re-execution.
    console.error(`[Fisherman] Verification error for ${label}:`, err);
  }
}

function printStats() {
  console.log(
    `[Stats] Inspected: ${STATS.jobsInspected} | ` +
    `Hash frauds: ${STATS.hashFrauds} | ` +
    `Semantic frauds: ${STATS.semanticFrauds} | ` +
    `Slashes: ${STATS.slashesLanded} (${STATS.slashesFailed} failed) | ` +
    `Earned: $${STATS.totalRewardUsdc.toFixed(2)} USDC`,
  );
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

runFishermanLoop().catch((err) => {
  console.error("[Fisherman] Fatal error:", err);
  process.exit(1);
});
