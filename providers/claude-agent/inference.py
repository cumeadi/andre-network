"""
inference.py
════════════
Inference backends shared across ANDRE providers.

Backends:
  - airllm  (DEFAULT): AirLLM layer-by-layer inference — any laptop/desktop,
                        no GPU required. Deterministic via greedy decoding.
                        Start server first: python providers/airllm/server.py
  - ollama:            Ollama server (alternative, also deterministic)
  - claude:            Claude API — non-deterministic, NOT economically viable
                       as a provider. Kept for consumer-side testing only.

Provider role of Claude agents
───────────────────────────────
Claude agents are CONSUMERS of inference (via the MCP tool / SDK), NOT
providers. Running Claude API as inference has inverted economics:
  API cost ($0.001/call) > bounty ($0.0005) → net loss per job.

Use the AirLLM or Ollama backend for actual providing.
"""

import os
import hashlib
import requests
from dataclasses import dataclass


OLLAMA_URL    = os.environ.get("OLLAMA_URL",    "http://localhost:11434")
OLLAMA_MODEL  = os.environ.get("OLLAMA_MODEL",  "phi3:mini")
AIRLLM_URL    = os.environ.get("AIRLLM_URL",    "http://localhost:11435")
AIRLLM_MODEL  = os.environ.get("AIRLLM_MODEL",  "phi3")

# Determinism constants — must match across all providers + Fisherman
INFERENCE_SEED        = 42
INFERENCE_TEMPERATURE = 0.0


@dataclass
class InferenceResult:
    output:     str
    output_hash: str   # "0x" + sha256(output)
    backend:    str
    duration_ms: int


def run_inference(prompt: str, max_tokens: int = 200) -> InferenceResult:
    """
    Run inference using the configured backend.
    Returns the output text and its SHA-256 hash.
    """
    backend = os.environ.get("INFERENCE_BACKEND", "airllm").lower()

    if backend == "claude":
        return _run_claude(prompt, max_tokens)
    if backend == "ollama":
        return _run_ollama(prompt, max_tokens)
    # Default: airllm
    return _run_airllm(prompt, max_tokens)


# ── AirLLM backend (default) ─────────────────────────────────────────────────

def _run_airllm(prompt: str, max_tokens: int) -> InferenceResult:
    """
    Deterministic inference via local AirLLM server (Ollama-compatible API).

    The AirLLM server uses layer-by-layer disk loading — runs large models
    on any hardware with 8 GB RAM + SSD. No GPU required.

    Start the server first:
      cd providers/airllm && python server.py

    Determinism: AirLLM server uses torch.manual_seed(42) + greedy decoding.
    """
    import time
    start = time.time()

    try:
        res = requests.post(
            f"{AIRLLM_URL}/api/generate",
            json={
                "model":  AIRLLM_MODEL,
                "prompt": prompt,
                "stream": False,
                "options": {
                    "temperature": INFERENCE_TEMPERATURE,
                    "seed":        INFERENCE_SEED,
                    "num_predict": max_tokens,
                },
            },
            timeout=300,   # AirLLM can be slow (disk I/O bound)
        )
        res.raise_for_status()
    except requests.ConnectionError:
        raise RuntimeError(
            f"AirLLM server not reachable at {AIRLLM_URL}. "
            f"Run: cd providers/airllm && python server.py"
        )

    data   = res.json()
    output = data["response"].strip()
    # AirLLM server pre-computes the hash; use it if present
    output_hash = data.get("output_hash") or _sha256(output)

    return InferenceResult(
        output=output,
        output_hash=output_hash,
        backend="airllm",
        duration_ms=int((time.time() - start) * 1000),
    )


# ── Ollama backend (alternative) ──────────────────────────────────────────────

def _run_ollama(prompt: str, max_tokens: int) -> InferenceResult:
    """
    Deterministic inference via local Ollama.
    phi3:mini ≈ Phi-3-mini ONNX on Android — validates the same model,
    same economics, without needing physical hardware.

    Run: ollama pull phi3:mini
    """
    import time
    start = time.time()

    try:
        res = requests.post(
            f"{OLLAMA_URL}/api/generate",
            json={
                "model":  OLLAMA_MODEL,
                "prompt": prompt,
                "stream": False,
                "options": {
                    "temperature": INFERENCE_TEMPERATURE,
                    "seed":        INFERENCE_SEED,
                    "num_predict": max_tokens,
                },
            },
            timeout=120,
        )
        res.raise_for_status()
    except requests.ConnectionError:
        raise RuntimeError(
            f"Ollama not reachable at {OLLAMA_URL}. "
            f"Run: ollama serve && ollama pull {OLLAMA_MODEL}"
        )

    output = res.json()["response"].strip()
    return InferenceResult(
        output=output,
        output_hash=_sha256(output),
        backend="ollama",
        duration_ms=int((time.time() - start) * 1000),
    )


# ── Claude backend (non-deterministic, testing only) ─────────────────────────

def _run_claude(prompt: str, max_tokens: int) -> InferenceResult:
    """
    Inference via Claude API.

    ⚠️  Non-deterministic: outputs vary between calls even with same prompt.
       The hash-based Fisherman CANNOT verify these outputs.
       Only use this mode with the semantic Fisherman or for loop testing only.

    Cost: ~$0.001 per call (more than the $0.0005 bounty at current prices).
    This mode is not economically viable as a production provider.
    """
    import time
    import anthropic

    start  = time.time()
    client = anthropic.Anthropic()

    message = client.messages.create(
        model      = os.environ.get("CLAUDE_MODEL", "claude-haiku-4-5"),
        max_tokens = max_tokens,
        messages   = [{"role": "user", "content": prompt}],
    )

    output = message.content[0].text.strip()
    return InferenceResult(
        output=output,
        output_hash=_sha256(output),
        backend="claude",
        duration_ms=int((time.time() - start) * 1000),
    )


def _sha256(text: str) -> str:
    return "0x" + hashlib.sha256(text.encode()).hexdigest()
