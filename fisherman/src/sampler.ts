/**
 * sampler.ts
 * Polls the ANDRE Gateway for jobs in the "completed" (optimistic) phase
 * and decides which ones to challenge based on the configured sample rate.
 *
 * Adaptive sampling:
 *   - Starts at config.sampleRate (default 20%)
 *   - If a provider is caught cheating, their address is flagged
 *   - Flagged providers are sampled at 100% until they go clean for 10 jobs
 *
 * The Gateway exposes a /v1/status/network endpoint that includes recentJobs.
 * Fisherman reads this, filters for "completed" phase, and samples.
 */

import { config } from "./config";

export interface SampledJob {
  gatewayJobId:  string;
  onChainJobId:  bigint;
  promptCid:     string;   // IPFS CID of the prompt payload
  outputHash:    string;   // Hash the provider submitted on-chain
  providerAddr:  string;
  executionBlock: number;
}

// Track flagged providers in memory (persist to DB in production)
const flaggedProviders = new Map<string, number>();  // address → consecutive clean jobs

/**
 * Fetch and return the set of jobs ready for Fisherman challenge.
 */
export async function sampleOptimisticJobs(): Promise<SampledJob[]> {
  let networkData: { recentJobs: RawJob[] };

  try {
    const res = await fetch(`${config.gatewayUrl}/v1/status/network`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    networkData = await res.json() as { recentJobs: RawJob[] };
  } catch (err) {
    console.warn("[Sampler] Gateway unreachable:", err);
    return [];
  }

  const optimisticJobs = networkData.recentJobs.filter(
    (j) => j.phase === "completed" && j.onChainJobId && j.promptCid && j.outputHash
  );

  const sampled: SampledJob[] = [];

  for (const job of optimisticJobs) {
    if (shouldChallenge(job.providerAddr ?? "")) {
      sampled.push({
        gatewayJobId:   job.id,
        onChainJobId:   BigInt(job.onChainJobId!),
        promptCid:      job.promptCid!,
        outputHash:     job.outputHash!,
        providerAddr:   job.providerAddr ?? "unknown",
        executionBlock: job.executionBlock ?? 0,
      });
    }
  }

  if (sampled.length > 0) {
    console.log(`[Sampler] Selected ${sampled.length}/${optimisticJobs.length} jobs to verify`);
  }

  return sampled;
}

/**
 * Record the outcome of a challenge for adaptive sampling.
 */
export function recordOutcome(providerAddr: string, wasFraud: boolean) {
  if (wasFraud) {
    flaggedProviders.set(providerAddr, 0);
    console.warn(`[Sampler] Provider ${providerAddr} flagged — sampling at 100%`);
  } else {
    const cleanCount = (flaggedProviders.get(providerAddr) ?? 10) + 1;
    if (cleanCount >= 10) {
      flaggedProviders.delete(providerAddr);
      console.log(`[Sampler] Provider ${providerAddr} cleared after 10 clean jobs`);
    } else {
      flaggedProviders.set(providerAddr, cleanCount);
    }
  }
}

// ── Internals ──────────────────────────────────────────────────────────────────

function shouldChallenge(providerAddr: string): boolean {
  // Flagged providers always challenged
  if (flaggedProviders.has(providerAddr)) return true;
  // Random sample based on configured rate
  return Math.random() < config.sampleRate;
}

interface RawJob {
  id:             string;
  phase:          string;
  onChainJobId?:  string;
  promptCid?:     string;
  outputHash?:    string;
  providerAddr?:  string;
  executionBlock?: number;
}
