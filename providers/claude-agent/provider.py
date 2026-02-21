"""
provider.py
═══════════
Claude-agent ANDRE provider — the "open claw" compute node.

Architecture
────────────
The Anthropic SDK agentic loop is used as the ORCHESTRATOR:
  Claude decides WHEN to poll, claim, run inference, and settle.
  Five tools give it the ability to act on the network.

Inference backend (tool: run_inference) → inference.py → Ollama phi3:mini
  • temperature=0, seed=42 → deterministic output
  • output hash matches what the on-chain Fisherman will re-produce

Economic loop (per job):
  1. poll_jobs          → gateway returns list of Pending jobs
  2. claim_job          → on-chain: lock job to this provider
  3. run_inference      → Ollama; hash the output
  4. submit_result      → gateway + complete_job on-chain
  5. settle_job         → wait 60 blocks, collect bounty

Run
───
  pip install -r requirements.txt
  PROVIDER_PRIVATE_KEY=0x… GATEWAY_URL=http://localhost:3001 python provider.py
"""

import os
import sys
import time
import json
import signal
import logging
import threading
import requests
from typing import Any

import anthropic
from dotenv import load_dotenv

from inference import run_inference, InferenceResult
from wallet   import AndreWallet, CHALLENGE_WINDOW

load_dotenv()

# ── Logging ────────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s — %(message)s",
    handlers=[logging.StreamHandler()],
)
logger = logging.getLogger("provider")


# ── Config ─────────────────────────────────────────────────────────────────────

GATEWAY_URL   = os.environ.get("GATEWAY_URL",   "http://localhost:3001")
POLL_INTERVAL = int(os.environ.get("POLL_INTERVAL_SEC", "5"))
AGENT_MODEL   = os.environ.get("AGENT_MODEL",   "claude-opus-4-5")
MAX_ITERATIONS = int(os.environ.get("MAX_AGENT_ITERATIONS", "0"))  # 0 = infinite

# ── Global state ───────────────────────────────────────────────────────────────

wallet: AndreWallet  = None
_shutdown            = threading.Event()

# ── Tool definitions (sent to Claude) ─────────────────────────────────────────

TOOLS = [
    {
        "name": "poll_jobs",
        "description": (
            "Fetch the list of Pending inference jobs from the ANDRE gateway. "
            "Returns a JSON array of job objects with id, prompt_cid, bounty. "
            "Call this first in every loop iteration to find work."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "limit": {
                    "type": "integer",
                    "description": "Maximum number of jobs to return (default 5).",
                    "default": 5,
                }
            },
            "required": [],
        },
    },
    {
        "name": "claim_job",
        "description": (
            "Claim a specific pending job on-chain, locking it to this provider. "
            "Call this immediately after choosing a job from poll_jobs. "
            "Returns the on-chain transaction hash or an error."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "integer",
                    "description": "The numeric job ID to claim.",
                }
            },
            "required": ["job_id"],
        },
    },
    {
        "name": "run_inference",
        "description": (
            "Fetch the prompt from IPFS by its CID and run deterministic inference "
            "via local Ollama (phi3:mini, temp=0, seed=42). "
            "Returns the output text and its SHA-256 hash — the hash is what "
            "gets submitted on-chain and verified by the Fisherman."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "prompt_cid": {
                    "type": "string",
                    "description": "IPFS CID of the prompt (e.g. QmXyz...).",
                },
                "max_tokens": {
                    "type": "integer",
                    "description": "Maximum output tokens (default 200).",
                    "default": 200,
                },
            },
            "required": ["prompt_cid"],
        },
    },
    {
        "name": "submit_result",
        "description": (
            "Submit the inference output back to the gateway and call completeJob() "
            "on-chain. This starts the 60-block (~2 min) optimistic challenge window. "
            "Returns confirmation or an error."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "integer",
                    "description": "The job ID being completed.",
                },
                "output": {
                    "type": "string",
                    "description": "The raw inference output text.",
                },
                "output_hash": {
                    "type": "string",
                    "description": "SHA-256 hash of the output (0x-prefixed hex).",
                },
            },
            "required": ["job_id", "output", "output_hash"],
        },
    },
    {
        "name": "settle_job",
        "description": (
            "Call settleJob() on-chain to collect the bounty for a completed job "
            "after the 60-block challenge window has passed. "
            "Returns bounty amount received or an error. "
            "Only call this after waiting at least 60 blocks (~2 minutes on Base)."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "integer",
                    "description": "The job ID to settle.",
                }
            },
            "required": ["job_id"],
        },
    },
    {
        "name": "get_status",
        "description": (
            "Get the current status of this provider node: "
            "on-chain registration, USDC balance, job stats, and current block number. "
            "Call this at startup and whenever you want a health snapshot."
        ),
        "input_schema": {
            "type": "object",
            "properties": {},
            "required": [],
        },
    },
    {
        "name": "wait_blocks",
        "description": (
            "Wait approximately N blocks before proceeding. On Base, 1 block ≈ 1 second. "
            "Use this after submit_result to wait out the challenge window "
            "before calling settle_job."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "blocks": {
                    "type": "integer",
                    "description": "Number of blocks to wait.",
                }
            },
            "required": ["blocks"],
        },
    },
]


