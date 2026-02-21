/**
 * ANDRE Network Provider — OpenClaw Extension
 * ════════════════════════════════════════════
 * Turns any OpenClaw instance into a paid ANDRE compute node.
 *
 * What this extension does
 * ────────────────────────
 * 1. Registers a background SERVICE that:
 *    • Polls the ANDRE gateway for Pending inference jobs
 *    • Claims each job on-chain
 *    • Runs inference (Ollama phi3:mini or OpenClaw's native model)
 *    • Submits output + hash back to gateway + on-chain
 *    • Waits 60 blocks then settles (collects USDC bounty)
 *
 * 2. Registers GATEWAY METHODS so the skill (and the agent) can query/control:
 *    • andre.status   → current node stats + earnings
 *    • andre.control  → { action: "start"|"stop"|"register"|"withdraw" }
 *
 * 3. Reads configuration from openclaw.json skill entry:
 *    skills.entries.andre-provider.apiKey = provider private key
 *    skills.entries.andre-provider.config.gatewayUrl, etc.
 *
 * Inference backends
 * ──────────────────
 *   "airllm"          → DEFAULT. AirLLM server (Ollama-compatible API on port 11435).
 *                       Layer-by-layer disk loading — runs on any laptop with 8GB RAM + SSD.
 *                       No GPU required. Deterministic via greedy decoding.
 *                       Start first: cd providers/airllm && python server.py
 *   "ollama"          → Alternative deterministic backend (Ollama on port 11434).
 *   "openclaw-model"  → Uses whatever LLM OpenClaw is configured with.
 *                       Non-deterministic → Fisherman uses semantic scoring.
 *                       ⚠ Uneconomical if model API cost > 0.0005 USDC bounty.
 */

