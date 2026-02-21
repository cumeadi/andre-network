/**
 * chain.service.ts
 * Thin wrapper around viem for reading on-chain state from Base L2.
 * All writes are done by the Agents and Providers directly — the Gateway is read-only.
 *
 * DEV MODE: when CONTRACT_ADDRESS is not set, all reads return drifting mock
 * values so the full gateway + dashboard flow works without a live deployment.
 */

import { createPublicClient, http, parseAbi } from "viem";
import { base } from "viem/chains";
import { config } from "../config";

// ── Dev-mode mock state ───────────────────────────────────────────────────────
const mock = {
  activeNodes: 84n,
  pendingJobs: 3n,
  price:       500n,   // 0.0005 USDC (6 decimals)
};

function tickMock() {
  mock.activeNodes = BigInt(80 + Math.floor(Math.random() * 10));
  mock.pendingJobs = BigInt(Math.floor(Math.random() * 8));
  mock.price       = BigInt(480 + Math.floor(Math.random() * 40));
}

// ─────────────────────────────────────────────────────────────────────────────
const ANDRE_ABI = parseAbi([
  "function getCurrentPrice() view returns (uint256)",
  "function getJob(uint256 jobId) view returns ((uint256 id, address consumer, address provider, string promptHash, string outputHash, uint256 bounty, uint256 executionBlock, uint8 status))",
  "function activeNodesCount() view returns (uint256)",
  "function pendingJobsCount() view returns (uint256)",
  // Events
  "event JobCreated(uint256 indexed jobId, address indexed consumer, uint256 bounty)",
  "event JobExecuted(uint256 indexed jobId, address indexed provider, string outputHash)",
  "event JobSettled(uint256 indexed jobId, address indexed provider, uint256 bounty)",
  "event NodeSlashed(address indexed provider, uint256 indexed jobId, address indexed fisherman, uint256 reward)",
]);

const client = createPublicClient({
  chain: base,
  transport: http(config.baseRpcUrl),
});

export const ChainService = {

  /** AMM-quoted price in USDC micro-units. Dev: drifting mock. */
  async getCurrentPrice(): Promise<bigint> {
    if (config.devMode) { tickMock(); return mock.price; }
    return client.readContract({
      address:      config.contractAddress,
      abi:          ANDRE_ABI,
      functionName: "getCurrentPrice",
    }) as Promise<bigint>;
  },

  /** Wait for a tx receipt. Dev: instant fake success. */
  async waitForTransaction(txHash: `0x${string}`) {
    if (config.devMode) {
      return { status: "success" as const, transactionHash: txHash };
    }
    return client.waitForTransactionReceipt({ hash: txHash, timeout: 30_000 });
  },

  /** Read on-chain job state. Dev: returns null. */
  async getJob(jobId: bigint) {
    if (config.devMode) return null;
    return client.readContract({
      address:      config.contractAddress,
      abi:          ANDRE_ABI,
      functionName: "getJob",
      args:         [jobId],
    });
  },

  /** Network stats for the WebSocket heartbeat. Dev: drifting mock. */
  async getNetworkStats() {
    if (config.devMode) {
      tickMock();
      return { activeNodes: mock.activeNodes, pendingJobs: mock.pendingJobs, price: mock.price };
    }
    const [activeNodes, pendingJobs, price] = await Promise.all([
      client.readContract({ address: config.contractAddress, abi: ANDRE_ABI, functionName: "activeNodesCount" }),
      client.readContract({ address: config.contractAddress, abi: ANDRE_ABI, functionName: "pendingJobsCount" }),
      client.readContract({ address: config.contractAddress, abi: ANDRE_ABI, functionName: "getCurrentPrice" }),
    ]);
    return { activeNodes, pendingJobs, price };
  },

  /** Subscribe to on-chain events. Dev: no-op (job queue events still reach dashboard). */
  watchEvents(onEvent: (event: { type: string; data: unknown }) => void) {
    if (config.devMode) {
      console.log("[Chain] DEV MODE — chain event watcher disabled");
      return () => {};
    }
    return client.watchContractEvent({
      address: config.contractAddress,
      abi:     ANDRE_ABI,
      onLogs:  (logs) => {
        for (const log of logs) {
          onEvent({ type: log.eventName ?? "Unknown", data: log.args });
        }
      },
    });
  },
};
