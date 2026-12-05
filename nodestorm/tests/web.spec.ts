import { beforeEach, describe, expect, it } from "vitest";
import { toMarkdown } from "../src/web/exporters.ts";
import { csvToText, parseCsv } from "../src/web/sourceImport.ts";
import { toSaved, useMap } from "../src/web/store.ts";

describe("CSV import", () => {
  it("handles quotes, commas and newlines inside fields", () => {
    expect(parseCsv('a,b\n"x, y","say ""hi""\nthere"\r\n1,2\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"\nthere'],
      ["1", "2"],
    ]);
  });

  it("labels every value with its column", () => {
    expect(csvToText("city\tpop\nOslo\t700k", "\t")).toBe(
      "Row 1: city: Oslo; pop: 700k.",
    );
  });
});

describe("undo and redo", () => {
  beforeEach(() => {
    useMap.setState({
      nodes: [],
      edges: [],
      sources: [],
      past: [],
      future: [],
    });
  });

  it("steps back and forward through changes", () => {
    const s = useMap.getState();
    const root = s.addRoot("Trip");
    useMap.getState().addChildren(root, [
      {
        title: "Flights",
        body: "",
        summary: "",
        kind: "idea",
        citations: [],
      },
    ]);
    expect(useMap.getState().nodes).toHaveLength(2);
    useMap.getState().undo();
    expect(useMap.getState().nodes).toHaveLength(1);
    useMap.getState().undo();
    expect(useMap.getState().nodes).toHaveLength(0);
    useMap.getState().redo();
    useMap.getState().redo();
    expect(useMap.getState().nodes).toHaveLength(2);
    expect(useMap.getState().edges).toHaveLength(1);
  });

  it("treats a burst of typing in one node as one step, and a new change clears redo", () => {
    const root = useMap.getState().addRoot("A");
    for (const t of ["Ab", "Abc", "Abcd"])
      useMap.getState().updateItem(root, { title: t });
    useMap.getState().undo();
    expect(useMap.getState().nodes[0]!.data.item.title).toBe("A");
    useMap.getState().updateItem(root, { title: "Z" });
    expect(useMap.getState().future).toHaveLength(0);
  });

  it("chains decision answers one under the other", () => {
    const root = useMap.getState().addRoot("Pick a stack");
    const ids = useMap.getState().addChain(root, [
      {
        title: "Small team",
        body: "",
        summary: "",
        kind: "decision",
        citations: [],
      },
      {
        title: "Ship in May",
        body: "",
        summary: "",
        kind: "decision",
        citations: [],
      },
    ]);
    const { edges, nodes } = useMap.getState();
    expect(edges.map((e) => [e.source, e.target])).toEqual([
      [root, ids[0]],
      [ids[0], ids[1]],
    ]);
    expect(nodes.find((n) => n.id === ids[1])!.data.item.pinned).toBe(true);
    expect(toMarkdown(toSaved(nodes, edges))).toContain(
      "    - **Ship in May** (pinned)",
    );
  });
});