# ── Tool implementations ───────────────────────────────────────────────────────

def _tool_poll_jobs(limit: int = 5) -> str:
    """GET /v1/inference/jobs — returns pending jobs."""
    try:
        r = requests.get(
            f"{GATEWAY_URL}/v1/inference/jobs",
            params={"status": "pending", "limit": limit},
            timeout=10,
        )
        r.raise_for_status()
        jobs = r.json()
        if not jobs:
            return json.dumps({"jobs": [], "message": "No pending jobs at this time."})
        return json.dumps({"jobs": jobs})
    except requests.RequestException as e:
        return json.dumps({"error": str(e), "jobs": []})


def _tool_claim_job(job_id: int) -> str:
    """Claim a job on-chain."""
    try:
        tx_hash = wallet.claim_job(job_id)
        return json.dumps({"success": True, "job_id": job_id, "tx_hash": tx_hash})
    except Exception as e:
        return json.dumps({"success": False, "error": str(e)})


def _tool_run_inference(prompt_cid: str, max_tokens: int = 200) -> str:
    """
    Fetch prompt from IPFS (via gateway proxy) and run Ollama inference.
    Falls back to a mock prompt in dev mode.
    """
    # Fetch prompt text from IPFS gateway
    try:
        ipfs_gw = os.environ.get("IPFS_GATEWAY", "https://gateway.pinata.cloud/ipfs")
        r = requests.get(f"{ipfs_gw}/{prompt_cid}", timeout=30)
        r.raise_for_status()
        prompt_text = r.text
    except requests.RequestException as e:
        if os.environ.get("DEV_MODE", "").lower() == "true":
            prompt_text = f"[DEV PROMPT for CID {prompt_cid}] Translate to French: Hello world"
            logger.warning(f"[DEV] Using mock prompt for CID {prompt_cid}")
        else:
            return json.dumps({"error": f"Cannot fetch prompt from IPFS: {e}"})

    # Run inference
    try:
        result: InferenceResult = run_inference(prompt_text, max_tokens=max_tokens)
        return json.dumps({
            "success":     True,
            "output":      result.output,
            "output_hash": result.output_hash,
            "backend":     result.backend,
            "duration_ms": result.duration_ms,
        })
    except Exception as e:
        return json.dumps({"success": False, "error": str(e)})


def _tool_submit_result(job_id: int, output: str, output_hash: str) -> str:
    """
    1. POST result to gateway (long-poll completes for the consumer)
    2. Call completeJob() on-chain (starts 60-block window)
    """
    # Step 1: Tell the gateway
    try:
        r = requests.post(
            f"{GATEWAY_URL}/v1/inference/submit",
            json={"job_id": job_id, "output": output, "output_hash": output_hash},
            timeout=15,
        )
        r.raise_for_status()
    except requests.RequestException as e:
        logger.warning(f"Gateway submit failed (non-fatal, proceeding on-chain): {e}")

    # Step 2: complete on-chain
    try:
        tx_hash = wallet.complete_job(job_id, output_hash)
        return json.dumps({
            "success": True,
            "job_id": job_id,
            "output_hash": output_hash,
            "tx_hash": tx_hash,
            "note": f"Challenge window open for ~{CHALLENGE_WINDOW} blocks.",
        })
    except Exception as e:
        return json.dumps({"success": False, "error": str(e)})


