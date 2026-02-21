/**
 * ipfs.service.ts
 * Pins job payloads to IPFS via Pinata and returns the CID.
 *
 * Why Pinata over a local IPFS node?
 *   - No infrastructure to run / maintain
 *   - Pinata guarantees persistence (their free tier: 1GB)
 *   - Fisherman nodes can fetch from any public IPFS gateway using the CID
 *
 * The CID returned by pinPrompt() IS the promptHash stored on-chain.
 * This replaces the local SHA-256 we used in v0, making fraud proofs
 * actually verifiable: any Fisherman can re-fetch the exact prompt by CID.
 *
 * DEV MODE: when PINATA_JWT is not set, returns a deterministic fake CID
 * so the full flow works locally without an IPFS account.
 */

import { config } from "../config";

const PINATA_PIN_URL = "https://api.pinata.cloud/pinning/pinJSONToIPFS";

export interface PromptPayload {
  prompt:     string;
  max_tokens: number;
  model:      string;  // "phi3:mini" — must match the Android ONNX model
  seed:       number;  // Fixed seed for deterministic inference
  version:    string;  // ANDRE protocol version for forward compatibility
}

export interface OutputPayload {
  job_id:      string;
  prompt_cid:  string;
  output:      string;
  provider:    string;
  duration_ms: number;
}

export const IpfsService = {

  /**
   * Pin the job's prompt payload to IPFS.
   * Returns the CID — this becomes the on-chain promptHash and the
   * key the Fisherman uses to re-fetch and re-execute the job.
   */
  async pinPrompt(jobId: string, prompt: string, maxTokens: number): Promise<string> {
    const payload: PromptPayload = {
      prompt,
      max_tokens: maxTokens,
      model:      "phi3:mini",
      seed:       42,           // Fixed — determinism requirement
      version:    "1.0-alpha",
    };

    if (!config.pinataJwt) {
      // Dev mode: return a deterministic fake CID based on the prompt
      const fakeCid = "Qm" + Buffer.from(jobId + prompt).toString("base64").slice(0, 44);
      console.log(`[IPFS] DEV MODE — fake CID: ${fakeCid}`);
      return fakeCid;
    }

    return pinJson(payload, `andre-prompt-${jobId}`);
  },

  /**
   * Pin the provider's output payload to IPFS.
   * The CID is stored as the outputHash — Fishermen can fetch and verify.
   */
  async pinOutput(data: OutputPayload): Promise<string> {
    if (!config.pinataJwt) {
      const fakeCid = "Qm" + Buffer.from(data.job_id + data.output).toString("base64").slice(0, 44);
      console.log(`[IPFS] DEV MODE — fake output CID: ${fakeCid}`);
      return fakeCid;
    }

    return pinJson(data, `andre-output-${data.job_id}`);
  },
};

// ── Internal ───────────────────────────────────────────────────────────────────

async function pinJson(data: unknown, name: string): Promise<string> {
  const res = await fetch(PINATA_PIN_URL, {
    method:  "POST",
    headers: {
      "Content-Type":  "application/json",
      "Authorization": `Bearer ${config.pinataJwt}`,
    },
    body: JSON.stringify({
      pinataContent:  data,
      pinataMetadata: { name },
      pinataOptions:  { cidVersion: 1 },
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Pinata error ${res.status}: ${body}`);
  }

  const json = await res.json() as { IpfsHash: string };
  console.log(`[IPFS] Pinned ${name} → ${json.IpfsHash}`);
  return json.IpfsHash;
}
