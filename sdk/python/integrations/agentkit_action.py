"""
ANDRE Coinbase AgentKit Action
══════════════════════════════
Registers ANDRE edge inference as a native action in Coinbase's AgentKit.

AgentKit gives Claude agents a self-custodied Base L2 wallet via the
Coinbase Developer Platform (CDP). This means:
  - No private key in your environment
  - CDP manages the key in their HSM
  - The agent can hold, receive, and spend USDC autonomously
  - Built-in Base L2 support (ANDRE's target chain)

This is the production-grade path for Claude agents that need to be
economically autonomous without an operator managing a hot wallet.

Setup:
    pip install cdp-agentkit-core cdp-sdk

    export CDP_API_KEY_NAME="your-key-name"
    export CDP_API_KEY_PRIVATE_KEY="your-private-key"
    export ANDRE_GATEWAY_URL="http://your-gateway:3001"

Usage with Claude + AgentKit:
    from cdp_agentkit_core import CdpAgentkitWrapper
    from andre.integrations.agentkit_action import AndreInferenceAction, get_andre_actions
    from langchain_anthropic import ChatAnthropic

    # Wrap the CDP wallet
    agentkit = CdpAgentkitWrapper()

    # Register ANDRE actions alongside built-in CDP actions
    tools = agentkit.get_tools() + get_andre_actions(agentkit)

    # Give to Claude
    llm   = ChatAnthropic(model="claude-opus-4-5")
    agent = create_react_agent(llm, tools)

    # Now Claude can autonomously purchase and run edge inference
    result = agent.invoke({"messages": [("user", "Run edge inference on: 'Summarize DePIN')]})
"""

import os
import json
import requests
from typing import Optional

# CDP AgentKit is an optional dep
try:
    from cdp_agentkit_core.actions import CdpAction
    from cdp import Wallet
    _CDP_AVAILABLE = True
except ImportError:
    _CDP_AVAILABLE = False
    CdpAction = object  # type: ignore
    Wallet    = object  # type: ignore

GATEWAY_URL = os.environ.get("ANDRE_GATEWAY_URL", "http://localhost:3001")

# ── Action Input Schema (Pydantic) ─────────────────────────────────────────────
try:
    from pydantic import BaseModel, Field

    class AndreInferenceInput(BaseModel):
        prompt:     str = Field(description="The prompt to run on the ANDRE edge network")
        max_tokens: int = Field(default=200, ge=1, le=1000,
                                description="Maximum tokens to generate")

except ImportError:
    AndreInferenceInput = None  # type: ignore


# ── The AgentKit Action ────────────────────────────────────────────────────────

ANDRE_INFERENCE_PROMPT = """
Runs AI inference on the ANDRE decentralised edge network.
Computation is distributed across mobile phones in Lagos, Nairobi, and Accra.
Payment is made automatically in USDC on Base L2 from the agent's CDP wallet.
Returns the model's text output.
"""


def andre_inference_action(wallet: "Wallet", prompt: str, max_tokens: int = 200) -> str:
    """
    AgentKit action: purchase and run edge inference on ANDRE.

    Args:
        wallet:     CDP wallet — used to sign the USDC payment on Base L2
        prompt:     Text prompt to run through Phi-3 on the edge node
        max_tokens: Maximum tokens to generate

    Returns:
        The inference output as a string, or an error message.
    """
    try:
        # Step 1: Probe gateway — receive 402 invoice
        probe = requests.post(
            f"{GATEWAY_URL}/v1/inference",
            json    = {"prompt": prompt, "max_tokens": max_tokens},
            timeout = 10,
        )

        if probe.status_code != 402:
            return f"Unexpected gateway response: {probe.status_code}"

        invoice = probe.json()["invoice"]
        price_wei       = int(invoice["price_wei"])
        contract_addr   = invoice["contract_address"]
        usdc_addr       = invoice["usdc_address"]
        prompt_cid      = invoice["prompt_hash"]

        # Step 2: Pay via CDP wallet using invoke_contract
        # CDP's invoke_contract handles gas estimation and signing internally
        tx = wallet.invoke_contract(
            contract_address = usdc_addr,
            method           = "approve",
            abi              = _USDC_APPROVE_ABI,
            args             = {"spender": contract_addr, "value": str(price_wei * 10)},
        ).wait()

        submit_tx = wallet.invoke_contract(
            contract_address = contract_addr,
            method           = "submitJob",
            abi              = _ANDRE_SUBMIT_ABI,
            args             = {"_promptHash": prompt_cid},
        ).wait()

        tx_hash = submit_tx.transaction.transaction_hash

        # Step 3: Claim with payment receipt
        result = requests.post(
            f"{GATEWAY_URL}/v1/inference",
            json    = {"prompt": prompt, "max_tokens": max_tokens},
            headers = {"X-Payment-Receipt": tx_hash},
            timeout = 90,   # Long-poll while edge node executes
        )

        if result.status_code == 200:
            data = result.json()
            return data.get("output", "No output returned")
        else:
            return f"Inference claim failed: {result.status_code} {result.text}"

    except Exception as e:
        return f"ANDRE action error: {e}"


# ── AgentKit registration ──────────────────────────────────────────────────────

if _CDP_AVAILABLE and AndreInferenceInput:
    class AndreInferenceAction(CdpAction):
        """Coinbase AgentKit action for ANDRE edge inference."""

        name         = "andre_edge_inference"
        description  = ANDRE_INFERENCE_PROMPT
        args_schema  = AndreInferenceInput
        func         = staticmethod(andre_inference_action)


def get_andre_actions(agentkit_wrapper) -> list:
    """
    Returns a list of LangChain-compatible tools wrapping ANDRE actions.
    Pass to create_react_agent() alongside agentkit.get_tools().
    """
    if not _CDP_AVAILABLE:
        raise ImportError(
            "cdp-agentkit-core is required. Run: pip install cdp-agentkit-core cdp-sdk"
        )
    return agentkit_wrapper.get_tools(actions=[AndreInferenceAction])


# ── ABI snippets needed for invoke_contract ───────────────────────────────────

_USDC_APPROVE_ABI = [
    {
        "inputs": [
            {"name": "spender", "type": "address"},
            {"name": "value",   "type": "uint256"},
        ],
        "name":            "approve",
        "outputs":         [{"name": "", "type": "bool"}],
        "stateMutability": "nonpayable",
        "type":            "function",
    }
]

_ANDRE_SUBMIT_ABI = [
    {
        "inputs": [{"name": "_promptHash", "type": "string"}],
        "name":            "submitJob",
        "outputs":         [{"name": "", "type": "uint256"}],
        "stateMutability": "nonpayable",
        "type":            "function",
    }
]
