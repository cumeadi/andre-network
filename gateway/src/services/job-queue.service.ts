/**
 * job-queue.service.ts
 * In-memory job registry that bridges:
 *   Agent HTTP request  →  Edge node execution  →  Agent HTTP response
 *
 * Production: replace Map with Redis pub/sub for multi-instance deployments.
 */

import { EventEmitter } from "events";

export type JobPhase =
  | "awaiting_payment"   // 402 sent; waiting for agent to pay
  | "queued"             // Payment confirmed on-chain; waiting for a node to claim
  | "executing"          // A node has claimed and is running inference
  | "completed"          // Output submitted; optimistic window open
  | "settled"            // Challenge window closed; bounty paid
  | "slashed";           // Fraud detected

export interface GatewayJob {
  id:            string;    // Our internal UUID (≠ on-chain jobId)
  onChainJobId?: bigint;
  promptHash:    string;
  prompt:        string;
  outputHash?:   string;
  output?:       string;
  phase:         JobPhase;
  consumer:      string;    // IP or agent wallet address
  provider?:     string;    // Edge node address
  location?:     string;    // Geo-tagged from IP
  bountyUsdc:    number;
  createdAt:     number;
  updatedAt:     number;
}

class JobQueueService extends EventEmitter {
  private jobs = new Map<string, GatewayJob>();

  create(data: Omit<GatewayJob, "phase" | "createdAt" | "updatedAt">): GatewayJob {
    const job: GatewayJob = {
      ...data,
      phase:     "awaiting_payment",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.jobs.set(job.id, job);
    this.emit("job:created", job);
    return job;
  }

  update(id: string, patch: Partial<GatewayJob>): GatewayJob {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Job ${id} not found`);
    Object.assign(job, patch, { updatedAt: Date.now() });
    this.emit(`job:${id}`, job);       // Notify waiting agent HTTP connections
    this.emit("job:updated", job);     // Notify WebSocket broadcaster
    return job;
  }

  get(id: string): GatewayJob | undefined {
    return this.jobs.get(id);
  }

  list(limit = 20): GatewayJob[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  /** Returns a promise that resolves when the job reaches a terminal/output phase. */
  waitForCompletion(id: string, timeoutMs: number): Promise<GatewayJob> {
    return new Promise((resolve, reject) => {
      const job = this.jobs.get(id);
      if (job?.phase === "completed" || job?.phase === "settled") {
        return resolve(job);
      }

      const timer = setTimeout(() => {
        this.removeListener(`job:${id}`, handler);
        reject(new Error("Job timeout: edge network did not respond in time"));
      }, timeoutMs);

      const handler = (updated: GatewayJob) => {
        if (updated.phase === "completed" || updated.phase === "settled") {
          clearTimeout(timer);
          this.removeListener(`job:${id}`, handler);
          resolve(updated);
        }
        if (updated.phase === "slashed") {
          clearTimeout(timer);
          this.removeListener(`job:${id}`, handler);
          reject(new Error("Edge node slashed — job failed. You have been refunded."));
        }
      };

      this.on(`job:${id}`, handler);
    });
  }
}

export const jobQueue = new JobQueueService();
