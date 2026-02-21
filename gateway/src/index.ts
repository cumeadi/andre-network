/**
 * ANDRE Gateway — x402 Facilitator & Edge Network Router
 *
 * Responsibilities:
 *   1. Serve x402 "Payment Required" invoices to AI Agents
 *   2. Verify on-chain payments and queue jobs for Edge Nodes
 *   3. Relay completed outputs back to waiting Agent HTTP connections
 *   4. Broadcast real-time network events to the Dashboard via WebSocket
 */

import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "http";
import { config } from "./config";
import { ChainService } from "./services/chain.service";
import { jobQueue } from "./services/job-queue.service";
import inferenceRouter from "./routes/inference";
import statusRouter    from "./routes/status";

const app    = express();
const server = createServer(app);
const wss    = new WebSocketServer({ server, path: "/ws" });

// ─── Middleware ────────────────────────────────────────────────────
app.use(express.json({ limit: "1mb" }));

// Basic CORS for dashboard dev
app.use((_req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Payment-Receipt");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  next();
});

// ─── Routes ───────────────────────────────────────────────────────
app.use("/v1/inference", inferenceRouter);
app.use("/v1/status",    statusRouter);

// ─── WebSocket  (Dashboard live feed) ─────────────────────────────
const broadcast = (payload: unknown) => {
  const msg = JSON.stringify(payload);
  wss.clients.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  });
};

// Forward job queue events to all connected dashboard clients
jobQueue.on("job:created", (job) => broadcast({ event: "job:created",  job }));
jobQueue.on("job:updated", (job) => broadcast({ event: "job:updated",  job }));

// Watch Base L2 contract events and push them to the dashboard
ChainService.watchEvents((event) => {
  broadcast({ event: `chain:${event.type}`, data: event.data });
});

// Push a network stats heartbeat every 5 seconds
setInterval(async () => {
  try {
    const stats = await ChainService.getNetworkStats();
    broadcast({
      event: "stats:heartbeat",
      data: {
        activeNodes: stats.activeNodes.toString(),
        pendingJobs: stats.pendingJobs.toString(),
        priceUsdc:   (Number(stats.price) / 1_000_000).toFixed(6),
      },
    });
  } catch { /* swallow — chain might be briefly unavailable */ }
}, 5_000);

wss.on("connection", async (ws) => {
  console.log("[WS] Dashboard client connected");
  // Send immediate state snapshot on connect
  try {
    const stats = await ChainService.getNetworkStats();
    ws.send(JSON.stringify({
      event: "stats:snapshot",
      data: {
        activeNodes: stats.activeNodes.toString(),
        pendingJobs: stats.pendingJobs.toString(),
        priceUsdc:   (Number(stats.price) / 1_000_000).toFixed(6),
        recentJobs:  jobQueue.list(20),
      },
    }));
  } catch { /* ignore */ }
});

// ─── Boot ─────────────────────────────────────────────────────────
server.listen(config.port, () => {
  console.log(`
╔══════════════════════════════════════════════╗
║  ANDRE Gateway  v1.0-alpha                   ║
║  HTTP  →  http://localhost:${config.port}           ║
║  WS    →  ws://localhost:${config.port}/ws          ║
╚══════════════════════════════════════════════╝
  `);
});

export default app;
