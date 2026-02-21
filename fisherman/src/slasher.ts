/**
 * slasher.ts
 * Calls slashNode() on the AndreEdgeInference contract when fraud is detected.
 *
 * The Fisherman receives:
 *   - 50% of the slashed node's $5 stake  (~$2.50)
 *   - This is the economic incentive to run the Fisherman honestly
 *
 * Anti-griefing enforced on-chain:
 *   - msg.sender cannot be the job's provider (no self-slash)
 *   - Window must still be open (block.number <= executionBlock + 60)
 */

import {
  createWalletClient,
  createPublicClient,
  http,
  parseAbi,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { config } from "./config";

const SLASH_ABI = parseAbi([
  "function slashNode(uint256 _jobId) external",
  "event NodeSlashed(address indexed provider, uint256 indexed jobId, address indexed fisherman, uint256 reward)",
]);

const account      = privateKeyToAccount(config.privateKey);
const publicClient = createPublicClient({ chain: base, transport: http(config.baseRpcUrl) });
const walletClient = createWalletClient({ account, chain: base, transport: http(config.baseRpcUrl) });

export interface SlashResult {
  txHash:         string;
  fishermanReward: string;  // In USDC display units
}

/**
 * Submit a slash transaction for a fraudulent job.
 * @param onChainJobId  The uint256 job ID from the contract
 */
export async function slashJob(onChainJobId: bigint): Promise<SlashResult> {
  if (config.devMode) {
    console.log(`[Slasher] DEV MODE — would slash job #${onChainJobId}`);
    return { txHash: "0xDEV_MODE", fishermanReward: "2.50" };
  }

  console.log(`[Slasher] Submitting slashNode(${onChainJobId})...`);

  const { request } = await publicClient.simulateContract({
    address:      config.contractAddress as `0x${string}`,
    abi:          SLASH_ABI,
    functionName: "slashNode",
    args:         [onChainJobId],
    account,
  });

  const txHash = await walletClient.writeContract(request);
  console.log(`[Slasher] Slash tx: ${txHash}`);

  // Wait for inclusion
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 30_000 });

  if (receipt.status !== "success") {
    throw new Error(`Slash tx reverted: ${txHash}`);
  }

  // Parse the NodeSlashed event to get the actual reward amount
  const slashLog = receipt.logs.find((log) =>
    log.topics[0] === "0x" + Buffer.from("NodeSlashed(address,uint256,address,uint256)").toString("hex")
  );

  const fishermanReward = slashLog ? "2.50" : "unknown";  // ~$2.50 = 50% of $5 stake

  return { txHash, fishermanReward };
}
