import { z } from "zod";
import type { MapGraph } from "../src/shared/types.ts";
import {
  ProviderError,
  type Provider,
  type Usage,
} from "./providers/types.ts";

/**
 * One structured answer from any provider. The features built after expand
 * (clarify, assistant, storm, research) all go through here, so every provider
 * works for each of them without its own code.
 */

const UNSUPPORTED = new Set([
  "$schema",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "pattern",
  "format",
]);

function strip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => !UNSUPPORTED.has(k))
      .map(([k, v]) => [k, strip(v)]),
  );
}

/** JSON Schema for a zod object, limited to what every provider's strict mode accepts. */
export function strictSchema(schema: z.ZodType): Record<string, unknown> {
  return strip(z.toJSONSchema(schema)) as Record<string, unknown>;
}

const EMPTY_GRAPH: MapGraph = { nodes: [], edges: [] };

export interface AskOptions<T extends z.ZodType> {
  model: string;
  system: string;
  prompt: string;
  /** Cacheable text that comes before the prompt. */
  stablePrefix?: string;
  schema: T;
  schemaName: string;
  /** Lets the model read nodes in full with read_node. */
  graph?: MapGraph;
  maxToolRounds?: number;
}

export async function ask<T extends z.ZodType>(
  provider: Provider,
  opts: AskOptions<T>,
): Promise<{ value: z.infer<T>; usage: Usage }> {
  const result = await provider.generate({
    model: opts.model,
    system: opts.system,
    stablePrefix: opts.stablePrefix ?? "",
    prompt: opts.prompt,
    schema: strictSchema(opts.schema),
    schemaName: opts.schemaName,
    graph: opts.graph ?? EMPTY_GRAPH,
    maxToolRounds: opts.graph ? (opts.maxToolRounds ?? 2) : 0,
  });
  const parsed = opts.schema.safeParse(result.output);
  if (!parsed.success)
    throw new ProviderError(
      "The model's answer did not have the expected shape.",
    );
  return { value: parsed.data, usage: result.usage };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    ...(a.costUsd !== undefined || b.costUsd !== undefined
      ? { costUsd: (a.costUsd ?? 0) + (b.costUsd ?? 0) }
      : {}),
  };
}
