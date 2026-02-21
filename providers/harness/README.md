# ANDRE Multi-Agent Test Harness

Spins up **N provider agents** + **M consumer agents** in parallel threads and drives the full ANDRE economic loop without Android hardware.

## Quick start (dev mode — no wallets, no Ollama)

```bash
# Start the gateway first
cd /path/to/ANDRE
yarn gateway:dev &

# Run the harness
cd providers/harness
pip install -r requirements.txt
python harness.py --providers 3 --consumers 2 --jobs 10 --dev
```

## With real Ollama inference

```bash
# Pull the model
ollama pull phi3:mini

# Run harness with real inference
python harness.py --providers 3 --consumers 2 --jobs 10
```

## Options

| Flag | Default | Description |
|------|---------|-------------|
| `--providers` | 3 | Number of provider agent threads |
| `--consumers` | 2 | Number of consumer agent threads |
| `--jobs` | 10 | Total jobs to submit |
| `--concurrency` | 5 | Max concurrent consumer jobs |
| `--dev` | false | Dev mode: mock inference, no wallets |
| `--gateway` | localhost:3001 | Override gateway URL |

## What it tests

1. **Gateway reachability** — health check before starting
2. **x402 two-pass flow** — probe → 402 invoice → receipt → job_id
3. **Job queue** — EventEmitter bridge between consumers and providers
4. **Provider polling** — claim/complete cycle
5. **Throughput** — jobs/second with N concurrent providers
6. **Latency** — end-to-end ms from submit to output

## Expected output (dev mode, 3 providers, 10 jobs)

```
════════════════════════════════════════════════════════════
  ANDRE Multi-Agent Test Harness
════════════════════════════════════════════════════════════
  Providers   : 3
  Consumers   : 2
  Total jobs  : 10
  Dev mode    : True
...
╔══════════════════════════════════════════════════════════╗
║  ANDRE Harness Report                                    ║
╠══════════════════════════════════════════════════════════╣
║  Duration          : 12.3s                               ║
║  Jobs completed    : 10                                  ║
║  Success rate      : 100.0%                              ║
║  Avg latency       : 1230ms                              ║
║  Throughput        : 0.8 jobs/s                          ║
╚══════════════════════════════════════════════════════════╝
```
