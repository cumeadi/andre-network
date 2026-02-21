"""
provider.py — ANDRE AirLLM Provider Daemon
═══════════════════════════════════════════
A simple, lean provider daemon. No LLM orchestration overhead.
No Claude API calls. Just a tight poll → claim → infer → submit → settle loop.

Economics per job:
  Bounty received : 0.0005 USDC  (BASE_INFERENCE_PRICE)
  AirLLM cost     : ~$0.000      (local CPU/GPU, no API)
  Gas cost        : ~$0.00001    (Base L2)
  ─────────────────────────────
  Net profit      : ~0.0004 USDC per job

At 1 job/minute (conservative for CPU inference):
  → 0.024 USDC/hour → 0.576 USDC/day → ~$17/month

Stake recovery at base price: 5 USDC ÷ 0.0005 = 10,000 jobs (~7 days at 1/min)

Run:
  pip install -r requirements.txt
  python server.py &               # start AirLLM inference server
  python provider.py               # start provider daemon

Dev mode (no wallet, no on-chain, mock inference):
  DEV_MODE=true python provider.py
"""

import os
import sys
import time
import json
import signal
import logging
import threading
import requests
from pathlib import Path
from dotenv import load_dotenv

# Reuse wallet from claude-agent (don't duplicate)
sys.path.insert(0, str(Path(__file__).parent.parent / "claude-agent"))
from wallet import AndreWallet, CHALLENGE_WINDOW

load_dotenv()

# ── Logging ────────────────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)-8s] %(name)s — %(message)s",
    handlers=[logging.StreamHandler()],
)
logger = logging.getLogger("airllm.provider")

# ── Config ─────────────────────────────────────────────────────────────────────

GATEWAY_URL       = os.environ.get("GATEWAY_URL",   "http://localhost:3001")
AIRLLM_SERVER_URL = os.environ.get("AIRLLM_URL",    "http://localhost:11435")
OLLAMA_MODEL      = os.environ.get("OLLAMA_MODEL",  "phi3")   # model name sent to AirLLM server
POLL_INTERVAL     = int(os.environ.get("POLL_INTERVAL_SEC", "5"))
MAX_TOKENS        = int(os.environ.get("MAX_TOKENS", "200"))
IPFS_GATEWAY      = os.environ.get("IPFS_GATEWAY",  "https://gateway.pinata.cloud/ipfs")
DEV_MODE          = os.environ.get("DEV_MODE", "").lower() == "true"

# ── Shutdown event ─────────────────────────────────────────────────────────────

_shutdown = threading.Event()


# ── Gateway calls ──────────────────────────────────────────────────────────────

def poll_jobs(limit: int = 1) -> list:
    try:
        r = requests.get(
            f"{GATEWAY_URL}/v1/inference/jobs",
            params={"status": "pending", "limit": limit},
            timeout=10,
        )
        r.raise_for_status()
        data = r.json()
        return data if isinstance(data, list) else data.get("jobs", [])
    except requests.RequestException as e:
        logger.debug(f"Poll failed: {e}")
        return []


def fetch_prompt(cid_or_hash: str) -> str:
    if not cid_or_hash:
        return "What is 2 + 2?"

    # Gateway IPFS proxy
    for url in [
        f"{GATEWAY_URL}/v1/ipfs/{cid_or_hash}",
        f"{IPFS_GATEWAY}/{cid_or_hash}",
        f"https://dweb.link/ipfs/{cid_or_hash}",
        f"https://ipfs.io/ipfs/{cid_or_hash}",
    ]:
        try:
            r = requests.get(url, timeout=30)
            if r.ok and r.text.strip():
                return r.text.strip()
        except requests.RequestException:
            continue

    logger.warning(f"Could not fetch prompt for CID {cid_or_hash} — using fallback")
    return f"[prompt {cid_or_hash[:16]}… unavailable]"


def submit_to_gateway(job_id: str, output: str, output_hash: str) -> None:
    try:
        r = requests.post(
            f"{GATEWAY_URL}/v1/inference/submit",
            json={"job_id": job_id, "output": output, "output_hash": output_hash},
            timeout=15,
        )
        if not r.ok:
            logger.warning(f"Gateway submit returned {r.status_code}: {r.text[:100]}")
    except requests.RequestException as e:
        logger.warning(f"Gateway submit failed (non-fatal, proceeding on-chain): {e}")


# ── AirLLM inference (via local server) ───────────────────────────────────────

def run_inference(prompt: str) -> tuple[str, str]:
    """
    Call the local AirLLM server (Ollama-compatible API).
    Returns (output_text, output_hash).
    """
    if DEV_MODE:
        output = f"[DEV] Response: {prompt[:60].strip()}"
        import hashlib
        return output, "0x" + hashlib.sha256(output.encode()).hexdigest()

    r = requests.post(
        f"{AIRLLM_SERVER_URL}/api/generate",
        json={
            "model":  OLLAMA_MODEL,
            "prompt": prompt,
            "stream": False,
            "options": {
                "temperature": 0,
                "seed":        42,
                "num_predict": MAX_TOKENS,
            },
        },
        timeout=300,   # AirLLM can be slow on first request (model loading)
    )
    r.raise_for_status()
    data = r.json()
    output      = data["response"].strip()
    output_hash = data.get("output_hash") or _sha256(output)
    return output, output_hash


def _sha256(text: str) -> str:
    import hashlib
    return "0x" + hashlib.sha256(text.encode()).hexdigest()


# ── Provider stats ─────────────────────────────────────────────────────────────

