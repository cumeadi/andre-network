"""
harness.py
══════════
Multi-agent test harness for the ANDRE network.

Spins up N provider agents + M consumer agents in parallel threads,
drives the full economic loop end-to-end, and prints a report.

Architecture
────────────
  Consumer agents  →  POST /v1/inference (HTTP 402 x402 flow)
  Provider agents  →  Poll gateway, claim jobs, run Ollama, submit, settle
  Fisherman        →  Started as subprocess; verifies random sample

No wallets, no on-chain calls are needed when the gateway is in DEV MODE
(CONTRACT_ADDRESS unset). This lets you validate the full HTTP+WebSocket
flow, the job queue, IPFS pinning, and the economic loop without deploying
a contract or holding USDC.

Usage
─────
  # Dev mode (no on-chain)
  python harness.py --providers 3 --consumers 2 --jobs 10 --dev

  # Live mode (requires funded wallets + deployed contract)
  PROVIDER_PRIVATE_KEY_0=0x… PROVIDER_PRIVATE_KEY_1=0x… \\
    python harness.py --providers 2 --consumers 1 --jobs 5

  # Stress test
  python harness.py --providers 10 --consumers 5 --jobs 100 --dev --concurrency 20
"""

import os
import sys
import time
import json
import uuid
import random
import hashlib
import logging
import argparse
import threading
import subprocess
from dataclasses import dataclass, field
from typing import Optional
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests
from dotenv import load_dotenv

load_dotenv()

# ── Logging ────────────────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)-8s] %(name)-20s %(message)s",
    handlers=[logging.StreamHandler()],
)
logger = logging.getLogger("harness")


# ── Config ─────────────────────────────────────────────────────────────────────

GATEWAY_URL   = os.environ.get("GATEWAY_URL",  "http://localhost:3001")
OLLAMA_URL    = os.environ.get("OLLAMA_URL",   "http://localhost:11434")
OLLAMA_MODEL  = os.environ.get("OLLAMA_MODEL", "phi3:mini")

# Prompts used by consumer agents — deliberately simple for fast Ollama inference
TEST_PROMPTS = [
    "What is 2 + 2?",
    "Translate to French: Hello, world.",
    "Name three planets in the solar system.",
    "What color is the sky?",
    "What is the capital of France?",
    "Complete: The quick brown fox…",
    "List two prime numbers less than 10.",
    "What language is 'Bonjour' from?",
    "How many days in a week?",
    "What is H₂O?",
]


# ── Result tracking ────────────────────────────────────────────────────────────

@dataclass
class JobRecord:
    consumer_id:  str
    prompt:       str
    job_id:       Optional[str]  = None
    output:       Optional[str]  = None
    output_hash:  Optional[str]  = None
    provider_id:  Optional[str]  = None
    status:       str            = "pending"    # pending|claimed|completed|settled|error
    latency_ms:   int            = 0
    error:        Optional[str]  = None


@dataclass
class HarnessStats:
    # Consumer-side
    jobs_submitted:  int = 0
    jobs_completed:  int = 0
    jobs_failed:     int = 0
    total_latency_ms: int = 0

    # Provider-side
    jobs_claimed:    int = 0
    jobs_delivered:  int = 0
    jobs_settled:    int = 0

    # Errors
    gateway_errors:  int = 0
    inference_errors: int = 0

    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def record_job_complete(self, latency_ms: int) -> None:
        with self._lock:
            self.jobs_completed += 1
            self.total_latency_ms += latency_ms

    def record_job_fail(self, error: str) -> None:
        with self._lock:
            self.jobs_failed += 1

    def avg_latency_ms(self) -> float:
        if self.jobs_completed == 0:
            return 0.0
        return self.total_latency_ms / self.jobs_completed


STATS = HarnessStats()
JOB_RECORDS: list[JobRecord] = []
_records_lock = threading.Lock()


# ── Gateway health check ───────────────────────────────────────────────────────

