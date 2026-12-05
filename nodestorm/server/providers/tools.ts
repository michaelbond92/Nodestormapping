import {
  READ_NODE_DESCRIPTION,
  readItem,
  type GenerateRequest,
} from "./types.ts";

/**
 * The tools every API provider offers the model, in one place, so each provider
 * only translates the shape. read_node is always offered; search_sources only
 * when sources are in scope.
 */

export interface ToolDef {
  name: "read_node" | "search_sources";
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: "string"; description: string }>;
    required: string[];
    additionalProperties: false;
  };
}

export const READ_NODE_TOOL: ToolDef = {
  name: "read_node",
  description: READ_NODE_DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "Node id, e.g. n_12, or a passage id",
      },
    },
    required: ["id"],
    additionalProperties: false,
  },
};

export const SEARCH_SOURCES_TOOL: ToolDef = {
  name: "search_sources",
  description:
    "Search the attached sources for passages about a topic when the passages you were given don't cover it. Returns up to 5 passages with their ids.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words to search for" },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export function toolsFor(req: Pick<GenerateRequest, "sources">): ToolDef[] {
  return req.sources?.length
    ? [READ_NODE_TOOL, SEARCH_SOURCES_TOOL]
    : [READ_NODE_TOOL];
}

export interface ToolOutcome {
  ok: boolean;
  text: string;
  /** Node or passage ids whose text the model received. */
  read: string[];
}

/** Run one tool call. Arguments come from the model, so they are checked here. */
export async function runTool(
  req: Pick<GenerateRequest, "graph" | "sources" | "searchSources">,
  name: string,
  args: unknown,
): Promise<ToolOutcome> {
  const arg = (key: string) => {
    const v = (args as Record<string, unknown> | null)?.[key];
    return typeof v === "string" ? v : undefined;
  };
  if (name === "read_node") {
    const id = arg("id");
    const text = id ? readItem(req, id) : null;
    return text && id
      ? { ok: true, text, read: [id] }
      : {
          ok: false,
          text: `No node or passage with id ${String(id)}.`,
          read: [],
        };
  }
  if (name === "search_sources" && req.searchSources) {
    const query = arg("query")?.trim();
    if (!query) return { ok: false, text: "Pass a query.", read: [] };
    const hits = await req.searchSources(query);
    return hits.ids.length
      ? { ok: true, text: hits.text, read: hits.ids }
      : { ok: true, text: "No passages matched.", read: [] };
  }
  return { ok: false, text: `Unknown tool ${name}.`, read: [] };
}

/** Parse a tool call's JSON argument string; bad JSON becomes an empty object so runTool reports it. */
export function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