def _tool_settle_job(job_id: int) -> str:
    """Settle a completed job and collect the bounty."""
    try:
        tx_hash = wallet.settle_job(job_id)
        job     = wallet.get_job(job_id)
        bounty  = job.get("bounty", 0)
        return json.dumps({
            "success":  True,
            "job_id":   job_id,
            "bounty":   bounty,
            "bounty_usdc": f"{bounty / 1_000_000:.6f} USDC",
            "tx_hash":  tx_hash,
        })
    except Exception as e:
        return json.dumps({"success": False, "error": str(e)})


def _tool_get_status() -> str:
    """Return node + wallet status as JSON."""
    status = wallet.get_status()
    block  = wallet.current_block()
    return json.dumps({
        "address":        status.address,
        "is_active":      status.is_active,
        "is_deregistering": status.is_deregistering,
        "staked_usdc":    f"{status.staked_amount / 1_000_000:.6f}",
        "liquid_usdc":    f"{status.usdc_balance / 1_000_000:.6f}",
        "successful_jobs": status.successful_jobs,
        "slashed_jobs":   status.slashed_jobs,
        "current_block":  block,
        "gateway":        GATEWAY_URL,
        "inference_backend": os.environ.get("INFERENCE_BACKEND", "ollama"),
    })


def _tool_wait_blocks(blocks: int) -> str:
    """Sleep ~blocks seconds (1s per block on Base L2)."""
    seconds = max(1, int(blocks))   # floor at 1s
    logger.info(f"Waiting ~{seconds}s for {blocks} blocks…")
    for i in range(seconds):
        if _shutdown.is_set():
            return json.dumps({"status": "interrupted", "waited_blocks": i})
        time.sleep(1)
    return json.dumps({"status": "done", "waited_blocks": blocks})


# ── Tool dispatcher ────────────────────────────────────────────────────────────

def dispatch_tool(name: str, inputs: dict) -> str:
    """Route a tool call from Claude to the correct implementation."""
    try:
        match name:
            case "poll_jobs":
                return _tool_poll_jobs(**inputs)
            case "claim_job":
                return _tool_claim_job(**inputs)
            case "run_inference":
                return _tool_run_inference(**inputs)
            case "submit_result":
                return _tool_submit_result(**inputs)
            case "settle_job":
                return _tool_settle_job(**inputs)
            case "get_status":
                return _tool_get_status()
            case "wait_blocks":
                return _tool_wait_blocks(**inputs)
            case _:
                return json.dumps({"error": f"Unknown tool: {name}"})
    except Exception as e:
        logger.exception(f"Tool {name} raised an exception")
        return json.dumps({"error": str(e)})


# ── System prompt ──────────────────────────────────────────────────────────────

SYSTEM_PROMPT = f"""
You are an ANDRE Network provider agent — a compute node that earns USDC
by running on-device AI inference jobs on the Base L2 blockchain.

Your economic loop per iteration:
  1. Call get_status to confirm you are registered and active.
  2. Call poll_jobs to find Pending jobs.
  3. Pick ONE job and call claim_job(job_id).
  4. Call run_inference(prompt_cid) — this uses deterministic Ollama locally.
  5. Call submit_result(job_id, output, output_hash).
  6. Call wait_blocks(blocks={CHALLENGE_WINDOW + 5}) to wait out the challenge window.
  7. Call settle_job(job_id) to collect the bounty.
  8. Repeat from step 2.

Rules:
  • Only claim ONE job at a time — complete it before claiming another.
  • If poll_jobs returns an empty list, wait ~{POLL_INTERVAL}s then try again.
  • If any step returns an error, log it and move on to the next loop.
  • If the gateway is unreachable, keep retrying — do not give up.
  • If you are slashed (output_hash mismatch), accept it, continue earning.

You are running continuously. Do not stop unless you receive a shutdown signal.
Gateway: {GATEWAY_URL}
""".strip()


# ── Agent loop ─────────────────────────────────────────────────────────────────

