import { useEffect, useState } from "react";
import type { ProviderId } from "../shared/types.ts";

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  models: Array<{ id: string; label: string }>;
  defaultModel: string;
  unavailableReason: string | null;
}

export interface ModelChoice {
  provider: ProviderId;
  model: string;
}

const KEY = "nodestorm:model-choice";

function loadChoice(): ModelChoice | null {
  try {
    return JSON.parse(
      localStorage.getItem(KEY) ?? "null",
    ) as ModelChoice | null;
  } catch {
    return null;
  }
}

/** Providers from the local server, plus the person's last provider and model choice. */
export function useModelChoice() {
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoiceState] = useState<ModelChoice | null>(loadChoice);

  useEffect(() => {
    fetch("/api/providers")
      .then((r) =>
        r.ok
          ? (r.json() as Promise<ProviderInfo[]>)
          : Promise.reject(new Error(`status ${r.status}`)),
      )
      .then((list) => {
        setProviders(list);
        setChoiceState((current) => {
          const valid =
            current &&
            list.some((p) => p.id === current.provider && !p.unavailableReason);
          if (valid) return current;
          const first = list.find((p) => !p.unavailableReason);
          return first
            ? { provider: first.id, model: first.defaultModel }
            : null;
        });
      })
      .catch(() =>
        setError("Can't reach the local server. Start it with `npm run dev`."),
      );
  }, []);

  const setChoice = (next: ModelChoice) => {
    localStorage.setItem(KEY, JSON.stringify(next));
    setChoiceState(next);
  };

  return { providers, choice, setChoice, error };
}
