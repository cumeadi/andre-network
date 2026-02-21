/**
 * useAndreSocket.ts
 * Connects to the ANDRE Gateway WebSocket and exposes live network state.
 * Falls back to mock data if the gateway is unreachable (dev mode).
 */

import { useEffect, useRef, useState, useCallback } from "react";

export interface NetworkStats {
  activeNodes: number;
  pendingJobs: number;
  priceUsdc:   number;
}

export interface LiveJob {
  id:         string;
  agent:      string;
  location:   string;
  status:     "queued" | "executing" | "completed" | "slashed";
  bountyUsdc: number;
  time:       string;
}

export interface AndreSocketState {
  stats:       NetworkStats;
  jobs:        LiveJob[];
  slashCount:  number;
  connected:   boolean;
}

const GATEWAY_WS_URL = import.meta.env.VITE_GATEWAY_WS_URL ?? "ws://localhost:3001/ws";
const MAX_JOBS       = 8;
const RECONNECT_MS   = 3_000;

function relativeTime(ts: number): string {
  const diff = Math.floor((Date.now() - ts) / 1000);
  if (diff < 5)  return "Just now";
  if (diff < 60) return `${diff}s ago`;
  return `${Math.floor(diff / 60)}m ago`;
}

export function useAndreSocket(): AndreSocketState {
  const wsRef      = useRef<WebSocket | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [connected,   setConnected]   = useState(false);
  const [slashCount,  setSlashCount]  = useState(0);
  const [stats, setStats] = useState<NetworkStats>({
    activeNodes: 0, pendingJobs: 0, priceUsdc: 0.0005,
  });
  const [jobs, setJobs] = useState<LiveJob[]>([]);

  const handleMessage = useCallback((raw: string) => {
    let msg: { event: string; data?: unknown; job?: unknown };
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.event) {

      // ── Initial snapshot on connect ──────────────────────────────
      case "stats:snapshot": {
        const d = msg.data as {
          activeNodes: string; pendingJobs: string; priceUsdc: string; recentJobs: unknown[];
        };
        setStats({
          activeNodes: Number(d.activeNodes),
          pendingJobs: Number(d.pendingJobs),
          priceUsdc:   Number(d.priceUsdc),
        });
        break;
      }

      // ── Heartbeat every 5s ───────────────────────────────────────
      case "stats:heartbeat": {
        const d = msg.data as { activeNodes: string; pendingJobs: string; priceUsdc: string };
        setStats({
          activeNodes: Number(d.activeNodes),
          pendingJobs: Number(d.pendingJobs),
          priceUsdc:   Number(d.priceUsdc),
        });
        break;
      }

      // ── New job created ───────────────────────────────────────────
      case "job:created": {
        const j = msg.job as {
          id: string; consumer: string; location?: string; bountyUsdc: number; phase: string;
        };
        const newJob: LiveJob = {
          id:         j.id.slice(0, 8),
          agent:      j.consumer ?? "Agent",
          location:   j.location ?? "Unknown",
          status:     "queued",
          bountyUsdc: j.bountyUsdc ?? 0.0005,
          time:       "Just now",
        };
        setJobs((prev) => [newJob, ...prev].slice(0, MAX_JOBS));
        break;
      }

      // ── Job status updated ────────────────────────────────────────
      case "job:updated": {
        const j = msg.job as { id: string; phase: string };
        const phase = j.phase as LiveJob["status"];
        setJobs((prev) =>
          prev.map((job) =>
            job.id === j.id.slice(0, 8) ? { ...job, status: phase } : job
          )
        );
        if (phase === "slashed") {
          setSlashCount((c) => c + 1);
        }
        break;
      }

      // ── On-chain NodeSlashed event forwarded from chain.service ───
      case "chain:NodeSlashed": {
        setSlashCount((c) => c + 1);
        break;
      }
    }
  }, []);

  const connect = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) return;

    const ws = new WebSocket(GATEWAY_WS_URL);
    wsRef.current = ws;

    ws.onopen = () => {
      setConnected(true);
      console.log("[ANDRE WS] Connected to gateway");
    };

    ws.onmessage = (e) => handleMessage(e.data as string);

    ws.onclose = () => {
      setConnected(false);
      console.warn("[ANDRE WS] Disconnected — retrying in", RECONNECT_MS, "ms");
      retryTimer.current = setTimeout(connect, RECONNECT_MS);
    };

    ws.onerror = (e) => {
      console.error("[ANDRE WS] Error", e);
      ws.close();
    };
  }, [handleMessage]);

  useEffect(() => {
    connect();
    return () => {
      retryTimer.current && clearTimeout(retryTimer.current);
      wsRef.current?.close();
    };
  }, [connect]);

  // Refresh relative timestamps every 15s
  useEffect(() => {
    const t = setInterval(() => {
      setJobs((prev) => prev.map((j) => ({ ...j })));
    }, 15_000);
    return () => clearInterval(t);
  }, []);

  return { stats, jobs, slashCount, connected };
}
