/**
 * LLM wrapper — uses Groq (free tier) when GROQ_API_KEY is set,
 * falls back to Anthropic when ANTHROPIC_API_KEY is set.
 * Interface is identical for all callers.
 */

const GROQ_MODEL = "openai/gpt-oss-120b";

export type ClaudeMessage = {
  role: "user" | "assistant";
  content: string;
};

export async function callClaude(
  system: string,
  messages: ClaudeMessage[],
  maxTokens = 1024,
  signal?: AbortSignal
): Promise<string> {
  const groqApiKey = process.env.GROQ_API_KEY?.trim();
  if (groqApiKey) {
    return callGroq(groqApiKey, system, messages, maxTokens, signal);
  }
  return callAnthropic(system, messages, maxTokens, signal);
}

/* ── Groq (OpenAI-compatible, free tier) ──────────────────────────────────── */
async function callGroq(
  apiKey: string,
  system: string,
  messages: ClaudeMessage[],
  maxTokens: number,
  signal?: AbortSignal
): Promise<string> {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      max_completion_tokens: maxTokens,
      reasoning_effort: "low",
      include_reasoning: false,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        ...messages,
      ],
    }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Groq error ${res.status}: ${text}`);
  }

  const data = (await res.json()) as {
    choices: { finish_reason: string; message: { content: string | null } }[];
  };
  const choice = data.choices[0];
  if (!choice?.message.content || choice.finish_reason === "length") {
    throw new Error("Groq returned an incomplete response");
  }
  return choice.message.content;
}

/* ── Anthropic (fallback) ──────────────────────────────────────────────────── */
async function callAnthropic(
  system: string,
  messages: ClaudeMessage[],
  maxTokens: number,
  signal?: AbortSignal
): Promise<string> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({
    apiKey: process.env.ANTHROPIC_API_KEY ?? "",
  });
  const response = await client.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: maxTokens,
    system: [
      {
        type: "text",
        text: system,
        cache_control: { type: "ephemeral" },
      },
    ],
    messages,
  }, { signal });
  const block = response.content[0];
  if (block.type !== "text") throw new Error("Unexpected content block type");
  return block.text;
}
