/**
 * verifier.ts
 * Re-runs an inference job using the same model + seed the provider should have used.
 * Returns the SHA-256 hash of the output for comparison against the on-chain outputHash.
 *
 * Two re-execution backends:
 *  - Ollama  (local, free, default — run `ollama pull phi3:mini`)
 *  - OpenAI  (fallback for cloud Fisherman deployments)
 *
 * Three verification MODES (see config.verificationMode):
 *  - "hash"     → SHA-256 comparison (deterministic Ollama providers)
 *  - "semantic" → Judge-LLM scoring  (non-deterministic: Claude API, OpenClaw, etc.)
 *  - "auto"     → Hash first; if mismatch, escalate to semantic before slashing
 *
 * DETERMINISM NOTE:
 *   LLM outputs are only reproducible when temperature=0 and the same seed is used.
 *   The ANDRE spec requires all deterministic edge nodes to use these same params.
 *   Cross-hardware determinism is a known limitation of V1 — addressed in V2 via ZK proofs.
 */

import { createHash } from "crypto";
import { config } from "./config";
import type { IpfsPayload } from "./ipfs";
import { scoreSemanticOutput, type SemanticScore } from "./semantic-verifier";

export interface VerificationResult {
  outputText:     string;
  outputHash:     string;          // "0x" + sha256(outputText)
  durationMs:     number;
  mode:           "hash" | "semantic";
  hashMatch?:     boolean;         // present when mode includes a hash step
  semanticScore?: SemanticScore;   // present when semantic scoring was used
  isFraud:        boolean;         // final fraud verdict
}

/**
 * Main entry point.
 *
 * @param payload   - IPFS-fetched prompt metadata
 * @param onChainOutputHash - the hash the provider submitted on-chain (for comparison)
 * @param providerOutputText - the raw output text from the provider (for semantic mode)
 *                             Can be fetched from the gateway; pass "" to skip semantic.
 */
export async function rerunInference(
  payload: IpfsPayload,
  onChainOutputHash: string = "",
  providerOutputText: string = "",
): Promise<VerificationResult> {
  const start = Date.now();
  const mode  = config.verificationMode;

  // ── Semantic-only path ───────────────────────────────────────────────────────
  if (mode === "semantic") {
    return runSemanticVerification(payload, providerOutputText, start);
  }

  // ── Hash path (also the first step of "auto") ────────────────────────────────
  const outputText =
    config.llmBackend === "openai" ? await runOpenAI(payload) :
    config.llmBackend === "ollama" ? await runOllama(payload) :
                                     await runAirllm(payload);  // default: airllm

  const outputHash  = sha256(outputText);
  const hashMatch   = onChainOutputHash
    ? outputHash.toLowerCase() === onChainOutputHash.toLowerCase()
    : true;   // No reference hash provided → assume match for hash-only mode

  // Hash mode: verdict from hash alone
  if (mode === "hash" || hashMatch) {
    return {
      outputText,
      outputHash,
      durationMs: Date.now() - start,
      mode: "hash",
      hashMatch,
      isFraud: !hashMatch,
    };
  }

  // ── Auto mode: hash mismatch — escalate to semantic ──────────────────────────
  console.log(
    `[Verifier] Hash mismatch — escalating to semantic judge ` +
    `(provider: ${onChainOutputHash?.slice(0, 18)}… | ours: ${outputHash.slice(0, 18)}…)`,
  );

  const semanticResult = await runSemanticVerification(payload, providerOutputText, start);
  return {
    ...semanticResult,
    outputText,   // Our re-run text (for logging)
    outputHash,   // Our hash
    hashMatch,    // false (that's why we escalated)
    mode: "semantic",
  };
}

// ── Semantic verification helper ──────────────────────────────────────────────

async function runSemanticVerification(
  payload: IpfsPayload,
  providerOutputText: string,
  startMs: number,
): Promise<VerificationResult> {
  if (!providerOutputText) {
    // Can't score semantically without the provider's raw output.
    // Conservative: do NOT slash.
    console.warn("[Verifier] Semantic mode requested but no provider output text available.");
    return {
      outputText:  "",
      outputHash:  "",
      durationMs:  Date.now() - startMs,
      mode:        "semantic",
      isFraud:     false,
      semanticScore: {
        score:      100,
        rationale:  "No provider output available — skipping semantic check.",
        isFraud:    false,
        durationMs: 0,
        judgeModel: config.judgeModel,
      },
    };
  }

  const semanticScore = await scoreSemanticOutput(payload.prompt, providerOutputText);

  return {
    outputText:    providerOutputText,
    outputHash:    sha256(providerOutputText),
    durationMs:    Date.now() - startMs,
    mode:          "semantic",
    isFraud:       semanticScore.isFraud,
    semanticScore,
  };
}

// ── AirLLM backend (default) ──────────────────────────────────────────────────
// Calls the Ollama-compatible AirLLM server. No GPU required.
// Start: cd providers/airllm && python server.py

async function runAirllm(payload: IpfsPayload): Promise<string> {
  const res = await fetch(`${config.airllmUrl}/api/generate`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model:  config.airllmModel,
      prompt: payload.prompt,
      stream: false,
      options: {
        temperature: 0,           // AirLLM server enforces greedy decoding
        seed:        payload.seed,
        num_predict: payload.max_tokens,
      },
    }),
    signal: AbortSignal.timeout(300_000),  // 5-min — AirLLM is disk I/O bound
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`AirLLM error ${res.status}: ${body}`);
  }

  const data = await res.json() as { response: string };
  return data.response.trim();
}

// ── Ollama backend (alternative) ───────────────────────────────────────────────

async function runOllama(payload: IpfsPayload): Promise<string> {
  const res = await fetch(`${config.ollamaUrl}/api/generate`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model:  config.ollamaModel,
      prompt: payload.prompt,
      stream: false,
      options: {
        temperature: 0,          // Required for determinism
        seed:        payload.seed,
        num_predict: payload.max_tokens,
      },
    }),
    signal: AbortSignal.timeout(120_000),  // 2-min timeout for slow local inference
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Ollama error ${res.status}: ${body}`);
  }

  const data = await res.json() as { response: string };
  return data.response.trim();
}

// ── OpenAI backend ─────────────────────────────────────────────────────────────

async function runOpenAI(payload: IpfsPayload): Promise<string> {
  if (!config.openaiApiKey) throw new Error("OPENAI_API_KEY not set");

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method:  "POST",
    headers: {
      "Content-Type":  "application/json",
      "Authorization": `Bearer ${config.openaiApiKey}`,
    },
    body: JSON.stringify({
      model:       "gpt-4o-mini",   // Cheapest capable model for verification
      seed:        payload.seed,
      temperature: 0,
      max_tokens:  payload.max_tokens,
      messages: [{ role: "user", content: payload.prompt }],
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenAI error ${res.status}: ${body}`);
  }

  const data = await res.json() as {
    choices: Array<{ message: { content: string } }>;
  };

  return data.choices[0].message.content.trim();
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function sha256(text: string): string {
  return "0x" + createHash("sha256").update(text, "utf8").digest("hex");
}
