"""
inference.py — AirLLM inference engine
═══════════════════════════════════════
Runs Phi-3-mini (or any HuggingFace model) on consumer hardware via
AirLLM's layer-by-layer disk loading strategy.

Hardware requirements
─────────────────────
  • 8 GB RAM minimum (16 GB recommended)
  • SSD (NVMe preferred — inference is disk I/O bound)
  • No GPU required (CPU inference supported)
  • Disk space: ~2 GB for Phi-3-mini-4k (4-bit quantized)

Determinism
───────────
  • torch.manual_seed(42) before every generate() call
  • do_sample=False (greedy decoding — always picks highest-probability token)
  • Greedy decoding is mathematically deterministic on the same hardware
  • Cross-hardware variance is possible (float32 ops may differ); the
    Fisherman uses VERIFICATION_MODE=auto (hash first, semantic fallback)

Usage
─────
  python inference.py                  # self-test: prints two identical hashes
  AIRLLM_MODEL=microsoft/Phi-3-mini-4k-instruct python inference.py
"""

import os
import sys
import time
import hashlib
import logging
from dataclasses import dataclass

logger = logging.getLogger(__name__)

# ── Config ─────────────────────────────────────────────────────────────────────

AIRLLM_MODEL     = os.environ.get("AIRLLM_MODEL",    "microsoft/Phi-3-mini-4k-instruct")
AIRLLM_CACHE_DIR = os.environ.get("AIRLLM_CACHE_DIR", os.path.expanduser("~/.airllm_models"))
AIRLLM_COMPRESS  = os.environ.get("AIRLLM_COMPRESS",  "4bit")   # "4bit" | "8bit" | ""
INFERENCE_SEED   = 42
MAX_NEW_TOKENS   = int(os.environ.get("MAX_NEW_TOKENS", "200"))
DEV_MODE         = os.environ.get("DEV_MODE", "").lower() == "true"

# ── Data classes ───────────────────────────────────────────────────────────────

@dataclass
class InferenceResult:
    output:      str
    output_hash: str   # "0x" + sha256(output.encode())
    backend:     str   # "airllm" | "dev"
    duration_ms: int
    model:       str


# ── Singleton model (loaded once, reused across requests) ──────────────────────

_model = None

def _get_model():
    """Lazy-load the AirLLM model. Thread-safe for single-threaded server use."""
    global _model
    if _model is not None:
        return _model

    logger.info(f"Loading AirLLM model: {AIRLLM_MODEL}")
    logger.info(f"Cache dir: {AIRLLM_CACHE_DIR}")
    logger.info(f"Compression: {AIRLLM_COMPRESS or 'none'}")
    logger.info("This may take several minutes on first run (model sharding)…")

    try:
        from airllm import AutoModel
    except ImportError:
        raise RuntimeError(
            "AirLLM not installed. Run: pip install airllm"
        )

    kwargs = dict(
        layer_shards_saving_path=AIRLLM_CACHE_DIR,
        profiling_mode=False,
    )
    if AIRLLM_COMPRESS:
        kwargs["compression"] = AIRLLM_COMPRESS

    _model = AutoModel.from_pretrained(AIRLLM_MODEL, **kwargs)
    logger.info(f"✅ Model loaded: {AIRLLM_MODEL}")
    return _model


# ── Main inference function ────────────────────────────────────────────────────

def run_inference(prompt: str, max_tokens: int = MAX_NEW_TOKENS) -> InferenceResult:
    """
    Run deterministic inference with AirLLM.

    Determinism contract:
      torch.manual_seed(42) + do_sample=False (greedy decoding)
      → same prompt + same model weights = same output on same hardware.
    """
    start = time.time()

    if DEV_MODE:
        output = f"[DEV] Response to: {prompt[:80].strip()}"
        return InferenceResult(
            output=output,
            output_hash=_sha256(output),
            backend="dev",
            duration_ms=50,
            model=AIRLLM_MODEL,
        )

    try:
        import torch
        model = _get_model()
    except Exception as e:
        raise RuntimeError(f"AirLLM model load failed: {e}") from e

    # Tokenise
    input_tokens = model.tokenizer(
        [prompt],
        return_tensors="pt",
        padding=False,
        return_attention_mask=False,
        truncation=True,
        max_length=2048,
    )

    input_ids = input_tokens["input_ids"]

    # Determinism: fix seed + greedy decoding
    torch.manual_seed(INFERENCE_SEED)

    generate_kwargs = dict(
        max_new_tokens=max_tokens,
        do_sample=False,       # Greedy — deterministic
        use_cache=True,
        return_dict_in_generate=True,
    )

    # Move to GPU if available, else CPU
    if torch.cuda.is_available():
        input_ids = input_ids.cuda()

    with torch.no_grad():
        output_ids = model.generate(input_ids, **generate_kwargs)

    # Decode — strip the input tokens from the output
    generated = output_ids.sequences[0][input_ids.shape[-1]:]
    output_text = model.tokenizer.decode(generated, skip_special_tokens=True).strip()

    return InferenceResult(
        output=output_text,
        output_hash=_sha256(output_text),
        backend="airllm",
        duration_ms=int((time.time() - start) * 1000),
        model=AIRLLM_MODEL,
    )


# ── Helpers ────────────────────────────────────────────────────────────────────

def _sha256(text: str) -> str:
    return "0x" + hashlib.sha256(text.encode()).hexdigest()


# ── Self-test ──────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO,
                        format="%(asctime)s [%(levelname)s] %(message)s")

    TEST_PROMPT = "What is the capital of France? Answer in one word."

    print("=" * 60)
    print("AirLLM Inference Self-Test")
    print(f"Model     : {AIRLLM_MODEL}")
    print(f"Dev mode  : {DEV_MODE}")
    print(f"Compress  : {AIRLLM_COMPRESS or 'none'}")
    print("=" * 60)

    print("\nRun 1…")
    r1 = run_inference(TEST_PROMPT, max_tokens=10)
    print(f"  Output : {r1.output!r}")
    print(f"  Hash   : {r1.output_hash}")
    print(f"  Time   : {r1.duration_ms}ms")

    print("\nRun 2 (same prompt — must produce identical hash)…")
    r2 = run_inference(TEST_PROMPT, max_tokens=10)
    print(f"  Output : {r2.output!r}")
    print(f"  Hash   : {r2.output_hash}")

    if r1.output_hash == r2.output_hash:
        print("\n✅ DETERMINISM OK — hashes match")
    else:
        print("\n⚠️  DETERMINISM WARNING — hashes differ")
        print("   Fisherman will use semantic fallback for this hardware.")
        sys.exit(1)
