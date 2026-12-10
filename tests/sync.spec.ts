import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { createSyncServer, type SyncServer } from "../server/sync.ts";
import { readFromDoc, writeToDoc } from "../src/web/sync.ts";
import type { SavedMap } from "../src/web/store.ts";

const map = (titles: string[]): SavedMap => ({
  version: 1,
  nodes: titles.map((title, i) => ({
    id: `n${i}`,
    title,
    body: "",
    summary: title,
    kind: "idea",
    pinned: false,
    createdAt: i,
    x: i * 10,
    y: 0,
  })),
  edges: titles
    .slice(1)
    .map((_, i) => ({ id: `e${i}`, source: "n0", target: `n${i + 1}` })),
  sources: [],
});

describe("map document", () => {
  it("round-trips a map and only writes what changed", () => {
    const doc = new Y.Doc();
    writeToDoc(doc, map(["Root", "A", "B"]));
    expect(readFromDoc(doc)).toEqual(map(["Root", "A", "B"]));
    let updates = 0;
    doc.on("update", () => updates++);
    writeToDoc(doc, map(["Root", "A", "B"]));
    expect(updates).toBe(0);
    const next = map(["Root", "A"]);
    next.nodes[1]!.title = "A2";
    writeToDoc(doc, next);
    expect(readFromDoc(doc).nodes.map((n) => n.title)).toEqual(["Root", "A2"]);
    expect(readFromDoc(doc).edges).toHaveLength(1);
  });

  it("merges edits two people made at the same time", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    writeToDoc(a, map(["Root"]));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const fromA = readFromDoc(a);
    fromA.nodes.push({
      ...fromA.nodes[0]!,
      id: "fromA",
      title: "From A",
      createdAt: 5,
    });
    writeToDoc(a, fromA);
    const fromB = readFromDoc(b);
    fromB.nodes.push({
      ...fromB.nodes[0]!,
      id: "fromB",
      title: "From B",
      createdAt: 6,
    });
    writeToDoc(b, fromB);
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(readFromDoc(a)).toEqual(readFromDoc(b));
    expect(readFromDoc(a).nodes.map((n) => n.title)).toEqual([
      "Root",
      "From A",
      "From B",
    ]);
  });
});

describe("sync server", () => {
  let sync: SyncServer | null = null;
  let dir = "";
  afterEach(async () => {
    await sync?.close();
    sync = null;
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function start() {
    dir ||= await mkdtemp(join(tmpdir(), "branchmap-sync-"));
    sync = createSyncServer(dir);
    await new Promise<void>((r) => sync!.server.listen(0, "127.0.0.1", r));
    return (sync.server.address() as AddressInfo).port;
  }

  /** A client with its own doc, connected to a room. */
  function client(port: number, room: string) {
    const doc = new Y.Doc();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/room/${room}`);
    let peers = 0;
    const ready = new Promise<void>((resolve, reject) => {
      ws.on("error", reject);
      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          peers = (JSON.parse(String(data)) as { count: number }).count;
          return;
        }
        Y.applyUpdate(doc, new Uint8Array(data as Buffer), "remote");
        resolve();
      });
    });
    doc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin !== "remote" && ws.readyState === WebSocket.OPEN) ws.send(u);
    });
    return { doc, ws, ready, peers: () => peers };
  }

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(check()).toBe(true);
  };

  const ROOM = "abcdefghijklmnopqrstuv";

  it("relays edits between people and saves the map for later", async () => {
    const port = await start();
    const a = client(port, ROOM);
    const b = client(port, ROOM);
    await Promise.all([a.ready, b.ready]);
    await until(() => a.peers() === 2);
    writeToDoc(a.doc, map(["Shared root", "Idea"]));
    await until(() => readFromDoc(b.doc).nodes.length === 2);
    a.ws.close();
    b.ws.close();
    await sync!.close();
    expect(await readdir(dir)).toEqual([`${ROOM}.ystate`]);

    // A new server loads the saved copy for the next person.
    const port2 = await start();
    const c = client(port2, ROOM);
    await c.ready;
    expect(readFromDoc(c.doc).nodes.map((n) => n.title)).toEqual([
      "Shared root",
      "Idea",
    ]);
    c.ws.close();
  });

  it("refuses room ids that are short or unsafe", async () => {
    const port = await start();
    for (const bad of ["short", "..%2F..%2Fetc%2Fpasswd-xxxxxx"]) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/room/${bad}`);
      await expect(
        new Promise((resolve, reject) => {
          ws.on("open", resolve);
          ws.on("error", reject);
        }),
      ).rejects.toThrow(/404/);
    }
  });
});
