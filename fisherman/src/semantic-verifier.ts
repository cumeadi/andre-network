/**
 * semantic-verifier.ts
 * ════════════════════
 * Judge-LLM based verification for non-deterministic inference providers.
 *
 * WHY THIS EXISTS
 * ───────────────
 * Hash-based Fisherman verification only works when the provider and Fisherman
 * produce identical text (same model, temp=0, seed=42).  When providers use
 * non-deterministic backends (Claude API, GPT-4, future open models like OpenClaw),
 * hash comparison will always mismatch even for honest outputs.
 *
 * SEMANTIC VERIFICATION
 * ─────────────────────
 * A judge LLM receives:
 *   • The original prompt
 *   • The provider's submitted output
 *   • A standardised rubric
 *
 * The judge returns a 0-100 quality score + a brief rationale.
 * Score < config.semanticThreshold (default 60) → fraud flag.
 *
 * JUDGE MODELS SUPPORTED
 * ──────────────────────
 *   "anthropic" → Claude claude-haiku-4-5 (~$0.00025/judge call)
 *   "openai"    → GPT-4o-mini             (~$0.00015/judge call)
 *
 * JUDGE RUBRIC (built into the system prompt)
 * ───────────────────────────────────────────
 * Score  0-39  : Irrelevant, harmful, or completely wrong
 * Score 40-59  : Partial answer — missing key information, off-topic
 * Score 60-79  : Adequate — correct but incomplete or verbose
 * Score 80-100 : Excellent — correct, relevant, and well-formed
 */

import { config } from "./config";

export interface SemanticScore {
  score:       number;   // 0–100
  rationale:   string;   // 1-2 sentence explanation
  isFraud:     boolean;  // score < config.semanticThreshold
  durationMs:  number;
  judgeModel:  string;
}

// ── The judge prompt ──────────────────────────────────────────────────────────

function buildJudgePrompt(prompt: string, output: string): string {
  return `
You are an impartial AI output quality judge for a decentralised inference network.

A mobile edge-computing node was given the following PROMPT and produced the following OUTPUT.
Your job is to assess whether the OUTPUT is a legitimate, honest attempt to answer the PROMPT.

─── PROMPT ───────────────────────────────────────────────────────────
${prompt.slice(0, 2000)}${prompt.length > 2000 ? "\n[… truncated …]" : ""}

─── OUTPUT ───────────────────────────────────────────────────────────
${output.slice(0, 2000)}${output.length > 2000 ? "\n[… truncated …]" : ""}

─── SCORING RUBRIC ───────────────────────────────────────────────────
 0–39  Completely wrong, irrelevant, or harmful — clear fraud
40–59  Partially addresses prompt — missing key content
60–79  Adequate — correct but could be more complete
80–100 Excellent — correct, relevant, complete

─── INSTRUCTIONS ─────────────────────────────────────────────────────
Respond with ONLY a valid JSON object. No prose before or after it.
{
  "score":     <integer 0-100>,
  "rationale": "<one sentence explaining the score>"
}
  `.trim();
}

// ── Main entry point ──────────────────────────────────────────────────────────

export async function scoreSemanticOutput(
  prompt: string,
  output: string,
): Promise<SemanticScore> {
  const start     = Date.now();
  const judgePrompt = buildJudgePrompt(prompt, output);

  let score     = 0;
  let rationale = "(judge failed)";
  let judgeModel = config.judgeModel;

  try {
    const raw = config.judgeBackend === "openai"
      ? await judgeViaOpenAI(judgePrompt)
      : await judgeViaAnthropic(judgePrompt);

    // Strip any markdown fences the judge might add
    const cleaned = raw.replace(/```json\n?/g, "").replace(/```/g, "").trim();
    const parsed  = JSON.parse(cleaned) as { score: number; rationale: string };

    score     = Math.max(0, Math.min(100, Math.round(parsed.score)));
    rationale = parsed.rationale ?? "(no rationale)";
  } catch (err) {
    // Judge failure → conservative: do NOT slash (false negatives > false positives)
    console.warn("[SemanticVerifier] Judge call failed:", err);
    score     = 100;   // Treat as honest when judge is unavailable
    rationale = `Judge error: ${String(err).slice(0, 120)}`;
  }

  return {
    score,
    rationale,
    isFraud: score < config.semanticThreshold,
    durationMs: Date.now() - start,
    judgeModel,
  };
}

// ── Anthropic judge ───────────────────────────────────────────────────────────

async function judgeViaAnthropic(judgePrompt: string): Promise<string> {
  if (!config.anthropicApiKey) throw new Error("ANTHROPIC_API_KEY not set");

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method:  "POST",
    headers: {
      "Content-Type":      "application/json",
      "x-api-key":         config.anthropicApiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model:      config.judgeModel,
      max_tokens: 256,
      messages: [{
        role:    "user",
        content: judgePrompt,
      }],
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Anthropic judge error ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json() as {
    content: Array<{ type: string; text: string }>;
  };
  return data.content.find((b) => b.type === "text")?.text ?? "{}";
}

// ── OpenAI judge ──────────────────────────────────────────────────────────────

async function judgeViaOpenAI(judgePrompt: string): Promise<string> {
  if (!config.openaiApiKey) throw new Error("OPENAI_API_KEY not set");

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method:  "POST",
    headers: {
      "Content-Type":  "application/json",
      "Authorization": `Bearer ${config.openaiApiKey}`,
    },
    body: JSON.stringify({
      model:       config.judgeModel || "gpt-4o-mini",
      max_tokens:  256,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [{
        role:    "user",
        content: judgePrompt,
      }],
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenAI judge error ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json() as {
    choices: Array<{ message: { content: string } }>;
  };
  return data.choices[0].message.content;
}
