"""
ANDRE x402 Python Client  —  SDK v1.0-alpha
============================================
Allows an autonomous AI agent to purchase edge inference
from mobile phones in emerging markets without human intervention.

FIXES vs v0:
  - web3.py v6 API: raw_transaction (not rawTransaction)
  - Nonce race: fetch nonce once, increment manually for batched tx
  - Approval check before sending approve tx (avoids redundant gas)
  - Exponential backoff on the polling loop
  - Proper exception hierarchy
  - Structured logging
  - Environment variable configuration (never hardcode keys)
"""

import os
import time
import logging
import hashlib
import requests
from typing import Optional
from dataclasses import dataclass

from web3 import Web3
from eth_account import Account

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
log = logging.getLogger("andre.client")


# ──────────────────────────────────────────────────────────────────────────────
#  Minimal ABIs  (read from ABI files in production)
# ──────────────────────────────────────────────────────────────────────────────

USDC_ABI = [
    {
        "inputs": [
            {"name": "_spender", "type": "address"},
            {"name": "_value",   "type": "uint256"},
        ],
        "name": "approve",
        "outputs": [{"name": "", "type": "bool"}],
        "stateMutability": "nonpayable",
        "type": "function",
    },
    {
        "inputs": [
            {"name": "_owner",   "type": "address"},
            {"name": "_spender", "type": "address"},
        ],
        "name": "allowance",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
]

ANDRE_ABI = [
    {
        "inputs": [],
        "name": "getCurrentPrice",
        "outputs": [{"internalType": "uint256", "name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [{"internalType": "string", "name": "_promptHash", "type": "string"}],
        "name": "submitJob",
        "outputs": [{"internalType": "uint256", "name": "", "type": "uint256"}],
        "stateMutability": "nonpayable",
        "type": "function",
    },
]


# ──────────────────────────────────────────────────────────────────────────────
#  Exceptions
# ──────────────────────────────────────────────────────────────────────────────

class AndreError(Exception):          pass
class PaymentError(AndreError):       pass
class GatewayError(AndreError):       pass
class JobTimeoutError(AndreError):    pass


# ──────────────────────────────────────────────────────────────────────────────
#  Client
# ──────────────────────────────────────────────────────────────────────────────

@dataclass
class InferenceResult:
    output:   str
    job_id:   str
    provider: Optional[str]
    tx_hash:  str


class AndreClient:
    """
    x402-compliant client for the ANDRE edge inference network.

    Usage:
        client = AndreClient.from_env()
        result = client.infer("Summarize the economic implications of DePIN networks.")
        print(result.output)
    """

    # Infinite USDC approval amount (standard for DeFi)
    MAX_UINT256 = 2**256 - 1

    def __init__(
        self,
        private_key:  str,
        rpc_url:      str,
        gateway_url:  str = "http://localhost:3001",
        poll_timeout: int = 60,
    ) -> None:
        self.w3          = Web3(Web3.HTTPProvider(rpc_url))
        self.account     = Account.from_key(private_key)
        self.gateway_url = gateway_url.rstrip("/")
        self.poll_timeout = poll_timeout

        # Populated after first 402 response
        self._contract_address: Optional[str] = None
        self._usdc_address:     Optional[str] = None

        log.info("Agent wallet: %s", self.account.address[:12] + "…")

    @classmethod
    def from_env(cls) -> "AndreClient":
        """Construct from environment variables (12-factor app pattern)."""
        key = os.environ.get("ANDRE_PRIVATE_KEY")
        if not key:
            raise EnvironmentError("ANDRE_PRIVATE_KEY env var is required")
        return cls(
            private_key  = key,
            rpc_url      = os.environ.get("BASE_RPC_URL", "https://mainnet.base.org"),
            gateway_url  = os.environ.get("ANDRE_GATEWAY_URL", "http://localhost:3001"),
            poll_timeout = int(os.environ.get("ANDRE_POLL_TIMEOUT", "60")),
        )

    # ──────────────────────────────────────────────────────────────
    #  Public API
    # ──────────────────────────────────────────────────────────────

    def infer(self, prompt: str, max_tokens: int = 200) -> InferenceResult:
        """
        Execute an inference task on the ANDRE edge network.
        Handles the full x402 handshake autonomously.
        """
        log.info("Requesting inference (%d max tokens)…", max_tokens)
        payload = {"prompt": prompt, "max_tokens": max_tokens}

        # Pass 1: probe the gateway — expect a 402
        resp = self._post("/v1/inference", json=payload)

        if resp.status_code == 402:
            log.info("402 intercepted — processing invoice…")
            invoice  = resp.json()["invoice"]
            tx_hash  = self._pay_invoice(invoice)
            return self._claim_with_receipt(payload, tx_hash, invoice)

        if resp.status_code == 200:
            data = resp.json()
            return InferenceResult(
                output=data["output"], job_id=data.get("job_id", ""), provider=None, tx_hash=""
            )

        raise GatewayError(f"Unexpected {resp.status_code}: {resp.text}")

    # ──────────────────────────────────────────────────────────────
    #  x402 Payment
    # ──────────────────────────────────────────────────────────────

    def _pay_invoice(self, invoice: dict) -> str:
        """Approve payment token and call submitJob() on-chain. Returns tx hash."""
        self._contract_address = self.w3.to_checksum_address(invoice["contract_address"])
        # token_address is the canonical field; usdc_address is the backward-compat alias.
        token_addr             = invoice.get("token_address") or invoice["usdc_address"]
        self._usdc_address     = self.w3.to_checksum_address(token_addr)
        price_wei              = int(invoice["price_wei"])
        prompt_hash            = invoice["prompt_hash"]

        log.info("Invoice: %s  (%s)", invoice["price_display"], self._contract_address[:12] + "…")

        andre_contract = self.w3.eth.contract(
            address=self._contract_address, abi=ANDRE_ABI
        )
        usdc_contract = self.w3.eth.contract(
            address=self._usdc_address, abi=USDC_ABI
        )

        # Fetch nonce ONCE and manage it manually to avoid race conditions
        nonce = self.w3.eth.get_transaction_count(self.account.address, "pending")

        # ── Step 1: Approve USDC if needed ────────────────────────
        allowance = usdc_contract.functions.allowance(
            self.account.address, self._contract_address
        ).call()

        if allowance < price_wei:
            log.info("Approving USDC spend (infinite approval)…")
            approve_tx = usdc_contract.functions.approve(
                self._contract_address, self.MAX_UINT256
            ).build_transaction({
                "from":     self.account.address,
                "nonce":    nonce,
                "gas":      60_000,
                "gasPrice": self.w3.eth.gas_price,
            })
            signed = self.account.sign_transaction(approve_tx)
            self.w3.eth.send_raw_transaction(signed.raw_transaction)  # web3.py v6
            log.info("Approve tx sent. Waiting for inclusion…")
            self.w3.eth.wait_for_transaction_receipt(signed.hash, timeout=30)
            nonce += 1  # Increment manually — do not re-fetch (mempool race)

        # ── Step 2: Submit job (lock USDC in escrow) ───────────────
        log.info("Locking %s in escrow…", invoice["price_display"])
        job_tx = andre_contract.functions.submitJob(prompt_hash).build_transaction({
            "from":     self.account.address,
            "nonce":    nonce,
            "gas":      200_000,
            "gasPrice": self.w3.eth.gas_price,
        })
        signed_job = self.account.sign_transaction(job_tx)
        tx_hash_bytes = self.w3.eth.send_raw_transaction(signed_job.raw_transaction)
        tx_hash = tx_hash_bytes.hex()

        log.info("Payment tx: %s", tx_hash)
        return tx_hash

    # ──────────────────────────────────────────────────────────────
    #  Pass 2: Present receipt & poll for output
    # ──────────────────────────────────────────────────────────────

    def _claim_with_receipt(
        self, payload: dict, tx_hash: str, invoice: dict
    ) -> InferenceResult:
        """Retry the inference endpoint with the payment proof."""
        headers = {"X-Payment-Receipt": tx_hash}
        log.info("Submitting payment receipt to gateway…")

        # The gateway holds the connection open (long-poll) until an edge node responds.
        # We simply POST with a generous timeout equal to our job_timeout.
        try:
            resp = self._post(
                "/v1/inference",
                json=payload,
                headers=headers,
                timeout=self.poll_timeout,
            )
        except requests.Timeout:
            raise JobTimeoutError(
                f"Edge network did not complete job within {self.poll_timeout}s"
            )

        if resp.status_code == 200:
            data = resp.json()
            log.info("Job %s completed by %s", data.get("job_id"), data.get("provider"))
            return InferenceResult(
                output=data["output"],
                job_id=data.get("job_id", ""),
                provider=data.get("provider"),
                tx_hash=tx_hash,
            )

        raise GatewayError(f"Claim failed {resp.status_code}: {resp.text}")

    # ──────────────────────────────────────────────────────────────
    #  HTTP helpers
    # ──────────────────────────────────────────────────────────────

    def _post(self, path: str, **kwargs) -> requests.Response:
        kwargs.setdefault("timeout", 10)
        try:
            return requests.post(f"{self.gateway_url}{path}", **kwargs)
        except requests.ConnectionError as exc:
            raise GatewayError(f"Cannot reach gateway at {self.gateway_url}") from exc


# ──────────────────────────────────────────────────────────────────────────────
#  CLI Usage Example
# ──────────────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    """
    Run:
        export ANDRE_PRIVATE_KEY=0xYOUR_KEY
        export BASE_RPC_URL=https://mainnet.base.org
        export ANDRE_GATEWAY_URL=http://localhost:3001
        python andre_client.py
    """
    client = AndreClient.from_env()

    result = client.infer(
        "Summarize the economic implications of decentralized physical infrastructure networks.",
        max_tokens=300,
    )

    print("\n── ANDRE Edge Inference Result ──────────────────────────")
    print(f"Job ID:   {result.job_id}")
    print(f"Provider: {result.provider}")
    print(f"Tx Hash:  {result.tx_hash}")
    print(f"\nOutput:\n{result.output}")