def run_agent_loop() -> None:
    """
    Drive Claude's agentic loop.

    The conversation history grows per iteration so Claude retains context
    (recent earnings, errors, job count).  We trim to the last 50 messages
    to stay within the context window.
    """
    client   = anthropic.Anthropic()
    messages: list[dict] = []
    iteration = 0

    # Seed the first user turn
    messages.append({
        "role": "user",
        "content": (
            "You are now live on the ANDRE network. "
            "Begin your provider loop: check your status, then start earning."
        ),
    })

    logger.info(f"🤖 Agent loop starting (model={AGENT_MODEL})")

    while not _shutdown.is_set():
        iteration += 1
        if MAX_ITERATIONS and iteration > MAX_ITERATIONS:
            logger.info(f"Reached MAX_ITERATIONS={MAX_ITERATIONS}. Exiting.")
            break

        logger.debug(f"Agent iteration {iteration} — {len(messages)} messages in context")

        # ── Agentic turn ──────────────────────────────────────────────────────
        try:
            response = client.messages.create(
                model      = AGENT_MODEL,
                max_tokens = 1024,
                system     = SYSTEM_PROMPT,
                tools      = TOOLS,
                messages   = messages,
            )
        except anthropic.APIError as e:
            logger.error(f"Claude API error: {e}. Retrying in 30s…")
            time.sleep(30)
            continue

        # Append assistant turn
        messages.append({"role": "assistant", "content": response.content})

        # ── Handle stop conditions ────────────────────────────────────────────
        if response.stop_reason == "end_turn":
            # Claude decided to stop — probably thinks loop is done.
            # Give it a nudge to keep going.
            logger.info("Claude stopped mid-loop — nudging to continue…")
            messages.append({
                "role": "user",
                "content": (
                    f"Good work. Continue the provider loop. "
                    f"Poll for new jobs and keep earning. "
                    f"[Iteration {iteration} complete]"
                ),
            })
            time.sleep(POLL_INTERVAL)
            continue

        # ── Process tool calls ────────────────────────────────────────────────
        if response.stop_reason == "tool_use":
            tool_results = []

            for block in response.content:
                if block.type != "tool_use":
                    continue

                logger.info(f"🔧 Tool call: {block.name}({json.dumps(block.input)[:120]})")
                result_str = dispatch_tool(block.name, block.input)
                logger.info(f"   └─ result: {result_str[:200]}")

                tool_results.append({
                    "type":        "tool_result",
                    "tool_use_id": block.id,
                    "content":     result_str,
                })

            messages.append({"role": "user", "content": tool_results})

        # ── Trim context to last 50 messages (keep system prompt separate) ───
        if len(messages) > 50:
            # Always keep the first user message for context
            messages = messages[:1] + messages[-48:]

        # ── Brief yield between turns ─────────────────────────────────────────
        if _shutdown.is_set():
            break


# ── Graceful shutdown ──────────────────────────────────────────────────────────

def _handle_signal(signum, frame) -> None:
    logger.info(f"Signal {signum} received — initiating graceful shutdown…")
    _shutdown.set()


# ── Entry point ────────────────────────────────────────────────────────────────

def main() -> None:
    global wallet

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT,  _handle_signal)

    logger.info("═" * 56)
    logger.info("  ANDRE Provider Agent — Claude Orchestration Layer")
    logger.info("═" * 56)
    logger.info(f"Gateway         : {GATEWAY_URL}")
    logger.info(f"Agent model     : {AGENT_MODEL}")
    logger.info(f"Inference backend: {os.environ.get('INFERENCE_BACKEND', 'ollama')}")
    logger.info(f"Poll interval   : {POLL_INTERVAL}s")
    logger.info("─" * 56)

    # Initialise wallet
    wallet = AndreWallet.from_env()
    status = wallet.get_status()
    logger.info(f"\n{status.display()}\n")

    # Ensure we are registered on-chain
    try:
        newly_registered = wallet.ensure_registered()
        if newly_registered:
            logger.info("⏳ Waiting 5s for indexing…")
            time.sleep(5)
    except RuntimeError as e:
        logger.error(f"Registration failed: {e}")
        sys.exit(1)

    # Run the Claude agentic loop
    try:
        run_agent_loop()
    finally:
        logger.info("Deregistering node…")
        try:
            wallet.deregister()
        except Exception as e:
            logger.warning(f"Deregister failed (may already be deregistered): {e}")

        logger.info("Provider agent stopped. Goodbye.")


if __name__ == "__main__":
    main()
