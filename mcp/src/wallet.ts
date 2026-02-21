/**
 * wallet.ts
 * Manages the MCP server's embedded hot wallet.
 *
 * The MCP server holds a pre-funded wallet so agents don't need one.
 * The operator funds it with the payment token (USDC by default) on Base L2;
 * the server handles all x402 payments autonomously on behalf of the calling agent.
 *
 * This is the key insight: the AGENT doesn't need a wallet.
 * The MCP SERVER has one. The agent just calls the tool.
 *
 * Security model:
 *   - Private key is stored in env only (never in code or config files)
 *   - The wallet is a spending-only hot wallet — fund it with small amounts
 *   - In production: replace with Coinbase CDP's server-managed wallet
 *     which removes the key from your environment entirely
 */

import {
  createWalletClient,
  createPublicClient,
  http,
  parseAbi,
  parseUnits,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

const TOKEN_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

const ANDRE_ABI = parseAbi([
  "function getCurrentPrice() view returns (uint256)",
  "function submitJob(string promptHash) returns (uint256)",
]);

export class AndreWallet {
  private account;
  private publicClient;
  private walletClient;

  constructor(
    private readonly privateKey: `0x${string}`,
    private readonly rpcUrl: string,
    private readonly contractAddress: `0x${string}`,
    private readonly tokenAddress: `0x${string}`,
  ) {
    this.account      = privateKeyToAccount(privateKey);
    this.publicClient = createPublicClient({ chain: base, transport: http(rpcUrl) });
    this.walletClient = createWalletClient({ account: this.account, chain: base, transport: http(rpcUrl) });
  }

  get address(): string {
    return this.account.address;
  }

  /**
   * Approve + submit a job on-chain, returning the tx hash.
   * The caller passes the IPFS CID of the prompt as promptHash.
   */
  async payForJob(promptCid: string): Promise<{ txHash: string; price: bigint }> {
    const price = await this.publicClient.readContract({
      address:      this.contractAddress,
      abi:          ANDRE_ABI,
      functionName: "getCurrentPrice",
    }) as bigint;

    // Approve if needed
    const allowance = await this.publicClient.readContract({
      address:      this.tokenAddress,
      abi:          TOKEN_ABI,
      functionName: "allowance",
      args:         [this.account.address, this.contractAddress],
    }) as bigint;

    let nonce = await this.publicClient.getTransactionCount({
      address: this.account.address,
      blockTag: "pending",
    });

    if (allowance < price) {
      const { request } = await this.publicClient.simulateContract({
        address:      this.tokenAddress,
        abi:          TOKEN_ABI,
        functionName: "approve",
        args:         [this.contractAddress, BigInt(2 ** 256) - 1n],
        account:      this.account,
        nonce,
      });
      await this.walletClient.writeContract(request);
      nonce++;
    }

    // Submit the job (locks USDC in escrow)
    const { request } = await this.publicClient.simulateContract({
      address:      this.contractAddress,
      abi:          ANDRE_ABI,
      functionName: "submitJob",
      args:         [promptCid],
      account:      this.account,
      nonce,
    });

    const txHash = await this.walletClient.writeContract(request);
    return { txHash, price };
  }

  /**
   * Returns a human-readable token balance for the status tool.
   */
  async getTokenBalance(): Promise<string> {
    const BALANCE_ABI = parseAbi([
      "function balanceOf(address owner) view returns (uint256)",
    ]);
    const raw = await this.publicClient.readContract({
      address:      this.tokenAddress,
      abi:          BALANCE_ABI,
      functionName: "balanceOf",
      args:         [this.account.address],
    }) as bigint;
    return (Number(raw) / 1_000_000).toFixed(4) + " USDC";
  }

  /** @deprecated Use getTokenBalance(). */
  async getUsdcBalance(): Promise<string> { return this.getTokenBalance(); }
}
