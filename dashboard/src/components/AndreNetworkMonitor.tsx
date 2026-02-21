import React from "react";
import {
  Activity, Server, DollarSign, ShieldAlert,
  Cpu, Globe, CheckCircle2, XCircle, Clock, Zap, WifiOff,
} from "lucide-react";
import { useAndreSocket, LiveJob } from "../hooks/useAndreSocket";

// ─── Status Badge ────────────────────────────────────────────────────────────

const StatusBadge: React.FC<{ status: LiveJob["status"] }> = ({ status }) => {
  switch (status) {
    case "completed":
      return (
        <span className="flex items-center text-emerald-400 text-xs px-2 py-1 bg-emerald-400/10 rounded border border-emerald-400/20">
          <CheckCircle2 className="w-3 h-3 mr-1" /> Settled
        </span>
      );
    case "executing":
      return (
        <span className="flex items-center text-sky-400 text-xs px-2 py-1 bg-sky-400/10 rounded border border-sky-400/20">
          <Zap className="w-3 h-3 mr-1 animate-pulse" /> Executing
        </span>
      );
    case "queued":
      return (
        <span className="flex items-center text-amber-400 text-xs px-2 py-1 bg-amber-400/10 rounded border border-amber-400/20">
          <Clock className="w-3 h-3 mr-1" /> Optimistic Window
        </span>
      );
    case "slashed":
      return (
        <span className="flex items-center text-rose-400 text-xs px-2 py-1 bg-rose-400/10 rounded border border-rose-400/20">
          <XCircle className="w-3 h-3 mr-1" /> Proof Failed (Slashed)
        </span>
      );
  }
};

// ─── Main Dashboard ──────────────────────────────────────────────────────────

const AndreNetworkMonitor: React.FC = () => {
  const { stats, jobs, slashCount, connected } = useAndreSocket();

  return (
    <div className="min-h-screen bg-slate-950 text-slate-300 p-6 font-mono selection:bg-cyan-900">

      {/* Header */}
      <div className="flex justify-between items-center mb-8 border-b border-slate-800 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center tracking-tight">
            <Activity className="w-6 h-6 mr-3 text-cyan-400" />
            ANDRE Network
            <span className="text-slate-600 ml-3 text-sm font-normal">v1.0-alpha</span>
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            x402 Gateway &amp; Optimistic Settlement Monitor
          </p>
        </div>

        {/* Connection indicator */}
        <div className="flex items-center space-x-2">
          {connected ? (
            <>
              <span className="relative flex h-3 w-3">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-cyan-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-3 w-3 bg-cyan-500" />
              </span>
              <span className="text-sm text-cyan-400 uppercase tracking-widest">
                Base L2 Connected
              </span>
            </>
          ) : (
            <>
              <WifiOff className="w-4 h-4 text-rose-400" />
              <span className="text-sm text-rose-400 uppercase tracking-widest">
                Gateway Offline
              </span>
            </>
          )}
        </div>
      </div>

      {/* Global Metrics */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-8">

        <div className="bg-slate-900 border border-slate-800 p-4 rounded-lg overflow-hidden">
          <div className="flex justify-between items-start">
            <div>
              <p className="text-xs text-slate-500 uppercase tracking-wider mb-1">Active Nodes</p>
              <h2 className="text-3xl font-light text-white">{stats.activeNodes}</h2>
            </div>
            <Server className="w-5 h-5 text-slate-600" />
          </div>
          <div className="mt-4 flex items-center text-xs text-emerald-500">
            <Zap className="w-3 h-3 mr-1" />
            <span>Golden Triangle Enforced</span>
          </div>
        </div>

        <div className="bg-slate-900 border border-slate-800 p-4 rounded-lg">
          <div className="flex justify-between items-start">
            <div>
              <p className="text-xs text-slate-500 uppercase tracking-wider mb-1">AMM Pool Price</p>
              <h2 className="text-3xl font-light text-white">
                ${stats.priceUsdc.toFixed(5)}
              </h2>
            </div>
            <Cpu className="w-5 h-5 text-slate-600" />
          </div>
          <div className="mt-4 text-xs text-slate-500">Per Phi-3 Inference Task (USDC)</div>
        </div>

        <div className="bg-slate-900 border border-slate-800 p-4 rounded-lg">
          <div className="flex justify-between items-start">
            <div>
              <p className="text-xs text-slate-500 uppercase tracking-wider mb-1">Pending Jobs</p>
              <h2 className="text-3xl font-light text-white">{stats.pendingJobs}</h2>
            </div>
            <DollarSign className="w-5 h-5 text-slate-600" />
          </div>
          <div className="mt-4 text-xs text-slate-500">Locked in AndreBountyBoard.sol</div>
        </div>

        <div className="bg-slate-900 border border-rose-900/30 p-4 rounded-lg">
          <div className="flex justify-between items-start">
            <div>
              <p className="text-xs text-rose-500/70 uppercase tracking-wider mb-1">Slashed Nodes</p>
              <h2 className="text-3xl font-light text-rose-400">{slashCount}</h2>
            </div>
            <ShieldAlert className="w-5 h-5 text-rose-900/50" />
          </div>
          <div className="mt-4 text-xs text-rose-500/70">Fraud proofs validated (Alpha)</div>
        </div>
      </div>

      {/* Live Feed */}
      <div className="bg-slate-900 border border-slate-800 rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-800 bg-slate-900/50 flex justify-between items-center">
          <h3 className="text-sm font-semibold text-white uppercase tracking-wider">
            Live Execution Feed
          </h3>
          <span className="text-xs text-slate-500">
            {connected ? "Streaming from Base L2 via Gateway WS" : "Disconnected — reconnecting…"}
          </span>
        </div>

        {jobs.length === 0 ? (
          <div className="p-12 text-center text-slate-600 text-sm">
            {connected
              ? "Waiting for jobs to appear on the network…"
              : "Connect the Gateway to see live job data."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-950/50 text-slate-500 text-xs uppercase tracking-wider">
                <tr>
                  <th className="px-6 py-3 font-medium">Task ID</th>
                  <th className="px-6 py-3 font-medium">Consumer Agent</th>
                  <th className="px-6 py-3 font-medium">Edge Node Routing</th>
                  <th className="px-6 py-3 font-medium">x402 Payment</th>
                  <th className="px-6 py-3 font-medium">Status</th>
                  <th className="px-6 py-3 font-medium text-right">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/50">
                {jobs.map((job) => (
                  <tr key={job.id} className="hover:bg-slate-800/20 transition-colors">
                    <td className="px-6 py-4 font-medium text-cyan-400">{job.id}</td>
                    <td className="px-6 py-4 text-slate-400">{job.agent}</td>
                    <td className="px-6 py-4">
                      <div className="flex items-center">
                        <Globe className="w-3 h-3 mr-2 text-slate-500" />
                        {job.location}
                      </div>
                    </td>
                    <td className="px-6 py-4 text-emerald-400/90 font-medium">
                      ${job.bountyUsdc.toFixed(5)}
                    </td>
                    <td className="px-6 py-4">
                      <StatusBadge status={job.status} />
                    </td>
                    <td className="px-6 py-4 text-right text-slate-600">{job.time}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default AndreNetworkMonitor;
