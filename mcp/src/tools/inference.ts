/**
 * tools/inference.ts
 * The core MCP tool: edge_inference
 *
 * When a Claude agent calls this tool, the MCP server:
 *   1. Hits the ANDRE Gateway — receives HTTP 402 + invoice
 *   2. Signs the USDC transaction from its embedded hot wallet
 *   3. Retries with X-Payment-Receipt header
 *   4. Long-polls until an edge node in Lagos/Nairobi/Accra returns output
 *   5. Returns the result as a text response to Claude
 *
 * From Claude's perspective: it called a tool and got a string back.
 * The entire x402 payment + blockchain settlement is invisible.
 */

import { z } from "zod";

export const inferenceToolName        = "edge_inference";
export const inferenceToolDescription =
  "Run AI inference on ANDRE's decentralized edge network. " +
  "Cheaper than centralised APIs. Computation runs on mobile devices " +
  "in emerging markets (Lagos, Nairobi, Accra). " +
  "Payment is handled automatically — no wallet required.";

export const inferenceInputSchema = z.object({
  prompt: z
    .string()
    .min(1)
    .max(8000)
    .describe("The prompt to send to the Phi-3 edge model"),
  max_tokens: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .default(200)
    .describe("Maximum tokens to generate (default 200)"),
});

export type InferenceInput = z.infer<typeof inferenceInputSchema>;

/**
 * Execute the full x402 inference flow against the ANDRE Gateway.
 * @param input       Validated tool input
 * @param gatewayUrl  ANDRE Gateway base URL
 * @param txHash      Payment tx hash from the embedded wallet
 */
export async function runInferenceTool(
  input: InferenceInput,
  gatewayUrl: string,
  txHash: string,
): Promise<string> {
  const payload = { prompt: input.prompt, max_tokens: input.max_tokens };

  // Pass 2: retry with payment receipt — gateway long-polls until edge node responds
  const res = await fetch(`${gatewayUrl}/v1/inference`, {
    method:  "POST",
    headers: {
      "Content-Type":      "application/json",
      "X-Payment-Receipt": txHash,
    },
    body:   JSON.stringify(payload),
    signal: AbortSignal.timeout(90_000),  // 90s — edge node has 60s to respond
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`ANDRE Gateway error ${res.status}: ${body}`);
  }

  const data = await res.json() as { output: string; job_id: string; provider?: string };

  // Append provenance metadata so Claude can cite the source if needed
  const provenance = data.provider
    ? `\n\n---\n*Computed by edge node ${data.provider.slice(0, 10)}… via ANDRE Network (job: ${data.job_id})*`
    : "";

  return data.output + provenance;
}

/**
 * Probe the gateway for a 402 invoice and return the prompt CID.
 * Called before payForJob() so we have the CID for the on-chain submitJob call.
 */
export async function fetchInvoice(
  prompt: string,
  maxTokens: number,
  gatewayUrl: string,
): Promise<{ priceDollars: string; promptCid: string }> {
  const res = await fetch(`${gatewayUrl}/v1/inference`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ prompt, max_tokens: maxTokens }),
    signal:  AbortSignal.timeout(10_000),
  });

  if (res.status !== 402) {
    throw new Error(`Expected 402, got ${res.status}`);
  }

  const body = await res.json() as {
    invoice: { price_display: string; prompt_hash: string };
  };

  return {
    priceDollars: body.invoice.price_display,
    promptCid:    body.invoice.prompt_hash,
  };
}
