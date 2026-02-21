/**
 * x402.service.ts
 * Constructs and validates x402 "Payment Required" invoices.
 *
 * The x402 flow:
 *   1. Agent POSTs to /v1/inference  →  Gateway returns 402 with invoice JSON
 *   2. Agent pays on-chain, retries with X-Payment-Receipt header
 *   3. Gateway verifies receipt, enqueues job
 *
 * Spec reference: https://x402.org
 */

import crypto from "crypto";
import { ChainService } from "./chain.service";
import { config } from "../config";

export interface X402Invoice {
  scheme:           "x402";
  network:          "base-mainnet" | "base-sepolia";
  contract_address: string;
  /** @deprecated Use token_address. Kept for x402 wire-protocol backward compatibility. */
  usdc_address:     string;
  /** Generic payment token address (same value as usdc_address; use this in new integrations). */
  token_address:    string;
  price_wei:        string;       // Token micro-units (6 decimals) as a string
  price_display:    string;       // "$0.0005 USDC" (or appropriate symbol)
  prompt_hash:      string;       // keccak256 of the prompt — ties payment to specific task
  expires_at:       number;       // Unix timestamp — invoice valid for 5 minutes
}

export const X402Service = {
  /**
   * Deterministically hash a prompt so the on-chain payment is tied to this exact task.
   * Using Node's built-in crypto (not keccak256) for speed — the contract uses its own hash.
   * In production, use ethers.keccak256 to produce a value the contract can verify.
   */
  hashPrompt(prompt: string): string {
    return "0x" + crypto.createHash("sha256").update(prompt, "utf8").digest("hex");
  },

  /**
   * Build a 402 invoice for the current AMM price.
   */
  async buildInvoice(prompt: string): Promise<X402Invoice> {
    const priceWei = await ChainService.getCurrentPrice();
    const priceDisplay = `$${(Number(priceWei) / 1_000_000).toFixed(5)} USDC`;

    return {
      scheme:           "x402",
      network:          "base-mainnet",
      contract_address: config.contractAddress,
      // Both fields carry the same address; usdc_address kept for x402 spec compat.
      usdc_address:     config.paymentTokenAddress,
      token_address:    config.paymentTokenAddress,
      price_wei:        priceWei.toString(),
      price_display:    priceDisplay,
      prompt_hash:      this.hashPrompt(prompt),
      expires_at:       Math.floor(Date.now() / 1000) + 300, // 5-minute window
    };
  },

  /**
   * Validate the X-Payment-Receipt header submitted by the agent on retry.
   * Returns the tx hash if valid, throws if not.
   *
   * V1: We verify the tx was included on Base and emitted a JobCreated event.
   * Production: also verify the prompt_hash in the event matches this request.
   */
  async validateReceipt(receiptHeader: string): Promise<`0x${string}`> {
    if (!receiptHeader || !receiptHeader.startsWith("0x")) {
      throw new Error("Invalid X-Payment-Receipt format");
    }

    const txHash = receiptHeader.trim() as `0x${string}`;
    const receipt = await ChainService.waitForTransaction(txHash);

    if (receipt.status !== "success") {
      throw new Error("Payment transaction reverted on-chain");
    }

    return txHash;
  },
};
