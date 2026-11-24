import Anthropic from "@anthropic-ai/sdk";
import { env, required } from "../../config/env.ts";
import type { ModelConfig } from "../../config/models.ts";

// The one place an Anthropic client is built, so every model call carries the same credentials.
//
// An organisation-level API key (one not created inside a Console workspace) is rejected with a
// 400 on every request unless the request names a workspace. ANTHROPIC_WORKSPACE_ID supplies it;
// a key created inside a workspace needs nothing extra, so the variable is optional.
export function anthropicWorkspaceHeaders(workspaceId: string | undefined): Record<string, string> {
  const id = workspaceId?.trim();
  return id ? { "anthropic-workspace-id": id } : {};
}

export function createAnthropicClient(): Anthropic {
  return new Anthropic({
    apiKey: required("ANTHROPIC_API_KEY"),
    defaultHeaders: anthropicWorkspaceHeaders(env().ANTHROPIC_WORKSPACE_ID),
  });
}

// Server-side refusal fallback: a declined request is retried on a fallback model. Sent only to
// models that accept it; the others reject the parameter.
export function fallback(config: ModelConfig): { betas?: Anthropic.Beta.AnthropicBeta[]; fallbacks?: "default" } {
  return config.refusalFallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {};
}

// Effort goes only to models that accept it; Haiku 4.5 rejects the field.
export function effortOf(config: ModelConfig): { effort?: NonNullable<ModelConfig["effort"]> } {
  return "effort" in config && config.effort ? { effort: config.effort } : {};
}
