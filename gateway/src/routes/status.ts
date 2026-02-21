/**
 * routes/status.ts
 * Read-only endpoints for the dashboard and health checks.
 */

import { Router, Request, Response } from "express";
import { ChainService } from "../services/chain.service";
import { jobQueue } from "../services/job-queue.service";

const router = Router();

router.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

router.get("/network", async (_req: Request, res: Response) => {
  try {
    const stats = await ChainService.getNetworkStats();
    res.json({
      activeNodes:  stats.activeNodes.toString(),
      pendingJobs:  stats.pendingJobs.toString(),
      priceUsdc:    (Number(stats.price) / 1_000_000).toFixed(6),
      recentJobs:   jobQueue.list(10),
    });
  } catch (err) {
    res.status(503).json({ error: "Chain read failed" });
  }
});

export default router;
