import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { expandNode } from "../server/expand.ts";
import type { MapGraph } from "../src/shared/types.ts";

const graph: MapGraph = {
  nodes: ["a", "b", "c", "d", "e", "f"].map((id, i) => ({
    id,
    title: id.toUpperCase(),
    body: `Body ${id} has detail ${id}-42.`,
    summary: `Summary ${id}.`,
    kind: "idea" as const,
    pinned: false,
    createdAt: i,
  })),
  edges: ["b", "c", "d", "e", "f"].map((t, i) => ({ id: `e${i}`, source: "abcdef"[i]!, target: t })),
};

const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 };

/** Fake client: first asks to read node "b", then answers. Records requests. */
function fakeClient() {
  const calls: Anthropic.MessageCreateParams[] = [];
  const responses = [
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "read_node", input: { id: "b" } }], usage },
    {
      stop_reason: "end_turn",
      content: [{ type: "text", text: "{}" }],
      parsed_output: { children: [{ title: "Child", body: "Uses b-42", summary: "Uses b-42.", kind: "idea" }] },
      usage,
    },
  ];
  const client = {
    messages: {
      parse: async (params: Anthropic.MessageCreateParams) => {
        calls.push({ ...params, messages: structuredClone(params.messages) });
        return responses.shift();
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

describe("expandNode", () => {
  it("serves read_node calls, then returns the children", async () => {
    const { client, calls } = fakeClient();
    const res = await expandNode(client, { graph, targetId: "f", mode: "breakdown" }, { nearDepth: 2 });

    expect(res.children).toHaveLength(1);
    expect(res.nodesRead).toEqual(["b"]);
    expect(res.usage).toEqual({ inputTokens: 200, outputTokens: 40, cacheReadTokens: 100, cacheWriteTokens: 0 });

    // First request: cached stable prefix block first, without b's full body.
    const first = calls[0]!.messages[0]!.content as Anthropic.TextBlockParam[];
    expect(first[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(first[0]!.text).toContain("[b] B: Summary b.");
    expect(first.map((b) => b.text).join()).not.toContain("b-42");

    // Second request carries the tool result with b's full text.
    const toolTurn = calls[1]!.messages[2]!.content as Anthropic.ToolResultBlockParam[];
    expect(toolTurn[0]!.content).toContain("b-42");
  });
});
