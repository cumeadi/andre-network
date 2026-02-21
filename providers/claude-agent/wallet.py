"""
wallet.py
═════════
On-chain wallet for the ANDRE provider agent.

Responsibilities
  • Approve payment token + registerNode() on first run
  • Claim, complete, and settle jobs via the contract
  • Deregister + withdrawStake() on graceful shutdown

All amounts are in token micro-units (6 decimals — same for USDC and USDT0).
  STAKE_REQUIRED = 5_000_000  →  5.00 tokens
  BASE_PRICE     =       500  →  0.0005 tokens

Payment token is configured via PAYMENT_TOKEN_ADDRESS env var (USDC_ADDRESS is accepted as alias).
"""

import os
import json
import time
import logging
from pathlib import Path
from dataclasses import dataclass
from typing import Optional

from web3 import Web3
from web3.middleware import ExtraDataToPOAMiddleware
from eth_account import Account

logger = logging.getLogger(__name__)

# ── Constants (must match the Solidity contract) ───────────────────────────────

STAKE_REQUIRED   = 5_000_000    # 5 USDC (6 decimals)
CHALLENGE_WINDOW = 60           # blocks (~2 min on Base)

# ── Minimal ABIs ──────────────────────────────────────────────────────────────

TOKEN_ABI = [  # Generic ERC-20 ABI — works for USDC, USDT0, or any 6-decimal stablecoin
    {
        "name": "approve",
        "type": "function",
        "inputs": [
            {"name": "spender", "type": "address"},
            {"name": "amount",  "type": "uint256"},
        ],
        "outputs": [{"name": "", "type": "bool"}],
        "stateMutability": "nonpayable",
    },
    {
        "name": "balanceOf",
        "type": "function",
        "inputs": [{"name": "account", "type": "address"}],
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
    },
    {
        "name": "allowance",
        "type": "function",
        "inputs": [
            {"name": "owner",   "type": "address"},
            {"name": "spender", "type": "address"},
        ],
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
    },
]

ANDRE_ABI = [
    # ── Registration ──────────────────────────────────────────────────
    {
        "name": "registerNode",
        "type": "function",
        "inputs": [],
        "outputs": [],
        "stateMutability": "nonpayable",
    },
    {
        "name": "deregisterNode",
        "type": "function",
        "inputs": [],
        "outputs": [],
        "stateMutability": "nonpayable",
    },
    {
        "name": "withdrawStake",
        "type": "function",
        "inputs": [],
        "outputs": [],
        "stateMutability": "nonpayable",
    },
    # ── Job lifecycle ────────────────────────────────────────────────
    {
        "name": "claimJob",
        "type": "function",
        "inputs": [{"name": "_jobId", "type": "uint256"}],
        "outputs": [],
        "stateMutability": "nonpayable",
    },
    {
        "name": "completeJob",
        "type": "function",
        "inputs": [
            {"name": "_jobId",     "type": "uint256"},
            {"name": "_outputHash","type": "string"},
        ],
        "outputs": [],
        "stateMutability": "nonpayable",
    },
    {
        "name": "settleJob",
        "type": "function",
        "inputs": [{"name": "_jobId", "type": "uint256"}],
        "outputs": [],
        "stateMutability": "nonpayable",
    },
    # ── View helpers ─────────────────────────────────────────────────
    {
        "name": "getNode",
        "type": "function",
        "inputs": [{"name": "_provider", "type": "address"}],
        "outputs": [
            {
                "components": [
                    {"name": "stakedAmount",   "type": "uint256"},
                    {"name": "isActive",       "type": "bool"},
                    {"name": "isDeregistering","type": "bool"},
                    {"name": "successfulJobs", "type": "uint256"},
                    {"name": "slashedJobs",    "type": "uint256"},
                ],
                "name": "",
                "type": "tuple",
            }
        ],
        "stateMutability": "view",
    },
    {
        "name": "getJob",
        "type": "function",
        "inputs": [{"name": "_jobId", "type": "uint256"}],
        "outputs": [
            {
                "components": [
                    {"name": "id",             "type": "uint256"},
                    {"name": "consumer",       "type": "address"},
                    {"name": "provider",       "type": "address"},
                    {"name": "promptHash",     "type": "string"},
                    {"name": "outputHash",     "type": "string"},
                    {"name": "bounty",         "type": "uint256"},
                    {"name": "executionBlock", "type": "uint256"},
                    {"name": "status",         "type": "uint8"},
                ],
                "name": "",
                "type": "tuple",
            }
        ],
        "stateMutability": "view",
    },
    {
        "name": "getCurrentPrice",
        "type": "function",
        "inputs": [],
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
    },
    {
        "name": "activeNodesCount",
        "type": "function",
        "inputs": [],
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
    },
]


# ── Data classes ──────────────────────────────────────────────────────────────

