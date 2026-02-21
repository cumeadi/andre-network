/**
 * ANDRE MCP Server
 * ════════════════
 * Exposes ANDRE edge inference as a Model Context Protocol tool.
 *
 * Installation (Claude Code):
 *   claude mcp add andre-edge -- node /path/to/andre/mcp/dist/index.js
 *
 * Or add to ~/.claude/claude_desktop_config.json:
 *   {
 *     "mcpServers": {
 *       "andre-edge": {
 *         "command": "node",
 *         "args": ["/path/to/andre/mcp/dist/index.js"],
 *         "env": {
 *           "ANDRE_GATEWAY_URL":    "http://localhost:3001",
 *           "ANDRE_WALLET_KEY":     "0xYOUR_FUNDED_WALLET",
 *           "BASE_RPC_URL":         "https://mainnet.base.org",
 *           "CONTRACT_ADDRESS":     "0xYOUR_CONTRACT",
 *           "USDC_ADDRESS":         "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
 *         }
 *       }
 *     }
 *   }
 *
 * Tools exposed:
 *   - edge_inference(prompt, max_tokens?)  → Run Phi-3 on a mobile edge node
 *   - andre_network_status()               → Check node count, price, queue depth
 *
 * After adding, Claude can:
 *   "Use edge inference to summarize this article"
 *   "Check ANDRE network status before running the batch job"
 *   "Run this prompt on the decentralized edge network and compare with your answer"
 */

import "dotenv/config";
import { Server }       from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";

import { AndreWallet } from "./wallet";
import {
  inferenceToolName,
  inferenceToolDescription,
  inferenceInputSchema,
  fetchInvoice,
  runInferenceTool,
} from "./tools/inference";
import {
  statusToolName,
  statusToolDescription,
  runStatusTool,
} from "./tools/status";

// ── Config ────────────────────────────────────────────────────────────────────
const GATEWAY_URL       = process.env.ANDRE_GATEWAY_URL ?? "http://localhost:3001";
const WALLET_KEY        = (process.env.ANDRE_WALLET_KEY ?? "") as `0x${string}`;
const RPC_URL           = process.env.BASE_RPC_URL      ?? "https://mainnet.base.org";
const CONTRACT_ADDRESS  = (process.env.CONTRACT_ADDRESS ?? "") as `0x${string}`;
const USDC_ADDRESS      = (process.env.USDC_ADDRESS     ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") as `0x${string}`;
const DEV_MODE          = !CONTRACT_ADDRESS || !WALLET_KEY;

// ── Wallet ────────────────────────────────────────────────────────────────────
const wallet = DEV_MODE
  ? null
  : new AndreWallet(WALLET_KEY, RPC_URL, CONTRACT_ADDRESS, USDC_ADDRESS);

// ── Tool Definitions (JSON Schema for MCP protocol) ───────────────────────────
const TOOLS: Tool[] = [
  {
    name:        inferenceToolName,
    description: inferenceToolDescription,
    inputSchema: {
      type:       "object",
      properties: {
        prompt: {
          type:        "string",
          description: "The prompt to send to the Phi-3 edge model",
          minLength:   1,
          maxLength:   8000,
        },
        max_tokens: {
          type:        "number",
          description: "Maximum tokens to generate (default: 200, max: 1000)",
          minimum:     1,
          maximum:     1000,
          default:     200,
        },
      },
      required: ["prompt"],
    },
  },
  {
    name:        statusToolName,
    description: statusToolDescription,
    inputSchema: {
      type:       "object",
      properties: {},
      required:   [],
    },
  },
];

// ── MCP Server ────────────────────────────────────────────────────────────────
const server = new Server(
  { name: "andre-edge-inference", version: "1.0.0-alpha" },
  { capabilities: { tools: {} } },
);

// List tools
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    // ── edge_inference ───────────────────────────────────────────────────────
    if (name === inferenceToolName) {
      const input = inferenceInputSchema.parse(args);

      // Dev mode: skip payment, hit gateway directly
      if (DEV_MODE) {
        console.error("[MCP] DEV MODE — no wallet configured, skipping payment");
        const result = await runInferenceTool(input, GATEWAY_URL, "0xDEV_MODE_NO_PAYMENT");
        return { content: [{ type: "text", text: result }] };
      }

      // Step 1: Get invoice + prompt CID from gateway
      const { priceDollars, promptCid } = await fetchInvoice(
        input.prompt,
        input.max_tokens ?? 200,
        GATEWAY_URL,
      );
      console.error(`[MCP] Invoice: ${priceDollars} — paying from ${wallet!.address.slice(0, 10)}…`);

      // Step 2: Pay on-chain from embedded wallet
      const { txHash } = await wallet!.payForJob(promptCid);
      console.error(`[MCP] Payment tx: ${txHash}`);

      // Step 3: Claim output with receipt
      const result = await runInferenceTool(input, GATEWAY_URL, txHash);
      return { content: [{ type: "text", text: result }] };
    }

    // ── andre_network_status ─────────────────────────────────────────────────
    if (name === statusToolName) {
      const balance = wallet ? await wallet.getUsdcBalance() : "wallet not configured";
      const result  = await runStatusTool(GATEWAY_URL, balance);
      return { content: [{ type: "text", text: result }] };
    }

    throw new Error(`Unknown tool: ${name}`);

  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text", text: `ANDRE Error: ${message}` }],
      isError: true,
    };
  }
});

// ── Boot ──────────────────────────────────────────────────────────────────────
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // MCP servers communicate via stdio — log to stderr only
  console.error(`[ANDRE MCP] Server started`);
  console.error(`[ANDRE MCP] Gateway: ${GATEWAY_URL}`);
  console.error(`[ANDRE MCP] Dev mode: ${DEV_MODE}`);
  if (wallet) {
    console.error(`[ANDRE MCP] Wallet: ${wallet.address}`);
  }
}

main().catch((err) => {
  console.error("[ANDRE MCP] Fatal:", err);
  process.exit(1);
});