import { createPublicClient, createWalletClient, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { createHash } from "crypto";

// ── Contract ABIs (minimal) ────────────────────────────────────────────────────

const ANDRE_ABI = parseAbi([
  "function registerNode() external",
  "function deregisterNode() external",
  "function withdrawStake() external",
  "function claimJob(uint256 _jobId) external",
  "function completeJob(uint256 _jobId, string _outputHash) external",
  "function settleJob(uint256 _jobId) external",
  "function getNode(address) external view returns (uint256 stakedAmount, bool isActive, bool isDeregistering, uint256 successfulJobs, uint256 slashedJobs)",
  "function getCurrentPrice() external view returns (uint256)",
  "function activeNodesCount() external view returns (uint256)",
  "function pendingJobsCount() external view returns (uint256)",
]);

const USDC_ABI = parseAbi([
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function balanceOf(address) external view returns (uint256)",
  "function allowance(address owner, address spender) external view returns (uint256)",
]);

const STAKE_REQUIRED = 5_000_000n;    // 5 USDC (6 decimals)
const CHALLENGE_WINDOW = 65;          // blocks + buffer

// ── Runtime state (per-extension lifecycle) ────────────────────────────────────

interface ProviderConfig {
  privateKey:       Hex;
  gatewayUrl:       string;
  rpcUrl:           string;
  contractAddress:  Hex | "";
  /** ERC-20 payment token address (USDC by default; USDT0 when deployed on Base). */
  tokenAddress:     Hex;
  inferenceBackend: "airllm" | "ollama" | "openclaw-model";
  airllmUrl:        string;   // AirLLM server (Ollama-compatible, port 11435)
  airllmModel:      string;
  ollamaUrl:        string;
  ollamaModel:      string;
  pollIntervalMs:   number;
  devMode:          boolean;
}

interface ProviderStats {
  running:          boolean;
  registered:       boolean;
  jobsClaimed:      number;
  jobsDelivered:    number;
  jobsSettled:      number;
  totalEarnedUsdc:  number;
  errors:           number;
  usdcBalance:      string;   // formatted
  stakedAmount:     string;   // formatted
  currentBlock:     number;
  lastActivity:     string;   // ISO timestamp
  inferenceBackend: string;
}

let _cfg: ProviderConfig | null = null;
let _stats: ProviderStats = defaultStats();
let _pollTimer: ReturnType<typeof setTimeout> | null = null;
let _openclawApi: any = null;   // Set during register(api)

function defaultStats(): ProviderStats {
  return {
    running:          false,
    registered:       false,
    jobsClaimed:      0,
    jobsDelivered:    0,
    jobsSettled:      0,
    totalEarnedUsdc:  0,
    errors:           0,
    usdcBalance:      "0.000000",
    stakedAmount:     "0.000000",
    currentBlock:     0,
    lastActivity:     new Date().toISOString(),
    inferenceBackend: "ollama",
  };
}

// ── Plugin export ──────────────────────────────────────────────────────────────

export default {
  id: "andre-provider",
  name: "ANDRE Network Provider",

  register(api: any) {
    _openclawApi = api;

    // ── Load config from openclaw.json entries ─────────────────────────────
    const entry = api.config?.skills?.entries?.["andre-provider"] ?? {};
    const cfg   = entry.config ?? {};

    const contractAddress = (cfg.contractAddress ?? "") as Hex | "";
    const devMode = !!(cfg.devMode || !contractAddress);

    _cfg = {
      privateKey:       (entry.apiKey ?? ("0x" + "aa".repeat(32))) as Hex,
      gatewayUrl:       cfg.gatewayUrl       ?? "http://localhost:3001",
      rpcUrl:           cfg.rpcUrl           ?? "https://mainnet.base.org",
      contractAddress,
      // tokenAddress: USDC by default; set to USDT0 address when deployed on Base.
      // Accepts tokenAddress (new) or usdcAddress (legacy alias) from openclaw.json.
      tokenAddress:     ((cfg.tokenAddress ?? cfg.usdcAddress) ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") as Hex,
      inferenceBackend: cfg.inferenceBackend ?? "airllm",
      airllmUrl:        cfg.airllmUrl        ?? "http://localhost:11435",
      airllmModel:      cfg.airllmModel      ?? "phi3",
      ollamaUrl:        cfg.ollamaUrl        ?? "http://localhost:11434",
      ollamaModel:      cfg.ollamaModel      ?? "phi3:mini",
      pollIntervalMs:   Number(cfg.pollIntervalMs ?? 5000),
      devMode,
    };
    _stats.inferenceBackend = _cfg.inferenceBackend;

    api.log?.info(`[ANDRE] Extension loaded — devMode=${devMode}, backend=${_cfg.inferenceBackend}`);

    // ── Register gateway methods ───────────────────────────────────────────
    api.registerGatewayMethod("andre.status", async () => {
      await refreshOnChainStats();
      return { ok: true, stats: _stats };
    });

    api.registerGatewayMethod("andre.control", async (params: { action: string }) => {
      switch (params.action) {
        case "start":    await startDaemon();           return { ok: true, message: "ANDRE provider daemon started." };
        case "stop":     stopDaemon();                  return { ok: true, message: "ANDRE provider daemon stopped." };
        case "register": await ensureRegistered();      return { ok: true, message: "Node registration complete." };
        case "withdraw": await withdrawStake();         return { ok: true, message: "Stake withdrawn." };
        default:         return { ok: false, error: `Unknown action: ${params.action}` };
      }
    });

    // ── Auto-start if configured ───────────────────────────────────────────
    if (cfg.autoStart) {
      startDaemon().catch((e) => api.log?.error("[ANDRE] Auto-start failed:", e));
    }

    // ── Register background service ────────────────────────────────────────
    api.registerService({
      async start() {
        api.log?.info("[ANDRE] Service started");
        if (cfg.autoStart) await startDaemon();
      },
      async stop() {
        stopDaemon();
        api.log?.info("[ANDRE] Service stopped");
      },
    });
  },
};

// ── Daemon lifecycle ───────────────────────────────────────────────────────────

async function startDaemon() {
  if (_stats.running) return;
  _stats.running = true;
  _stats.lastActivity = new Date().toISOString();
  _openclawApi?.log?.info("[ANDRE] Daemon starting…");

  await ensureRegistered();
  scheduleTick();
}

function stopDaemon() {
  _stats.running = false;
  if (_pollTimer) {
    clearTimeout(_pollTimer);
    _pollTimer = null;
  }
  _openclawApi?.log?.info("[ANDRE] Daemon stopped");
}

function scheduleTick() {
  if (!_stats.running) return;
  _pollTimer = setTimeout(async () => {
    try {
      await tick();
    } catch (e) {
      _stats.errors++;
      _openclawApi?.log?.error("[ANDRE] Tick error:", e);
    }
    scheduleTick();
  }, _cfg!.pollIntervalMs);
}

// ── Main tick ─────────────────────────────────────────────────────────────────

async function tick() {
  const jobs = await pollJobs();
  if (jobs.length === 0) return;

  const job = jobs[0];
  const jobId     = job.id ?? job.job_id;
  const promptCid = job.prompt_cid ?? job.promptCid ?? job.promptHash ?? "";

  if (!jobId) return;

  _openclawApi?.log?.info(`[ANDRE] Claiming job ${jobId}…`);
  await claimJobOnChain(Number(jobId));
  _stats.jobsClaimed++;

  const prompt = await fetchPrompt(promptCid);
  const { output, outputHash } = await runInference(prompt);

  await submitResult(jobId, output, outputHash);
  _stats.jobsDelivered++;
  _stats.lastActivity = new Date().toISOString();

  _openclawApi?.log?.info(`[ANDRE] Delivered job ${jobId} — waiting ${CHALLENGE_WINDOW} blocks…`);

  // Wait for challenge window then settle
  setTimeout(() => {
    settleJob(Number(jobId)).catch((e) =>
      _openclawApi?.log?.warn("[ANDRE] Settle failed:", e)
    );
  }, CHALLENGE_WINDOW * 1_000);  // ~1s per block on Base
}

// ── Gateway API calls ─────────────────────────────────────────────────────────

async function pollJobs(): Promise<any[]> {
  try {
    const res = await gFetch(
      `${_cfg!.gatewayUrl}/v1/inference/jobs?status=pending&limit=1`
    );
    const data = await res.json() as any;
    return Array.isArray(data) ? data : (data?.jobs ?? []);
  } catch {
    return [];
  }
}

async function fetchPrompt(cid: string): Promise<string> {
  if (!cid) return "What is 2 + 2?";  // dev fallback

  // Try gateway proxy first
  try {
    const res = await gFetch(`${_cfg!.gatewayUrl}/v1/ipfs/${cid}`);
    if (res.ok) return res.text();
  } catch {}

  // Fall back to public IPFS gateways
  for (const gw of [
    "https://gateway.pinata.cloud/ipfs",
    "https://dweb.link/ipfs",
    "https://ipfs.io/ipfs",
  ]) {
    try {
      const res = await gFetch(`${gw}/${cid}`);
      if (res.ok) return res.text();
    } catch {}
  }

  return `[prompt CID ${cid} — fetch failed]`;
}

async function submitResult(jobId: string, output: string, outputHash: string) {
  try {
    await gFetch(`${_cfg!.gatewayUrl}/v1/inference/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job_id: jobId, output, output_hash: outputHash }),
    });
  } catch (e) {
    _openclawApi?.log?.warn("[ANDRE] Gateway submit failed (non-fatal):", e);
  }
  await completeJobOnChain(Number(jobId), outputHash);
}

// ── Inference ─────────────────────────────────────────────────────────────────

async function runInference(prompt: string): Promise<{ output: string; outputHash: string }> {
  if (_cfg!.devMode) {
    const output = `[DEV] Response to: ${prompt.slice(0, 80)}`;
    return { output, outputHash: sha256(output) };
  }

  if (_cfg!.inferenceBackend === "openclaw-model") {
    return runViaOpenClawModel(prompt);
  }

  if (_cfg!.inferenceBackend === "ollama") {
    return runViaOllamaCompat(_cfg!.ollamaUrl, _cfg!.ollamaModel, prompt);
  }

  // Default: airllm (Ollama-compatible server on port 11435)
  return runViaOllamaCompat(_cfg!.airllmUrl, _cfg!.airllmModel, prompt);
}

/**
 * Shared implementation for both AirLLM and Ollama backends.
 * Both expose an identical /api/generate endpoint.
 */
async function runViaOllamaCompat(
  serverUrl: string,
  model:     string,
  prompt:    string,
): Promise<{ output: string; outputHash: string }> {
  const res = await gFetch(`${serverUrl}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      prompt,
      stream:  false,
      options: { temperature: 0, seed: 42, num_predict: 200 },
    }),
  });

  if (!res.ok) throw new Error(`Inference server ${serverUrl} → ${res.status}: ${await res.text()}`);

  const data = await res.json() as { response: string; output_hash?: string };
  const output = data.response.trim();
  // Use pre-computed hash from server if available (AirLLM sends it)
  const outputHash = data.output_hash ?? sha256(output);
  return { output, outputHash };
}

