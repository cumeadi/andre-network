/**
 * tools/status.ts
 * MCP tool: andre_network_status
 *
 * Lets Claude check the live network state before deciding whether
 * to route work to ANDRE or a fallback API.
 * e.g. "Check if the edge network is available before running inference"
 */

import { z } from "zod";

export const statusToolName        = "andre_network_status";
export const statusToolDescription =
  "Check the ANDRE edge network status: active node count, current price per inference, " +
  "and pending job queue depth. Use this before calling edge_inference to confirm " +
  "the network has capacity and the price is acceptable.";

export const statusInputSchema = z.object({});

export async function runStatusTool(
  gatewayUrl: string,
  walletBalance: string,
): Promise<string> {
  const res = await fetch(`${gatewayUrl}/v1/status/network`, {
    signal: AbortSignal.timeout(5_000),
  });

  if (!res.ok) {
    return `ANDRE Gateway unreachable at ${gatewayUrl}. The edge network may be offline.`;
  }

  const data = await res.json() as {
    activeNodes:  string;
    pendingJobs:  string;
    priceUsdc:    string;
  };

  return [
    `## ANDRE Edge Network Status`,
    ``,
    `| Metric              | Value                     |`,
    `|---------------------|---------------------------|`,
    `| Active Edge Nodes   | ${data.activeNodes}        |`,
    `| Pending Jobs        | ${data.pendingJobs}        |`,
    `| Price per Inference | $${data.priceUsdc} USDC    |`,
    `| Wallet Balance      | ${walletBalance}           |`,
    ``,
    Number(data.activeNodes) > 0
      ? `✅ Network is **online** with ${data.activeNodes} active nodes. Ready for inference.`
      : `⚠️ Network has **no active nodes**. Inference requests will queue until nodes come online.`,
  ].join("\n");
}
