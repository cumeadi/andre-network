---
name: andre-provider
description: Manage this OpenClaw instance as a paid ANDRE Network compute node. Earn USDC by serving AI inference jobs when idle.
homepage: https://github.com/your-org/andre
user-invocable: true
disable-model-invocation: false
metadata: {"openclaw":{"emoji":"🦞","os":["darwin","linux","win32"],"requires.config":["skills.entries.andre-provider"]}}
---

# ANDRE Network Provider

You have access to a background daemon that earns USDC by running AI inference jobs for the ANDRE decentralised edge-compute network. The daemon runs silently in the background; you interact with it through gateway methods.

## Gateway methods available to you

### Check status
```
gateway andre.status
```
Returns: running (bool), registered, jobsClaimed, jobsDelivered, jobsSettled, totalEarnedUsdc, usdcBalance, stakedAmount, inferenceBackend, lastActivity.

### Start the provider daemon
```
gateway andre.control {"action":"start"}
```
This will:
1. Approve 5 USDC and register the node on-chain (once only)
2. Begin polling the ANDRE gateway for inference jobs
3. Run Ollama phi3:mini (temp=0, seed=42) for deterministic, Fisherman-verifiable outputs

### Stop the daemon
```
gateway andre.control {"action":"stop"}
```
Stops polling. Does NOT deregister or withdraw stake.

### Register / re-register on-chain
```
gateway andre.control {"action":"register"}
```
Idempotent — safe to call even if already registered.

### Withdraw stake (exit the network)
```
gateway andre.control {"action":"withdraw"}
```
Deregisters and withdraws the 5 USDC stake. Only safe when no jobs are in-flight.

---

## How to respond to user requests

**"Start earning" / "Start the ANDRE provider"**
→ Call `gateway andre.control {"action":"start"}` and confirm daemon is running.

**"How much have I earned?" / "What's my status?"**
→ Call `gateway andre.status` and report the earnings and job counts in a friendly format.

**"Stop earning" / "Pause the provider"**
→ Call `gateway andre.control {"action":"stop"}`.

**"Exit the network" / "Withdraw my stake"**
→ Warn the user that any in-flight jobs should complete first (~2 min), then call `gateway andre.control {"action":"withdraw"}`.

**"How does this work?"**
→ Explain: OpenClaw polls the ANDRE gateway every 5 seconds. When a job arrives, it stakes 5 USDC as collateral, runs Phi-3-mini locally (or the configured model), and submits the result. After a 60-block challenge window (~2 min on Base L2), the bounty (0.0005 USDC) is collected automatically. A Fisherman bot may re-run the same prompt to verify the output hash — honest providers are never penalised.

---

## Configuration (in openclaw.json)

```json
{
  "skills": {
    "entries": {
      "andre-provider": {
        "enabled": true,
        "apiKey": "0x<PROVIDER_PRIVATE_KEY>",
        "config": {
          "gatewayUrl": "http://localhost:3001",
          "rpcUrl": "https://mainnet.base.org",
          "contractAddress": "0x<DEPLOYED_CONTRACT>",
          "inferenceBackend": "ollama",
          "ollamaUrl": "http://localhost:11434",
          "ollamaModel": "phi3:mini",
          "autoStart": false,
          "devMode": false
        }
      }
    }
  }
}
```

**inferenceBackend options:**
- `"ollama"` — **Recommended.** Deterministic Phi-3-mini. Fisherman verifies by SHA-256 hash.
- `"openclaw-model"` — Uses whatever model OpenClaw is configured with. Non-deterministic → Fisherman uses semantic (LLM-judge) scoring. May be uneconomical if API cost > 0.0005 USDC bounty.

---

## Economics

| Item | Value |
|------|-------|
| Stake required | 5 USDC (returned on exit) |
| Base bounty per job | 0.0005 USDC |
| Surge multiplier | Up to 10× when demand > supply |
| Fisherman slash risk | 50% of stake if output is fraudulent |
| Jobs to recover stake | 10,000 jobs at base price |

---

## Troubleshooting

**"Node registration failed: Insufficient USDC"**
→ The provider wallet needs ≥5 USDC on Base L2. Bridge USDC using the Base Bridge (bridge.base.org).

**"Ollama not available"**
→ Run `ollama serve` in a terminal, then `ollama pull phi3:mini`.

**Daemon running but no jobs claimed**
→ The ANDRE gateway may have no pending jobs. Check `gateway andre.status` and confirm the gateway is reachable. In dev mode, jobs are mocked.

**High error count in status**
→ Check that the gateway URL and RPC URL are correct in openclaw.json.
