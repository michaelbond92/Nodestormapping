import { anthropicProvider } from "./anthropic.ts";
import { claudeCodeProvider } from "./claudeCode.ts";
import { geminiProvider } from "./gemini.ts";
import { openaiProvider } from "./openai.ts";
import type { Provider, ProviderId } from "./types.ts";

export function defaultProviders(): Map<ProviderId, Provider> {
  const list = [
    claudeCodeProvider(),
    anthropicProvider(),
    openaiProvider(),
    geminiProvider(),
  ];
  return new Map(list.map((p) => [p.id, p]));
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  models: Provider["models"];
  defaultModel: string;
  unavailableReason: string | null;
}

export async function describeProviders(
  providers: Map<ProviderId, Provider>,
): Promise<ProviderInfo[]> {
  return Promise.all(
    [...providers.values()].map(async (p) => ({
      id: p.id,
      label: p.label,
      models: p.models,
      defaultModel: p.defaultModel,
      unavailableReason: await p.unavailableReason(),
    })),
  );
}