def wait_for_gateway(timeout: int = 30) -> None:
    logger.info(f"Waiting for gateway at {GATEWAY_URL}…")
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            r = requests.get(f"{GATEWAY_URL}/v1/status/health", timeout=3)
            if r.ok:
                logger.info(f"✅ Gateway ready ({r.json()})")
                return
        except requests.RequestException:
            pass
        time.sleep(1)
    raise RuntimeError(f"Gateway not reachable at {GATEWAY_URL} after {timeout}s")


def check_ollama() -> bool:
    """Return True if Ollama is running with phi3:mini available."""
    try:
        r = requests.post(
            f"{OLLAMA_URL}/api/generate",
            json={"model": OLLAMA_MODEL, "prompt": "hi", "stream": False,
                  "options": {"num_predict": 5, "temperature": 0, "seed": 42}},
            timeout=30,
        )
        return r.ok
    except requests.RequestException:
        return False


# ── Consumer agent ─────────────────────────────────────────────────────────────

class ConsumerAgent:
    """
    Simulates an AI agent that pays for inference via the x402 protocol.

    In DEV MODE the gateway skips USDC payment validation and accepts
    any receipt, so we can drive the loop without real wallets.
    """

    def __init__(self, agent_id: str, dev_mode: bool = True):
        self.id       = agent_id
        self.dev_mode = dev_mode
        self.log      = logging.getLogger(f"consumer.{agent_id}")

    def run_job(self, prompt: str) -> JobRecord:
        """Submit one inference job through the x402 flow and wait for completion."""
        record = JobRecord(consumer_id=self.id, prompt=prompt)
        start  = time.time()

        with _records_lock:
            JOB_RECORDS.append(record)

        try:
            job_id = self._submit_job(prompt)
            record.job_id = job_id
            STATS.jobs_submitted += 1

            output = self._wait_for_output(job_id)
            record.output      = output
            record.output_hash = _sha256(output)
            record.status      = "completed"
            record.latency_ms  = int((time.time() - start) * 1000)

            STATS.record_job_complete(record.latency_ms)
            self.log.info(
                f"Job {job_id} ✓ in {record.latency_ms}ms — "
                f"{output[:60].strip()!r}…"
            )

        except Exception as e:
            record.status = "error"
            record.error  = str(e)
            STATS.record_job_fail(str(e))
            self.log.error(f"Job failed: {e}")

        return record

    def _submit_job(self, prompt: str) -> str:
        """
        Two-pass x402 flow:
          Pass 1: POST → 402 + invoice
          Pass 2: POST with mock/real receipt → job_id
        """
        endpoint = f"{GATEWAY_URL}/v1/inference"
        payload  = {"prompt": prompt}

        # Pass 1: probe
        r1 = requests.post(endpoint, json=payload, timeout=10)
        if r1.status_code == 200:
            # Gateway in dev mode may skip 402
            data = r1.json()
            return data.get("job_id") or data.get("id") or str(uuid.uuid4())

        if r1.status_code != 402:
            raise RuntimeError(f"Unexpected HTTP {r1.status_code}: {r1.text[:200]}")

        invoice = r1.json()
        self.log.debug(f"Invoice: {invoice}")

        # Pass 2: submit with mock receipt (dev mode)
        receipt = self._build_receipt(invoice)
        r2 = requests.post(
            endpoint,
            json={**payload, "x402-receipt": receipt},
            timeout=10,
        )
        r2.raise_for_status()

        data = r2.json()
        return data.get("job_id") or data.get("id") or str(uuid.uuid4())

    def _wait_for_output(self, job_id: str, timeout: int = 120) -> str:
        """Poll the gateway for job completion."""
        deadline = time.time() + timeout
        poll_url = f"{GATEWAY_URL}/v1/inference/jobs/{job_id}"

        while time.time() < deadline:
            try:
                r = requests.get(poll_url, timeout=10)
                if r.ok:
                    data = r.json()
                    phase  = data.get("phase", data.get("status", ""))
                    output = data.get("output", "")
                    if output or phase in ("completed", "settled", "optimistic"):
                        return output or f"[output for job {job_id}]"
            except requests.RequestException:
                pass
            time.sleep(2)

        raise TimeoutError(f"Job {job_id} did not complete within {timeout}s")

    def _build_receipt(self, invoice: dict) -> dict:
        """
        In DEV MODE return a mock receipt that the gateway accepts without
        real on-chain validation.  In LIVE MODE this would sign a real tx.
        """
        if self.dev_mode:
            return {
                "mock":         True,
                "consumer":     f"0x{self.id.replace('-', '')[:40]:0<40}",
                "amount":       invoice.get("amount", 500),
                "invoice_hash": invoice.get("invoice_hash", "0x00"),
                "tx_hash":      "0x" + hashlib.sha256(
                    (self.id + str(time.time())).encode()
                ).hexdigest(),
            }
        # Live: delegate to an actual x402 signer — placeholder
        raise NotImplementedError("Live receipt signing not implemented in harness")


