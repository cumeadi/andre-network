"""
ANDRE LangChain Tool
════════════════════
Drop-in LangChain BaseTool that routes inference to the ANDRE edge network.
Works with LangChain agents, LangGraph, CrewAI, and AutoGPT.

Usage (LangChain agent):
    from andre.integrations.langchain_tool import AndreInferenceTool

    tools = [AndreInferenceTool()]
    agent = initialize_agent(tools, llm, agent=AgentType.ZERO_SHOT_REACT_DESCRIPTION)
    agent.run("Summarize the economic implications of DePIN using edge inference")

Usage (CrewAI):
    from crewai import Agent, Task, Crew
    from andre.integrations.langchain_tool import AndreInferenceTool

    researcher = Agent(
        role="Edge Researcher",
        tools=[AndreInferenceTool()],
        ...
    )

Usage (direct):
    tool = AndreInferenceTool()
    result = tool.run("What is the capital of Nigeria?")
"""

import os
import time
from typing import Optional, Type
from andre_client import AndreClient, AndreError

# LangChain is an optional dep — import guard so the file is importable
# without LangChain installed (e.g. in environments using the raw client)
try:
    from langchain.tools import BaseTool
    from langchain.callbacks.manager import CallbackManagerForToolRun
    from pydantic import BaseModel, Field
    _LANGCHAIN_AVAILABLE = True
except ImportError:
    _LANGCHAIN_AVAILABLE = False
    BaseTool = object   # type: ignore
    class BaseModel:    # type: ignore
        pass
    def Field(*a, **kw): return None  # type: ignore


class AndreInferenceInput(BaseModel):
    prompt: str = Field(description="The text prompt to run through the Phi-3 edge model")
    max_tokens: int = Field(default=200, description="Maximum tokens to generate")


class AndreInferenceTool(BaseTool):
    """
    LangChain tool that executes inference on the ANDRE decentralised edge network.
    Handles x402 payment automatically using the configured agent wallet.

    Cheaper than OpenAI for high-volume agent workflows.
    Computation is distributed across mobile devices in emerging markets.
    """

    name: str = "andre_edge_inference"
    description: str = (
        "Run AI text inference on a decentralised edge network of mobile phones. "
        "Useful for: summarisation, Q&A, text transformation, classification. "
        "Cheaper than centralised APIs for high-volume agent loops. "
        "Input: a text prompt. Output: the model's response."
    )
    args_schema: Type[BaseModel] = AndreInferenceInput

    # These are set via env vars or constructor kwargs
    gateway_url:  str = os.environ.get("ANDRE_GATEWAY_URL", "http://localhost:3001")
    private_key:  str = os.environ.get("ANDRE_PRIVATE_KEY", "")
    rpc_url:      str = os.environ.get("BASE_RPC_URL", "https://mainnet.base.org")
    poll_timeout: int = int(os.environ.get("ANDRE_POLL_TIMEOUT", "60"))

    _client: Optional[AndreClient] = None

    def _get_client(self) -> AndreClient:
        if self._client is None:
            if not self.private_key:
                raise ValueError(
                    "ANDRE_PRIVATE_KEY env var is required. "
                    "Fund a Base L2 wallet with USDC and set the key."
                )
            self._client = AndreClient(
                private_key  = self.private_key,
                rpc_url      = self.rpc_url,
                gateway_url  = self.gateway_url,
                poll_timeout = self.poll_timeout,
            )
        return self._client

    def _run(
        self,
        prompt: str,
        max_tokens: int = 200,
        run_manager: Optional[CallbackManagerForToolRun] = None,
    ) -> str:
        try:
            result = self._get_client().infer(prompt, max_tokens=max_tokens)
            return result.output
        except AndreError as e:
            return f"ANDRE inference failed: {e}. Falling back to primary LLM."

    async def _arun(self, prompt: str, max_tokens: int = 200, **kwargs) -> str:
        # LangChain async — run sync in executor for now
        # True async implementation: refactor AndreClient with httpx
        import asyncio
        loop = asyncio.get_event_loop()
        return await loop.run_in_executor(None, self._run, prompt, max_tokens)


# ── CrewAI compatibility ───────────────────────────────────────────────────────
# CrewAI uses the same LangChain BaseTool interface — AndreInferenceTool works
# directly as a CrewAI tool with no changes needed.
#
# Example:
#   from crewai import Agent
#   analyst = Agent(
#       role="Data Analyst",
#       tools=[AndreInferenceTool()],
#       llm=your_llm,
#   )


# ── Standalone usage (no LangChain dep) ───────────────────────────────────────
class AndreEdgeFunction:
    """
    Minimal callable for AutoGPT / custom agent loops that don't use LangChain.
    Register this as a function/plugin in your framework of choice.
    """

    name        = "andre_edge_inference"
    description = "Run text inference on ANDRE's decentralised mobile edge network."
    parameters  = {
        "type": "object",
        "properties": {
            "prompt":     {"type": "string",  "description": "Text prompt"},
            "max_tokens": {"type": "integer", "description": "Max tokens", "default": 200},
        },
        "required": ["prompt"],
    }

    def __init__(self):
        self._client = AndreClient.from_env()

    def __call__(self, prompt: str, max_tokens: int = 200) -> str:
        result = self._client.infer(prompt, max_tokens=max_tokens)
        return result.output

    # OpenAI function-calling compatible schema
    def to_openai_function(self) -> dict:
        return {
            "name":        self.name,
            "description": self.description,
            "parameters":  self.parameters,
        }
