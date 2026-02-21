/**
 * ipfs.ts  (Fisherman-side)
 * Fetches prompt and output payloads from IPFS by CID.
 * The Fisherman needs the original prompt to re-run inference and compare hashes.
 */

import { config } from "./config";

export interface IpfsPayload {
  prompt:     string;
  max_tokens: number;
  model:      string;       // e.g. "phi3:mini" — must match what the provider used
  seed:       number;       // Determinism seed — must be constant across all nodes
}

/**
 * Fetch a JSON payload from IPFS by CID.
 * Tries the configured gateway first, falls back to public dweb.link.
 */
export async function fetchFromIpfs(cid: string): Promise<IpfsPayload> {
  const gateways = [
    `${config.ipfsGateway}/${cid}`,
    `https://dweb.link/ipfs/${cid}`,
    `https://ipfs.io/ipfs/${cid}`,
  ];

  let lastError: Error | undefined;

  for (const url of gateways) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json() as IpfsPayload;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      console.warn(`[IPFS] Gateway ${url} failed: ${lastError.message}`);
    }
  }

  throw new Error(`All IPFS gateways failed for CID ${cid}: ${lastError?.message}`);
}