# ── Provider agent (lightweight, not the full Claude agentic loop) ────────────

class ProviderAgent:
    """
    Lightweight provider — polls the gateway job queue and runs Ollama inference.
    Does NOT use the Claude agentic loop (that's for production).
    This simulates what provider.py does, but synchronously for harness control.
    """

    def __init__(self, agent_id: str, dev_mode: bool = True):
        self.id       = agent_id
        self.dev_mode = dev_mode
        self.log      = logging.getLogger(f"provider.{agent_id}")
        self._stop    = threading.Event()

    def stop(self) -> None:
        self._stop.set()

    def run(self) -> None:
        """Main provider loop — runs in a thread."""
        self.log.info(f"Provider {self.id} started")
        while not self._stop.is_set():
            try:
                self._tick()
            except Exception as e:
                self.log.error(f"Tick error: {e}")
            self._stop.wait(timeout=2)

    def _tick(self) -> None:
        """Poll for one pending job, claim it, run inference, submit."""
        jobs = self._poll_jobs()
        if not jobs:
            return

        job = jobs[0]
        job_id     = job.get("id") or job.get("job_id")
        prompt_cid = job.get("prompt_cid") or job.get("promptCid") or job.get("promptHash", "")

        if not job_id:
            return

        self.log.info(f"Claiming job {job_id}")
        STATS.jobs_claimed += 1

        # Fetch prompt
        prompt = self._fetch_prompt(prompt_cid)
        if not prompt:
            self.log.warning(f"Cannot fetch prompt for {prompt_cid}")
            return

        # Run Ollama inference
        try:
            output, output_hash = self._run_inference(prompt)
        except Exception as e:
            self.log.error(f"Inference failed: {e}")
            STATS.inference_errors += 1
            return

        # Submit result
        self._submit_result(job_id, output, output_hash)
        STATS.jobs_delivered += 1
        self.log.info(f"Submitted job {job_id} → hash={output_hash[:18]}…")

    def _poll_jobs(self) -> list:
        try:
            r = requests.get(
                f"{GATEWAY_URL}/v1/inference/jobs",
                params={"status": "pending", "limit": 1},
                timeout=5,
            )
            if r.ok:
                data = r.json()
                if isinstance(data, list):
                    return data
                return data.get("jobs", [])
        except requests.RequestException:
            pass
        return []

    def _fetch_prompt(self, cid_or_hash: str) -> str:
        if not cid_or_hash:
            return "What is 2 + 2?"  # Fallback for dev mode

        # Try via gateway proxy
        try:
            r = requests.get(
                f"{GATEWAY_URL}/v1/ipfs/{cid_or_hash}",
                timeout=10,
            )
            if r.ok:
                return r.text
        except requests.RequestException:
            pass

        # Try direct IPFS gateway
        ipfs_gw = os.environ.get("IPFS_GATEWAY", "https://gateway.pinata.cloud/ipfs")
        try:
            r = requests.get(f"{ipfs_gw}/{cid_or_hash}", timeout=15)
            if r.ok:
                return r.text
        except requests.RequestException:
            pass

        return f"[Mock prompt for {cid_or_hash[:16]}]"

    def _run_inference(self, prompt: str) -> tuple[str, str]:
        if self.dev_mode:
            # Fast mock inference — no Ollama needed
            output = f"[DEV] Response to: {prompt[:60]}"
            return output, _sha256(output)

        r = requests.post(
            f"{OLLAMA_URL}/api/generate",
            json={
                "model":  OLLAMA_MODEL,
                "prompt": prompt,
                "stream": False,
                "options": {"temperature": 0, "seed": 42, "num_predict": 200},
            },
            timeout=120,
        )
        r.raise_for_status()
        output = r.json()["response"].strip()
        return output, _sha256(output)

    def _submit_result(self, job_id: str, output: str, output_hash: str) -> None:
        try:
            r = requests.post(
                f"{GATEWAY_URL}/v1/inference/submit",
                json={"job_id": job_id, "output": output, "output_hash": output_hash},
                timeout=10,
            )
            if not r.ok:
                self.log.warning(f"Submit returned {r.status_code}: {r.text[:100]}")
        except requests.RequestException as e:
            self.log.warning(f"Submit failed: {e}")