/** @deprecated Kept as named alias for readability */
async function runViaOllama(prompt: string): Promise<{ output: string; outputHash: string }> {
  return runViaOllamaCompat(_cfg!.ollamaUrl, _cfg!.ollamaModel, prompt);
}

async function runViaOpenClawModel(prompt: string): Promise<{ output: string; outputHash: string }> {
  /**
   * Route inference through OpenClaw's own LLM gateway.
   * Uses the internal sessions_send method to ask the agent's model directly,
   * then captures the response.
   *
   * Note: This is non-deterministic. The Fisherman must be configured with
   *       VERIFICATION_MODE=semantic (or auto) to verify these outputs.
   */
  if (!_openclawApi?.invoke) {
    throw new Error("OpenClaw model routing not available — use ollama backend");
  }

  const result = await _openclawApi.invoke("llm.complete", {
    messages: [{ role: "user", content: prompt }],
    maxTokens: 200,
  });

  const output = (result?.content ?? result?.text ?? String(result)).trim();
  return { output, outputHash: sha256(output) };
}

// ── On-chain interactions ──────────────────────────────────────────────────────

function getClients() {
  if (_cfg!.devMode || !_cfg!.contractAddress) {
    return { publicClient: null, walletClient: null, account: null };
  }

  const account = privateKeyToAccount(_cfg!.privateKey);
  const chain   = _cfg!.rpcUrl.includes("sepolia") ? baseSepolia : base;

  const publicClient = createPublicClient({ chain, transport: http(_cfg!.rpcUrl) });
  const walletClient = createWalletClient({ account, chain, transport: http(_cfg!.rpcUrl) });

  return { publicClient, walletClient, account };
}

