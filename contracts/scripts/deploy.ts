import { ethers, run, network } from "hardhat";

async function main() {
  const [deployer] = await ethers.getSigners();
  const balance    = await ethers.provider.getBalance(deployer.address);

  console.log("═══════════════════════════════════════════");
  console.log("  ANDRE Edge Inference — Deploy & Verify   ");
  console.log("═══════════════════════════════════════════");
  console.log(`Network   : ${network.name}`);
  console.log(`Deployer  : ${deployer.address}`);
  console.log(`Balance   : ${ethers.formatEther(balance)} ETH`);

  // Payment token — any 6-decimal ERC-20 stablecoin.
  // Set PAYMENT_TOKEN_ADDRESS env var to override. USDC_ADDRESS is accepted as an alias.
  //
  // Base Mainnet USDC  : 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
  // Base Sepolia USDC  : 0x036CbD53842c5426634e7929541eC2318f3dCF7e
  // USDT0 (Base)       : TBD — not yet deployed on Base (track: usdt0.to)
  const PAYMENT_TOKEN =
    process.env.PAYMENT_TOKEN_ADDRESS ??
    process.env.USDC_ADDRESS ??
    (network.name === "base"
      ? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
      : "0x036CbD53842c5426634e7929541eC2318f3dCF7e");

  console.log(`Payment token : ${PAYMENT_TOKEN}`);
  console.log("───────────────────────────────────────────");

  // ── Deploy ────────────────────────────────────────────────────────
  console.log("Deploying AndreEdgeInference...");
  const AndreEdgeInference = await ethers.getContractFactory("AndreEdgeInference");
  const contract = await AndreEdgeInference.deploy(PAYMENT_TOKEN);
  await contract.waitForDeployment();

  const address  = await contract.getAddress();
  const deployTx = contract.deploymentTransaction();

  console.log(`✅ Deployed : ${address}`);
  console.log(`   Tx hash  : ${deployTx?.hash}`);
  console.log("───────────────────────────────────────────");

  // ── Verify on Basescan ────────────────────────────────────────────
  if (network.name !== "hardhat" && network.name !== "localhost") {
    console.log("Waiting 5 blocks for Basescan indexing...");
    await deployTx?.wait(5);

    try {
      console.log("Verifying on Basescan...");
      await run("verify:verify", {
        address,
        constructorArguments: [PAYMENT_TOKEN],
      });
      console.log(`✅ Verified : https://basescan.org/address/${address}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Already Verified")) {
        console.log("ℹ️  Already verified on Basescan");
      } else {
        console.warn("⚠️  Verification failed (non-fatal):", msg);
      }
    }
  }

  // ── Print .env snippet ─────────────────────────────────────────────
  console.log("───────────────────────────────────────────");
  console.log("Add to your .env:");
  console.log(`CONTRACT_ADDRESS=${address}`);
  console.log(`PAYMENT_TOKEN_ADDRESS=${PAYMENT_TOKEN}`);
  console.log("═══════════════════════════════════════════");
}

main().catch((e) => { console.error(e); process.exit(1); });