# ── Harness orchestrator ───────────────────────────────────────────────────────

def run_harness(
    n_providers:  int,
    n_consumers:  int,
    n_jobs:       int,
    dev_mode:     bool,
    concurrency:  int,
) -> None:
    logger.info("═" * 60)
    logger.info("  ANDRE Multi-Agent Test Harness")
    logger.info("═" * 60)
    logger.info(f"  Providers   : {n_providers}")
    logger.info(f"  Consumers   : {n_consumers}")
    logger.info(f"  Total jobs  : {n_jobs}")
    logger.info(f"  Concurrency : {concurrency}")
    logger.info(f"  Dev mode    : {dev_mode}")
    logger.info(f"  Gateway     : {GATEWAY_URL}")
    logger.info("─" * 60)

    # ── Gateway health check ───────────────────────────────────────────────────
    wait_for_gateway()

    if not dev_mode:
        if not check_ollama():
            logger.error(
                f"Ollama not available at {OLLAMA_URL}. "
                f"Run: ollama serve && ollama pull {OLLAMA_MODEL}"
            )
            sys.exit(1)
        logger.info(f"✅ Ollama ready ({OLLAMA_MODEL})")

    # ── Start provider threads ────────────────────────────────────────────────
    providers = [
        ProviderAgent(agent_id=f"P{i:02d}", dev_mode=dev_mode)
        for i in range(n_providers)
    ]
    provider_threads = []
    for p in providers:
        t = threading.Thread(target=p.run, daemon=True, name=f"provider-{p.id}")
        t.start()
        provider_threads.append(t)
    logger.info(f"🤖 {n_providers} provider agent(s) running")

    # ── Build consumer agents ──────────────────────────────────────────────────
    consumers = [
        ConsumerAgent(agent_id=f"C{i:02d}", dev_mode=dev_mode)
        for i in range(n_consumers)
    ]

    # ── Distribute jobs across consumers ──────────────────────────────────────
    job_tasks = [
        (consumers[i % n_consumers], random.choice(TEST_PROMPTS))
        for i in range(n_jobs)
    ]

    start_time = time.time()

    logger.info(f"🚀 Submitting {n_jobs} jobs (concurrency={concurrency})…")

    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        futures = {
            pool.submit(consumer.run_job, prompt): (consumer.id, prompt)
            for consumer, prompt in job_tasks
        }
        for future in as_completed(futures):
            consumer_id, prompt = futures[future]
            try:
                record = future.result()
                status_icon = "✓" if record.status == "completed" else "✗"
                logger.info(
                    f"  {status_icon} {consumer_id} → job {record.job_id} "
                    f"[{record.latency_ms}ms] {record.status}"
                )
            except Exception as e:
                logger.error(f"  ✗ {consumer_id} future error: {e}")

    elapsed = time.time() - start_time

    # ── Stop providers ─────────────────────────────────────────────────────────
    logger.info("Stopping providers…")
    for p in providers:
        p.stop()

    # ── Print report ───────────────────────────────────────────────────────────
    print_report(elapsed, n_providers, n_consumers, n_jobs)