class Stats:
    def __init__(self):
        self.jobs_claimed    = 0
        self.jobs_delivered  = 0
        self.jobs_settled    = 0
        self.inference_errors = 0
        self.total_earned_usdc = 0.0
        self._start = time.time()

    def print(self):
        elapsed = time.time() - self._start
        rate    = self.jobs_delivered / max(elapsed / 3600, 0.001)
        logger.info(
            f"[Stats] claimed={self.jobs_claimed} delivered={self.jobs_delivered} "
            f"settled={self.jobs_settled} earned=${self.total_earned_usdc:.4f} USDC "
            f"rate={rate:.1f}/hr errors={self.inference_errors}"
        )


stats = Stats()


# ── Main provider loop ─────────────────────────────────────────────────────────

def main_loop(wallet: AndreWallet) -> None:
    logger.info("Starting provider loop…")
    last_stat_print = time.time()

    while not _shutdown.is_set():
        try:
            tick(wallet)
        except Exception as e:
            logger.error(f"Tick error: {e}")

        # Print stats every 60s
        if time.time() - last_stat_print > 60:
            stats.print()
            last_stat_print = time.time()

        _shutdown.wait(timeout=POLL_INTERVAL)


def tick(wallet: AndreWallet) -> None:
    jobs = poll_jobs()
    if not jobs:
        return

    job        = jobs[0]
    job_id     = str(job.get("id") or job.get("job_id") or "")
    prompt_cid = job.get("prompt_cid") or job.get("promptCid") or job.get("promptHash") or ""

    if not job_id:
        return

    logger.info(f"Job {job_id} — claiming…")

    # ── 1. Claim on-chain ─────────────────────────────────────────────────────
    try:
        wallet.claim_job(int(job_id))
        stats.jobs_claimed += 1
    except Exception as e:
        logger.error(f"Claim failed for job {job_id}: {e}")
        return

    # ── 2. Fetch prompt ───────────────────────────────────────────────────────
    prompt = fetch_prompt(prompt_cid)

    # ── 3. Run inference ──────────────────────────────────────────────────────
    try:
        output, output_hash = run_inference(prompt)
        logger.info(f"Job {job_id} — inferred in ~? ms, hash={output_hash[:18]}…")
    except Exception as e:
        stats.inference_errors += 1
        logger.error(f"Inference failed for job {job_id}: {e}")
        return

    # ── 4. Submit to gateway ──────────────────────────────────────────────────
    submit_to_gateway(job_id, output, output_hash)

    # ── 5. Complete on-chain (starts 60-block challenge window) ───────────────
    try:
        wallet.complete_job(int(job_id), output_hash)
        stats.jobs_delivered += 1
        logger.info(f"Job {job_id} ✓ delivered. Challenge window open (~{CHALLENGE_WINDOW}s).")
    except Exception as e:
        logger.error(f"complete_job failed for job {job_id}: {e}")
        return

    # ── 6. Schedule settlement after challenge window ─────────────────────────
    settle_after = (CHALLENGE_WINDOW + 5) * 1  # ~1s per block on Base
    settle_thread = threading.Timer(settle_after, _settle, args=[wallet, int(job_id)])
    settle_thread.daemon = True
    settle_thread.start()


def _settle(wallet: AndreWallet, job_id: int) -> None:
    if _shutdown.is_set():
        return
    try:
        wallet.settle_job(job_id)
        stats.jobs_settled += 1
        stats.total_earned_usdc += 0.0005  # BASE_INFERENCE_PRICE
        logger.info(f"Job {job_id} 💰 settled — earned 0.0005 USDC")
    except Exception as e:
        logger.warning(f"Settle failed for job {job_id}: {e}")


# ── Signal handler ─────────────────────────────────────────────────────────────

def _handle_signal(signum, frame):
    logger.info(f"Signal {signum} — shutting down…")
    _shutdown.set()


# ── Entry point ────────────────────────────────────────────────────────────────

def main() -> None:
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT,  _handle_signal)

    logger.info("═" * 56)
    logger.info("  ANDRE AirLLM Provider Daemon")
    logger.info("═" * 56)
    logger.info(f"  Gateway      : {GATEWAY_URL}")
    logger.info(f"  AirLLM server: {AIRLLM_SERVER_URL}")
    logger.info(f"  Poll interval: {POLL_INTERVAL}s")
    logger.info(f"  Dev mode     : {DEV_MODE}")
    logger.info("─" * 56)

    # Check AirLLM server is up before proceeding
    if not DEV_MODE:
        logger.info("Checking AirLLM server health…")
        for attempt in range(12):   # wait up to 60s (model may still be loading)
            try:
                r = requests.get(f"{AIRLLM_SERVER_URL}/health", timeout=5)
                if r.ok:
                    logger.info(f"✅ AirLLM server ready: {r.json()}")
                    break
            except requests.RequestException:
                pass
            if attempt < 11:
                logger.info(f"  Waiting for AirLLM server… ({attempt+1}/12)")
                time.sleep(5)
        else:
            logger.error(f"AirLLM server not reachable at {AIRLLM_SERVER_URL}.")
            logger.error("Start it first: python server.py")
            sys.exit(1)

    # Initialise wallet + ensure registered
    wallet = AndreWallet.from_env()
    logger.info(f"\n{wallet.get_status().display()}\n")

    try:
        wallet.ensure_registered()
    except RuntimeError as e:
        logger.error(f"Registration failed: {e}")
        sys.exit(1)

    # Run
    try:
        main_loop(wallet)
    finally:
        stats.print()
        logger.info("Provider daemon stopped.")


if __name__ == "__main__":
    main()
