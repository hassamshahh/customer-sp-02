// The only place model names live. Change a model here, nowhere else.
//
// Chosen for cost per customer message (October 2026): Opus on every step cost about $0.035 a
// message, more than the plans charge. Any change here must be followed by `npm run evals` with
// falseAutoReplies still 0.
//
// `effort` is left out for models that reject it (Haiku 4.5). `refusalFallback` is the server-side
// fallback that re-runs a declined request on another model; only newer models accept it.

export type ModelConfig = {
  model: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  refusalFallback: boolean;
  maxOutputTokens: number;
};

export const MODELS = {
  // Turns imported sources into draft articles. Runs once per import, not per customer message.
  knowledgeStructuring: {
    model: "claude-sonnet-5-5",
    effort: "high",
    refusalFallback: true,
    maxOutputTokens: 64_000,
  },
  // Runs on every inbound customer message. Short structured output at low effort. Haiku 4.5 was
  // tried first and returned categories outside the schema on 2 of 36 eval tickets (Oct 2026).
  supportClassifier: {
    model: "claude-sonnet-5-5",
    effort: "low",
    refusalFallback: true,
    maxOutputTokens: 4_000,
  },
  // Writes grounded replies (and suggestions for escalations) from approved knowledge.
  supportAnswer: {
    model: "claude-sonnet-5-5",
    effort: "medium",
    refusalFallback: true,
    maxOutputTokens: 8_000,
  },
} as const satisfies Record<string, ModelConfig>;
