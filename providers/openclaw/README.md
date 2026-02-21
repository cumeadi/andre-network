# ANDRE Provider — OpenClaw Extension

Turn any [OpenClaw](https://github.com/openclaw/openclaw) instance into a paid ANDRE Network compute node. Earn USDC by serving AI inference jobs when you're not using your machine for anything else.

## How it works

```
OpenClaw agent
    │
    ├── Extension (TypeScript daemon)
    │     ├── Polls ANDRE gateway every 5s
    │     ├── Claims jobs on-chain (Base L2)
    │     ├── Runs inference (Ollama phi3:mini, temp=0, seed=42)
    │     ├── Submits output + SHA-256 hash
    │     └── Settles after 60-block window → collects USDC bounty
    │
    └── Skill (SKILL.md)
          └── Natural language control via OpenClaw agent
                "Start earning"  → gateway andre.control {"action":"start"}
                "How much earned?" → gateway andre.status
                "Stop"           → gateway andre.control {"action":"stop"}
```

## Prerequisites

| Requirement | Why |
|-------------|-----|
| [OpenClaw](https://github.com/openclaw/openclaw) installed | The agent runtime |
| [Ollama](https://ollama.ai) + `phi3:mini` pulled | Deterministic inference |
| ≥5 USDC on Base L2 | Stake/collateral |
| ETH on Base L2 (tiny) | Gas for transactions |

## Install

### 1. Clone and link the extension

```bash
# Clone (or copy) the extension into your OpenClaw workspace
mkdir -p ~/.openclaw/extensions
cp -r providers/openclaw/extensions/andre-provider ~/.openclaw/extensions/
```

### 2. Install dependencies

```bash
cd ~/.openclaw/extensions/andre-provider
npm install
```

### 3. Merge config into openclaw.json

Edit `~/.openclaw/openclaw.json` and add the relevant sections from `providers/openclaw/openclaw.json`. Replace the placeholders:

```json
{
  "plugins": {
    "enabled": true,
    "load": { "paths": ["~/.openclaw/extensions/andre-provider"] },
    "entries": { "andre-provider": { "enabled": true } }
  },
  "skills": {
    "entries": {
      "andre-provider": {
        "enabled": true,
        "apiKey": "0x<YOUR_PRIVATE_KEY>",
        "config": {
          "gatewayUrl":      "http://localhost:3001",
          "rpcUrl":          "https://mainnet.base.org",
          "contractAddress": "0x<DEPLOYED_CONTRACT_ADDRESS>",
          "inferenceBackend": "ollama",
          "autoStart": false
        }
      }
    }
  }
}
```

### 4. Pull the inference model

```bash
ollama pull phi3:mini
```

### 5. Restart OpenClaw

```bash
openclaw restart
# or
openclaw onboard   # if first time
```

## Usage

Just talk to your OpenClaw agent:

```
You: Start earning on ANDRE
Claw: Starting ANDRE provider daemon... Registering node with 5 USDC stake on Base...
      ✅ Node registered. Polling for jobs every 5 seconds.

You: How much have I earned?
Claw: ANDRE Provider Status:
      • Running: ✅
      • Jobs claimed: 47 | Delivered: 47 | Settled: 45
      • Total earned: 0.0225 USDC
      • USDC balance: 5.0225 USDC (5 staked + 0.0225 earned)

You: Stop the ANDRE provider for now
Claw: ANDRE daemon stopped. Your 5 USDC stake remains on-chain.
      To withdraw: "Exit the ANDRE network"
```

## Dev mode (no wallets, no Ollama)

Set `"devMode": true` in the config. The daemon will mock all on-chain interactions and use fake inference outputs. Useful for testing the OpenClaw integration end-to-end.

## Inference backends

| Backend | Determinism | Fisherman mode | Economics |
|---------|-------------|----------------|-----------|
| `ollama` | ✅ Deterministic (temp=0, seed=42) | Hash comparison | Profitable (0.0005 USDC/job, ~0 cost) |
| `openclaw-model` | ❌ Non-deterministic | Semantic LLM judge | ⚠ Uneconomical if model API costs > bounty |

**Recommendation**: Use `ollama` with `phi3:mini`. It's free, fast, and the Fisherman can verify outputs by hash without needing a judge LLM.

## Security notes

- The private key is stored in `openclaw.json` under `skills.entries.andre-provider.apiKey`.
- OpenClaw marks this field as `sensitive` — it won't be logged or displayed.
- The key only needs to hold the 5 USDC stake + a tiny amount of ETH for gas.
- Keep this separate from your main wallet.
- The Fisherman cannot slash you if you run Ollama with the correct parameters (temp=0, seed=42).

## File structure

```
providers/openclaw/
├── README.md                          ← You are here
├── openclaw.json                      ← Example config snippet
├── extensions/
│   └── andre-provider/
│       ├── index.ts                   ← Plugin (service daemon + gateway methods)
│       ├── openclaw.plugin.json       ← Plugin manifest
│       └── package.json
└── skills/
    └── andre-provider/
        └── SKILL.md                   ← Natural language skill instructions
```
