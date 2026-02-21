import "dotenv/config";

const contractAddress = process.env.CONTRACT_ADDRESS ?? "";

export const config = {
  port:            Number(process.env.PORT ?? 3001),
  baseRpcUrl:      process.env.BASE_RPC_URL ?? "https://mainnet.base.org",
  contractAddress: contractAddress as `0x${string}`,
  // Payment token — USDC by default; set PAYMENT_TOKEN_ADDRESS to switch to any ERC-20 stablecoin.
  // USDC_ADDRESS is accepted as a backward-compatible alias.
  paymentTokenAddress: (
    process.env.PAYMENT_TOKEN_ADDRESS ??
    process.env.USDC_ADDRESS ??
    "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
  ) as `0x${string}`,

  // Gateway wallet (signs nothing — it's read-only on L2)
  gatewayPrivateKey: (process.env.GATEWAY_PRIVATE_KEY ?? "") as `0x${string}`,

  // Dev mode: true when no contract is deployed yet.
  // Switches chain reads to deterministic mock values so the full
  // HTTP + WebSocket flow is testable without a live Base L2 contract.
  devMode: contractAddress === "",

  // IPFS (Pinata) — used to pin prompts and outputs for Fisherman verification
  // Leave blank to run in dev mode (fake CIDs, no real pinning)
  pinataJwt:    process.env.PINATA_JWT     ?? "",
  ipfsGateway:  process.env.IPFS_GATEWAY   ?? "https://gateway.pinata.cloud/ipfs",

  // Timeouts
  jobTimeoutMs:      60_000,   // Agent polling timeout
  challengeWindowMs: 120_000,  // Mirror of on-chain 60-block (~2 min on Base)
} as const;