async function ensureRegistered() {
  if (_cfg!.devMode) {
    _stats.registered = true;
    _stats.stakedAmount = "5.000000";
    _openclawApi?.log?.info("[ANDRE] [DEV] Node registration skipped");
    return;
  }

  const { publicClient, walletClient, account } = getClients();
  if (!publicClient || !walletClient || !account) return;

  const node = await publicClient.readContract({
    address: _cfg!.contractAddress as Hex,
    abi: ANDRE_ABI,
    functionName: "getNode",
    args: [account.address],
  });

  if (node[1]) {  // isActive
    _stats.registered = true;
    _openclawApi?.log?.info("[ANDRE] Node already registered");
    return;
  }

  // Check balance
  const balance = await publicClient.readContract({
    address: _cfg!.tokenAddress,
    abi: USDC_ABI,
    functionName: "balanceOf",
    args: [account.address],
  });

  if (balance < STAKE_REQUIRED) {
    throw new Error(`Insufficient USDC: need 5 USDC, have ${Number(balance) / 1e6} USDC`);
  }

  // Approve
  const allowance = await publicClient.readContract({
    address: _cfg!.tokenAddress,
    abi: USDC_ABI,
    functionName: "allowance",
    args: [account.address, _cfg!.contractAddress as Hex],
  });

  if (allowance < STAKE_REQUIRED) {
    _openclawApi?.log?.info("[ANDRE] Approving USDC stake…");
    const approveTx = await walletClient.writeContract({
      address: _cfg!.tokenAddress,
      abi: USDC_ABI,
      functionName: "approve",
      args: [_cfg!.contractAddress as Hex, STAKE_REQUIRED],
    });
    await publicClient.waitForTransactionReceipt({ hash: approveTx });
  }

  _openclawApi?.log?.info("[ANDRE] Registering node…");
  const registerTx = await walletClient.writeContract({
    address: _cfg!.contractAddress as Hex,
    abi: ANDRE_ABI,
    functionName: "registerNode",
  });
  await publicClient.waitForTransactionReceipt({ hash: registerTx });

  _stats.registered = true;
  _openclawApi?.log?.info("[ANDRE] ✅ Node registered — staked 5 USDC");
}

