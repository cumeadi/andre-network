import "dotenv/config";

const required = (key: string): string => {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
};

export const config = {
  // Fisherman's own funded wallet — needs gas + nothing else (slash reward is the incentive)
  privateKey:      required("FISHERMAN_PRIVATE_KEY") as `0x${string}`,

  baseRpcUrl:      process.env.BASE_RPC_URL      ?? "https://mainnet.base.org",
  contractAddress: process.env.CONTRACT_ADDRESS  ?? "" as `0x${string}`,
  gatewayUrl:      process.env.ANDRE_GATEWAY_URL ?? "http://localhost:3001",

  // Pinata IPFS — for fetching original prompts to re-execute
  pinataJwt:       process.env.PINATA_JWT        ?? "",
  ipfsGateway:     process.env.IPFS_GATEWAY      ?? "https://gateway.pinata.cloud/ipfs",

  // LLM backend for re-running inference
  // "airllm"  → AirLLM server (DEFAULT — any laptop/desktop, no GPU needed)
  //             Start: cd providers/airllm && python server.py
  // "ollama"  → Ollama server (alternative deterministic backend)
  // "openai"  → OpenAI API (cloud fallback, requires OPENAI_API_KEY)
  llmBackend:      (process.env.LLM_BACKEND ?? "airllm") as "airllm" | "ollama" | "openai",
  airllmUrl:       process.env.AIRLLM_URL        ?? "http://localhost:11435",
  airllmModel:     process.env.AIRLLM_MODEL      ?? "phi3",
  ollamaUrl:       process.env.OLLAMA_URL        ?? "http://localhost:11434",
  ollamaModel:     process.env.OLLAMA_MODEL      ?? "phi3:mini",
  openaiApiKey:    process.env.OPENAI_API_KEY    ?? "",

  // ── Verification strategy ───────────────────────────────────────────────────
  // "hash"     → SHA-256 comparison (deterministic providers: Ollama, phi3:mini)
  // "semantic" → Judge-LLM scoring (non-deterministic: Claude API, GPT-4, etc.)
  // "auto"     → hash first; fall back to semantic if hash mismatches (default)
  verificationMode: (process.env.VERIFICATION_MODE ?? "auto") as "hash" | "semantic" | "auto",

  // Judge LLM for semantic verification
  // "anthropic" → Claude claude-haiku-4-5 (cheap, fast, capable judge)
  // "openai"    → GPT-4o-mini
  judgeBackend:     (process.env.JUDGE_BACKEND ?? "anthropic") as "anthropic" | "openai",
  judgeModel:       process.env.JUDGE_MODEL      ?? "claude-haiku-4-5",
  anthropicApiKey:  process.env.ANTHROPIC_API_KEY ?? "",

  // Semantic score threshold: 0–100.  Below this → fraud.  Default: 60.
  semanticThreshold: Number(process.env.SEMANTIC_THRESHOLD ?? "60"),

  // What fraction of completed jobs the Fisherman samples (0.0–1.0)
  // 0.20 = challenge 1 in 5 jobs. Raises to 1.0 if suspicious activity detected.
  sampleRate:      Number(process.env.SAMPLE_RATE ?? "0.20"),

  // How long to wait between poll cycles (ms)
  pollIntervalMs:  Number(process.env.POLL_INTERVAL_MS ?? "10000"),

  devMode: !process.env.CONTRACT_ADDRESS,
} as const;