@dataclass
class NodeStatus:
    address:       str
    is_active:     bool
    is_deregistering: bool
    staked_amount: int          # USDC micro-units
    successful_jobs: int
    slashed_jobs:    int
    usdc_balance:    int        # payment token micro-units (liquid)

    def display(self) -> str:
        usdc = lambda x: f"{x / 1_000_000:.6f} USDC"
        return (
            f"Address        : {self.address}\n"
            f"Active         : {self.is_active}\n"
            f"Deregistering  : {self.is_deregistering}\n"
            f"Staked         : {usdc(self.staked_amount)}\n"
            f"Liquid balance : {usdc(self.usdc_balance)}\n"
            f"Successful jobs: {self.successful_jobs}\n"
            f"Slashed jobs   : {self.slashed_jobs}"
        )


# ── Main class ────────────────────────────────────────────────────────────────

class AndreWallet:
    """
    Thin on-chain interface for a provider agent.

    Usage
    ─────
        wallet = AndreWallet.from_env()
        wallet.ensure_registered()          # idempotent — stakes once
        wallet.claim_job(job_id)
        wallet.complete_job(job_id, output_hash)
        # … wait CHALLENGE_WINDOW blocks …
        wallet.settle_job(job_id)           # collect bounty
    """

    def __init__(
        self,
        rpc_url:          str,
        private_key:      str,
        contract_address: str,
        token_address:    str,   # ERC-20 payment token (USDC, USDT0, etc.)
        dev_mode:         bool = False,
    ):
        self.dev_mode = dev_mode

        if dev_mode:
            logger.warning("💡 Wallet running in DEV MODE — no real transactions")
            self.address = "0xDEV_" + "0" * 36
            self._w3    = None
            self._andre = None
            self._token  = None
            return

        self._w3 = Web3(Web3.HTTPProvider(rpc_url, request_kwargs={"timeout": 30}))
        # OP-Stack chains include extra block fields; inject the middleware
        self._w3.middleware_onion.inject(ExtraDataToPOAMiddleware, layer=0)

        if not self._w3.is_connected():
            raise RuntimeError(f"Cannot connect to RPC: {rpc_url}")

        self._account = Account.from_key(private_key)
        self.address  = self._account.address
        logger.info(f"Wallet loaded: {self.address}")

        self._andre = self._w3.eth.contract(
            address=Web3.to_checksum_address(contract_address),
            abi=ANDRE_ABI,
        )
        self._token = self._w3.eth.contract(
            address=Web3.to_checksum_address(token_address),
            abi=TOKEN_ABI,
        )

    # ── Factory ───────────────────────────────────────────────────────────────

    @classmethod
    def from_env(cls) -> "AndreWallet":
        contract_address = os.environ.get("CONTRACT_ADDRESS", "")
        dev_mode = not contract_address or os.environ.get("DEV_MODE", "").lower() == "true"

        # PAYMENT_TOKEN_ADDRESS is the canonical env var.
        # USDC_ADDRESS is accepted as a backward-compatible alias.
        token_address = (
            os.environ.get("PAYMENT_TOKEN_ADDRESS")
            or os.environ.get("USDC_ADDRESS")
            or "0x036CbD53842c5426634e7929541eC2318f3dCF7e"  # Base Sepolia USDC default
        )

        return cls(
            rpc_url=os.environ.get("RPC_URL", "http://localhost:8545"),
            private_key=os.environ.get("PROVIDER_PRIVATE_KEY", "0x" + "aa" * 32),
            contract_address=contract_address or "0x" + "00" * 20,
            token_address=token_address,
            dev_mode=dev_mode,
        )

    # ── Status ────────────────────────────────────────────────────────────────

    def get_status(self) -> NodeStatus:
        if self.dev_mode:
            return NodeStatus(
                address=self.address,
                is_active=True,
                is_deregistering=False,
                staked_amount=STAKE_REQUIRED,
                successful_jobs=0,
                slashed_jobs=0,
                usdc_balance=10_000_000,
            )

        node         = self._andre.functions.getNode(self.address).call()
        usdc_balance = self._token.functions.balanceOf(self.address).call()

        return NodeStatus(
            address=self.address,
            is_active=node[1],
            is_deregistering=node[2],
            staked_amount=node[0],
            successful_jobs=node[3],
            slashed_jobs=node[4],
            usdc_balance=usdc_balance,
        )

    # ── Registration ──────────────────────────────────────────────────────────

    def ensure_registered(self) -> bool:
        """
        Idempotent: approves USDC and calls registerNode() only if not already active.
        Returns True if newly registered, False if already active.
        """
        if self.dev_mode:
            logger.info("[DEV] Node registration skipped (dev mode)")
            return False

        node = self._andre.functions.getNode(self.address).call()
        if node[1]:  # isActive
            logger.info("Node already registered and active")
            return False

        # Check balance
        balance = self._token.functions.balanceOf(self.address).call()
        if balance < STAKE_REQUIRED:
            raise RuntimeError(
                f"Insufficient USDC: need {STAKE_REQUIRED / 1e6:.2f} USDC, "
                f"have {balance / 1e6:.2f} USDC"
            )

        # Approve if allowance is insufficient
        allowance = self._token.functions.allowance(
            self.address, self._andre.address
        ).call()
        if allowance < STAKE_REQUIRED:
            logger.info(f"Approving {STAKE_REQUIRED / 1e6:.2f} USDC for staking…")
            self._send(self._token.functions.approve(
                self._andre.address, STAKE_REQUIRED
            ))

        # Register
        logger.info(f"Registering node with {STAKE_REQUIRED / 1e6:.2f} USDC stake…")
        self._send(self._andre.functions.registerNode())
        logger.info("✅ Node registered on-chain")
        return True

    def deregister(self) -> None:
        if self.dev_mode:
            logger.info("[DEV] Deregister skipped")
            return
        logger.info("Deregistering node (warm shutdown)…")
        self._send(self._andre.functions.deregisterNode())

    def withdraw_stake(self) -> None:
        if self.dev_mode:
            logger.info("[DEV] Withdraw skipped")
            return
        logger.info("Withdrawing stake…")
        self._send(self._andre.functions.withdrawStake())
        logger.info("✅ Stake withdrawn")

    # ── Job lifecycle ─────────────────────────────────────────────────────────

    def claim_job(self, job_id: int) -> str:
        """Claim a pending job. Returns tx hash."""
        if self.dev_mode:
            logger.info(f"[DEV] Claimed job {job_id}")
            return "0x" + "dev" * 20
        tx = self._send(self._andre.functions.claimJob(job_id))
        logger.info(f"Claimed job {job_id} → tx {tx.hex()}")
        return tx.hex()

    def complete_job(self, job_id: int, output_hash: str) -> str:
        """Submit output hash (starts 60-block challenge window)."""
        if self.dev_mode:
            logger.info(f"[DEV] Completed job {job_id}, hash={output_hash[:16]}…")
            return "0x" + "dev" * 20
        tx = self._send(self._andre.functions.completeJob(job_id, output_hash))
        logger.info(f"Completed job {job_id} → tx {tx.hex()}")
        return tx.hex()

    def settle_job(self, job_id: int) -> str:
        """Collect bounty after the challenge window. Can be called by anyone."""
        if self.dev_mode:
            logger.info(f"[DEV] Settled job {job_id}")
            return "0x" + "dev" * 20
        tx = self._send(self._andre.functions.settleJob(job_id))
        logger.info(f"Settled job {job_id} → tx {tx.hex()}")
        return tx.hex()

    def get_job(self, job_id: int) -> dict:
        """Return on-chain job record as a dict."""
        if self.dev_mode:
            return {
                "id": job_id, "status": 2,   # Optimistic
                "prompt_hash": "QmDEV", "output_hash": "0xDEV",
                "bounty": 500, "execution_block": 1,
                "consumer": "0x0", "provider": self.address,
            }
        j = self._andre.functions.getJob(job_id).call()
        STATUS = {0: "Null", 1: "Pending", 2: "Optimistic", 3: "Settled", 4: "Slashed"}
        return {
            "id":              j[0],
            "consumer":        j[1],
            "provider":        j[2],
            "prompt_hash":     j[3],
            "output_hash":     j[4],
            "bounty":          j[5],
            "execution_block": j[6],
            "status":          STATUS.get(j[7], str(j[7])),
        }

    def current_block(self) -> int:
        if self.dev_mode:
            return int(time.time()) // 2   # ~1 block per 2 seconds
        return self._w3.eth.block_number

    # ── Transaction helper ────────────────────────────────────────────────────

    def _send(self, fn) -> bytes:
        """Build, sign, and broadcast a transaction. Returns tx hash."""
        nonce    = self._w3.eth.get_transaction_count(self.address)
        gas_est  = fn.estimate_gas({"from": self.address})
        gas_price = self._w3.eth.gas_price

        tx = fn.build_transaction({
            "from":     self.address,
            "nonce":    nonce,
            "gas":      int(gas_est * 1.2),   # 20% headroom
            "gasPrice": gas_price,
        })
        signed  = self._w3.eth.account.sign_transaction(tx, self._account.key)
        tx_hash = self._w3.eth.send_raw_transaction(signed.raw_transaction)
        receipt = self._w3.eth.wait_for_transaction_receipt(tx_hash, timeout=60)

        if receipt["status"] != 1:
            raise RuntimeError(f"Transaction reverted: {tx_hash.hex()}")

        return tx_hash