async function claimJobOnChain(jobId: number) {
  if (_cfg!.devMode) return;
  const { walletClient, publicClient } = getClients();
  if (!walletClient || !publicClient) return;

  const tx = await walletClient.writeContract({
    address: _cfg!.contractAddress as Hex,
    abi: ANDRE_ABI,
    functionName: "claimJob",
    args: [BigInt(jobId)],
  });
  await publicClient.waitForTransactionReceipt({ hash: tx });
}

async function completeJobOnChain(jobId: number, outputHash: string) {
  if (_cfg!.devMode) return;
  const { walletClient, publicClient } = getClients();
  if (!walletClient || !publicClient) return;

  const tx = await walletClient.writeContract({
    address: _cfg!.contractAddress as Hex,
    abi: ANDRE_ABI,
    functionName: "completeJob",
    args: [BigInt(jobId), outputHash],
  });
  await publicClient.waitForTransactionReceipt({ hash: tx });
}

async function settleJob(jobId: number) {
  if (_cfg!.devMode) {
    _stats.jobsSettled++;
    _stats.totalEarnedUsdc += 0.0005;
    return;
  }
  const { walletClient, publicClient } = getClients();
  if (!walletClient || !publicClient) return;

  const tx = await walletClient.writeContract({
    address: _cfg!.contractAddress as Hex,
    abi: ANDRE_ABI,
    functionName: "settleJob",
    args: [BigInt(jobId)],
  });
  await publicClient.waitForTransactionReceipt({ hash: tx });
  _stats.jobsSettled++;
  _stats.totalEarnedUsdc += 0.0005;  // BASE_INFERENCE_PRICE
  _openclawApi?.log?.info(`[ANDRE] 💰 Job ${jobId} settled — earned 0.0005 USDC`);
}

async function withdrawStake() {
  if (_cfg!.devMode) return;
  const { walletClient, publicClient } = getClients();
  if (!walletClient || !publicClient) return;

  // Deregister first
  const deregTx = await walletClient.writeContract({
    address: _cfg!.contractAddress as Hex,
    abi: ANDRE_ABI,
    functionName: "deregisterNode",
  });
  await publicClient.waitForTransactionReceipt({ hash: deregTx });

  // Wait a moment for pending jobs to clear (in production, check on-chain)
  await new Promise((r) => setTimeout(r, 5_000));

  const withdrawTx = await walletClient.writeContract({
    address: _cfg!.contractAddress as Hex,
    abi: ANDRE_ABI,
    functionName: "withdrawStake",
  });
  await publicClient.waitForTransactionReceipt({ hash: withdrawTx });
  _stats.registered = false;
  _openclawApi?.log?.info("[ANDRE] ✅ Stake withdrawn");
}

async function refreshOnChainStats() {
  if (_cfg!.devMode) return;

  try {
    const { publicClient, account } = getClients();
    if (!publicClient || !account) return;

    const [node, balance, block] = await Promise.all([
      publicClient.readContract({
        address: _cfg!.contractAddress as Hex,
        abi: ANDRE_ABI,
        functionName: "getNode",
        args: [account.address],
      }),
      publicClient.readContract({
        address: _cfg!.tokenAddress,
        abi: USDC_ABI,
        functionName: "balanceOf",
        args: [account.address],
      }),
      publicClient.getBlockNumber(),
    ]);

    _stats.registered    = node[1];   // isActive
    _stats.stakedAmount  = (Number(node[0]) / 1e6).toFixed(6);
    _stats.usdcBalance   = (Number(balance) / 1e6).toFixed(6);
    _stats.currentBlock  = Number(block);
  } catch (e) {
    _openclawApi?.log?.warn("[ANDRE] Failed to refresh on-chain stats:", e);
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function sha256(text: string): string {
  return "0x" + createHash("sha256").update(text, "utf8").digest("hex");
}

async function gFetch(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
}