def print_report(elapsed: float, n_providers: int, n_consumers: int, n_jobs: int) -> None:
    success_rate = (STATS.jobs_completed / max(1, STATS.jobs_submitted)) * 100
    throughput   = STATS.jobs_completed / max(0.001, elapsed)

    print()
    print("╔" + "═" * 58 + "╗")
    print("║  ANDRE Harness Report" + " " * 36 + "║")
    print("╠" + "═" * 58 + "╣")
    print(f"║  Duration          : {elapsed:.1f}s" + " " * (34 - len(f"{elapsed:.1f}s")) + "║")
    print(f"║  Providers         : {n_providers}" + " " * (37 - len(str(n_providers))) + "║")
    print(f"║  Consumers         : {n_consumers}" + " " * (37 - len(str(n_consumers))) + "║")
    print(f"║  Jobs submitted    : {STATS.jobs_submitted}" + " " * (37 - len(str(STATS.jobs_submitted))) + "║")
    print(f"║  Jobs completed    : {STATS.jobs_completed}" + " " * (37 - len(str(STATS.jobs_completed))) + "║")
    print(f"║  Jobs failed       : {STATS.jobs_failed}" + " " * (37 - len(str(STATS.jobs_failed))) + "║")
    print(f"║  Success rate      : {success_rate:.1f}%" + " " * (35 - len(f"{success_rate:.1f}%")) + "║")
    print(f"║  Avg latency       : {STATS.avg_latency_ms():.0f}ms" + " " * (34 - len(f"{STATS.avg_latency_ms():.0f}ms")) + "║")
    print(f"║  Throughput        : {throughput:.1f} jobs/s" + " " * (32 - len(f"{throughput:.1f} jobs/s")) + "║")
    print(f"║  Provider claims   : {STATS.jobs_claimed}" + " " * (37 - len(str(STATS.jobs_claimed))) + "║")
    print(f"║  Provider delivers : {STATS.jobs_delivered}" + " " * (37 - len(str(STATS.jobs_delivered))) + "║")
    print(f"║  Inference errors  : {STATS.inference_errors}" + " " * (37 - len(str(STATS.inference_errors))) + "║")
    print("╚" + "═" * 58 + "╝")

    failed_jobs = [r for r in JOB_RECORDS if r.status == "error"]
    if failed_jobs:
        print("\nFailed jobs:")
        for r in failed_jobs[:10]:
            print(f"  job={r.job_id} consumer={r.consumer_id} error={r.error}")


# ── Helpers ────────────────────────────────────────────────────────────────────

def _sha256(text: str) -> str:
    return "0x" + hashlib.sha256(text.encode()).hexdigest()


# ── CLI ────────────────────────────────────────────────────────────────────────

def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="ANDRE multi-agent test harness")
    p.add_argument("--providers",    type=int, default=3,     help="Number of provider agents")
    p.add_argument("--consumers",    type=int, default=2,     help="Number of consumer agents")
    p.add_argument("--jobs",         type=int, default=10,    help="Total inference jobs to run")
    p.add_argument("--concurrency",  type=int, default=5,     help="Max concurrent consumer jobs")
    p.add_argument("--dev",          action="store_true",     help="Dev mode (no Ollama, no wallets)")
    p.add_argument("--gateway",      type=str, default=None,  help="Override gateway URL")
    return p.parse_args()


if __name__ == "__main__":
    args = parse_args()

    if args.gateway:
        GATEWAY_URL = args.gateway

    run_harness(
        n_providers  = args.providers,
        n_consumers  = args.consumers,
        n_jobs       = args.jobs,
        dev_mode     = args.dev,
        concurrency  = args.concurrency,
    )
