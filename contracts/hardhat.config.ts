import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.20",
    settings: { optimizer: { enabled: true, runs: 200 } },
  },
  paths: {
    sources:   "./src",        // Our .sol files live in src/, not contracts/
    tests:     "./test",
    cache:     "./cache",
    artifacts: "./artifacts",
  },
  networks: {
    // Base Mainnet
    base: {
      url: process.env.BASE_RPC_URL ?? "https://mainnet.base.org",
      accounts: process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [],
    },
    // Base Sepolia Testnet
    "base-sepolia": {
      url: "https://sepolia.base.org",
      accounts: process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [],
    },
  },
  etherscan: {
    apiKey: { base: process.env.BASESCAN_API_KEY ?? "" },
    customChains: [{
      network: "base",
      chainId: 8453,
      urls: {
        apiURL:    "https://api.basescan.org/api",
        browserURL: "https://basescan.org",
      },
    }],
  },
};

export default config;
