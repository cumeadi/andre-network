/**
 * routes/inference.ts
 * The two-pass x402 endpoint.
 *
 * Pass 1 — No payment header:
 *   POST /v1/inference  →  HTTP 402 + invoice JSON
 *
 * Pass 2 — Payment header present:
 *   POST /v1/inference  →  verify on-chain, enqueue job, long-poll until output ready
 *
 * POST /v1/inference/submit (internal — called by Edge Nodes, not Agents)
 *   Submits output hash; unblocks the waiting agent connection.
 */

import { Router, Request, Response } from "express";
import { v4 as uuid } from "uuid";
import { X402Service } from "../services/x402.service";
import { IpfsService } from "../services/ipfs.service";
import { jobQueue } from "../services/job-queue.service";
import { config } from "../config";

const router = Router();

// ------------------------------------------------------------------
// POST /v1/inference
// ------------------------------------------------------------------
router.post("/", async (req: Request, res: Response) => {
  const { prompt, max_tokens = 200 } = req.body as { prompt?: string; max_tokens?: number };

  if (!prompt || typeof prompt !== "string" || prompt.trim().length === 0) {
    return res.status(400).json({ error: "prompt is required" });
  }

  const paymentReceipt = req.headers["x-payment-receipt"] as string | undefined;

  // ── PASS 1: No payment header → return 402 invoice ──────────────
  if (!paymentReceipt) {
    try {
      const invoice = await X402Service.buildInvoice(prompt);
      return res.status(402).json({
        error:   "Payment Required",
        invoice,
        hint:    "Include X-Payment-Receipt: <txHash> on retry after paying the invoice.",
      });
    } catch (err) {
      console.error("[Gateway] Failed to build invoice:", err);
      return res.status(503).json({ error: "AMM unavailable — try again" });
    }
  }

  // ── PASS 2: Payment receipt present → validate & enqueue ────────
  try {
    const txHash = await X402Service.validateReceipt(paymentReceipt);

    const jobId = uuid();

    // Pin the prompt to IPFS — the CID is the canonical promptHash.
    // Fishermen fetch by this CID to re-execute the exact same task.
    const promptCid = await IpfsService.pinPrompt(jobId, prompt, max_tokens);
    console.log(`[Gateway] Prompt pinned → ${promptCid}`);

    // Create a gateway-level job record
    const job = jobQueue.create({
      id:         jobId,
      promptHash: promptCid,   // CID replaces local SHA-256
      prompt,
      consumer:   req.ip ?? "unknown",
      bountyUsdc: 0.0005,
    });

    console.log(`[Gateway] Job ${job.id} queued. tx=${txHash}`);

    // Update phase to "queued" — edge nodes polling /v1/jobs will see this
    jobQueue.update(job.id, { phase: "queued", onChainJobId: BigInt(0) });

    // Long-poll: hold the HTTP connection open until an edge node delivers output
    const completed = await jobQueue.waitForCompletion(job.id, config.jobTimeoutMs);

    return res.status(200).json({
      job_id:  job.id,
      output:  completed.output,
      provider: completed.provider,
    });

  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("[Gateway] Job failed:", message);
    return res.status(500).json({ error: message });
  }
});

// ------------------------------------------------------------------
// POST /v1/inference/submit  (Edge Node → Gateway)
// Called by the Android worker after running Phi-3 locally.
// In production, protect this with node-address + ECDSA signature auth.
// ------------------------------------------------------------------
router.post("/submit", async (req: Request, res: Response) => {
  const { job_id, output_hash, output, provider_address } = req.body as {
    job_id?:          string;
    output_hash?:     string;
    output?:          string;
    provider_address?: string;
  };

  if (!job_id || !output_hash || !output) {
    return res.status(400).json({ error: "job_id, output_hash, and output are required" });
  }

  const job = jobQueue.get(job_id);
  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }
  if (job.phase !== "queued" && job.phase !== "executing") {
    return res.status(409).json({ error: `Job is in phase '${job.phase}', cannot submit` });
  }

  // Pin the output to IPFS — gives Fishermen a content-addressed copy to verify against
  let outputCid = output_hash;
  try {
    outputCid = await IpfsService.pinOutput({
      job_id,
      prompt_cid:  job.promptHash,
      output,
      provider:    provider_address ?? "unknown",
      duration_ms: Date.now() - job.createdAt,
    });
    console.log(`[Gateway] Output pinned → ${outputCid}`);
  } catch (err) {
    // Non-fatal — fall back to the raw hash if IPFS is unavailable
    console.warn("[Gateway] IPFS output pin failed, using raw hash:", err);
  }

  // Transition to "completed" — unblocks the waiting agent's HTTP connection
  jobQueue.update(job_id, {
    phase:      "completed",
    outputHash: outputCid,
    output,
    provider:   provider_address,
  });

  console.log(`[Gateway] Job ${job_id} completed by ${provider_address ?? "unknown"}`);
  return res.status(200).json({ message: "Output accepted. Optimistic window started." });
});

// ------------------------------------------------------------------
// GET /v1/inference/jobs  (Edge Node polling)
// Returns the oldest queued job available for claiming.
// ------------------------------------------------------------------
router.get("/jobs", (_req: Request, res: Response) => {
  const available = jobQueue
    .list(50)
    .find((j) => j.phase === "queued");

  if (!available) {
    return res.status(204).send(); // No Content
  }

  return res.status(200).json({
    job_id:      available.id,
    prompt_cid:  available.promptHash,   // IPFS CID — Fisherman uses this to re-fetch
    prompt:      available.prompt,       // Raw text — provider uses this directly
    bounty_usdc: available.bountyUsdc,
  });
});

export default router;
