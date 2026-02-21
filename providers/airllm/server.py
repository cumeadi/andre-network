"""
server.py — AirLLM Ollama-compatible HTTP server
═════════════════════════════════════════════════
Wraps AirLLM inference behind the same POST /api/generate API that Ollama
exposes. Any caller that already works with Ollama (Fisherman, OpenClaw,
standalone provider daemon, test harness) can switch to AirLLM by changing
a single URL env var — zero code changes required.

Request schema (matches Ollama):
  POST /api/generate
  {
    "model":  "phi3",           (ignored — uses AIRLLM_MODEL)
    "prompt": "...",
    "stream": false,
    "options": {
      "temperature": 0,         (ignored — always greedy)
      "seed":        42,        (used to set torch seed)
      "num_predict": 200
    }
  }

Response schema (matches Ollama non-streaming):
  {
    "model":    "microsoft/Phi-3-mini-4k-instruct",
    "response": "...",
    "done":     true,
    "eval_duration": 12345678  (nanoseconds)
  }

Additional endpoints:
  GET  /api/tags      → {"models": [{"name": "phi3"}]}  (Ollama model list)
  GET  /health        → {"status": "ok"}
  GET  /api/version   → {"version": "airllm-1.0"}

Run:
  python server.py
  AIRLLM_SERVER_PORT=11435 python server.py
"""

import os
import sys
import json
import time
import logging
import threading
from flask import Flask, request, jsonify, Response

from inference import run_inference, AIRLLM_MODEL, DEV_MODE

# ── Config ─────────────────────────────────────────────────────────────────────

HOST = os.environ.get("AIRLLM_SERVER_HOST", "0.0.0.0")
PORT = int(os.environ.get("AIRLLM_SERVER_PORT", "11435"))

# ── Logging ────────────────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s — %(message)s",
)
logger = logging.getLogger("airllm.server")

# ── Flask app ──────────────────────────────────────────────────────────────────

app = Flask(__name__)

# Inference is not thread-safe (model is a global singleton).
# Use a lock to serialise concurrent requests.
_inference_lock = threading.Lock()


@app.route("/api/generate", methods=["POST"])
def generate():
    """Ollama-compatible inference endpoint."""
    body = request.get_json(force=True, silent=True) or {}

    prompt      = body.get("prompt", "")
    options     = body.get("options", {})
    seed        = options.get("seed", 42)
    num_predict = options.get("num_predict", 200)
    stream      = body.get("stream", False)

    if not prompt:
        return jsonify({"error": "prompt is required"}), 400

    if stream:
        # Streaming not implemented — tell the caller
        return jsonify({"error": "streaming not supported by AirLLM server; set stream=false"}), 400

    logger.info(f"Inference request — prompt={prompt[:60]!r}… num_predict={num_predict}")
    start = time.time()

    # Set seed from request (override module-level default if provided)
    try:
        import torch
        torch.manual_seed(int(seed))
    except Exception:
        pass  # non-fatal — inference.py also sets its own seed

    with _inference_lock:
        result = run_inference(prompt, max_tokens=int(num_predict))

    elapsed_ns = int((time.time() - start) * 1e9)

    logger.info(
        f"Done — {result.duration_ms}ms, hash={result.output_hash[:18]}…"
    )

    return jsonify({
        "model":          AIRLLM_MODEL,
        "response":       result.output,
        "done":           True,
        "eval_duration":  elapsed_ns,
        "output_hash":    result.output_hash,   # bonus field not in Ollama spec
        "backend":        result.backend,
    })


@app.route("/api/tags", methods=["GET"])
def tags():
    """Ollama model list — return our single model."""
    return jsonify({
        "models": [{
            "name":        "phi3",
            "model":       AIRLLM_MODEL,
            "modified_at": "2025-01-01T00:00:00Z",
            "size":        2_300_000_000,
            "details": {
                "family":             "phi3",
                "parameter_size":     "3.8B",
                "quantization_level": os.environ.get("AIRLLM_COMPRESS", "4bit"),
            },
        }]
    })


@app.route("/api/version", methods=["GET"])
def version():
    return jsonify({"version": "airllm-1.0", "model": AIRLLM_MODEL})


@app.route("/health", methods=["GET"])
def health():
    return jsonify({"status": "ok", "dev_mode": DEV_MODE, "model": AIRLLM_MODEL})


@app.errorhandler(Exception)
def handle_error(e):
    logger.exception("Unhandled error")
    return jsonify({"error": str(e)}), 500


# ── Warm-up ────────────────────────────────────────────────────────────────────

def warmup():
    """Load model and run a short inference on startup to prime the cache."""
    logger.info("Warming up AirLLM model (this may take a few minutes on first run)…")
    try:
        r = run_inference("Hello", max_tokens=5)
        logger.info(f"✅ Warm-up complete — backend={r.backend}, {r.duration_ms}ms")
    except Exception as e:
        logger.error(f"Warm-up failed: {e}")
        logger.error("Server will still start but first request will be slow.")


# ── Entry point ────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    logger.info("═" * 56)
    logger.info("  ANDRE AirLLM Server (Ollama-compatible)")
    logger.info("═" * 56)
    logger.info(f"  Model    : {AIRLLM_MODEL}")
    logger.info(f"  Compress : {os.environ.get('AIRLLM_COMPRESS', '4bit')}")
    logger.info(f"  Dev mode : {DEV_MODE}")
    logger.info(f"  Listen   : http://{HOST}:{PORT}")
    logger.info("─" * 56)

    # Warm up in background so server starts accepting connections immediately
    warmup_thread = threading.Thread(target=warmup, daemon=True)
    warmup_thread.start()

    app.run(host=HOST, port=PORT, threaded=False)   # threaded=False: serialise via _inference_lock
