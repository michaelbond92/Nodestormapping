import * as Y from "yjs";
import type { Source } from "../shared/types.ts";
import { toSaved, useMap, type SavedMap } from "./store.ts";

/**
 * Live sync through Branchmap's own sync server (server/sync.ts). The map
 * lives in a Yjs document with three maps keyed by id: nodes (item plus
 * position), edges and sources. Each person's edits merge without conflicts;
 * two edits to the same node at once keep the later one.
 */

type SavedNode = SavedMap["nodes"][number];
type SavedEdge = SavedMap["edges"][number];

const LOCAL = "local";

/** Write the map into the document, touching only what changed. */
export function writeToDoc(doc: Y.Doc, map: SavedMap) {
  const nodes = doc.getMap<SavedNode>("nodes");
  const edges = doc.getMap<SavedEdge>("edges");
  const sources = doc.getMap<Source>("sources");
  doc.transact(() => {
    sync(nodes, map.nodes);
    sync(edges, map.edges);
    sync(sources, map.sources ?? []);
  }, LOCAL);
}

function sync<T extends { id: string }>(target: Y.Map<T>, items: T[]) {
  const ids = new Set(items.map((i) => i.id));
  for (const id of [...target.keys()]) if (!ids.has(id)) target.delete(id);
  for (const item of items) {
    const current = target.get(item.id);
    if (!current || JSON.stringify(current) !== JSON.stringify(item))
      target.set(item.id, item);
  }
}

export function readFromDoc(doc: Y.Doc): SavedMap {
  const nodes = [...doc.getMap<SavedNode>("nodes").values()];
  const ids = new Set(nodes.map((n) => n.id));
  return {
    version: 1,
    nodes: nodes.sort((a, b) => a.createdAt - b.createdAt),
    // An edge can outlive its node when two people edit at once; drop it.
    edges: [...doc.getMap<SavedEdge>("edges").values()].filter(
      (e) => ids.has(e.source) && ids.has(e.target),
    ),
    sources: [...doc.getMap<Source>("sources").values()],
  };
}

export const isEmptyDoc = (doc: Y.Doc) =>
  doc.getMap("nodes").size === 0 && doc.getMap("sources").size === 0;

/** A new room id: 22 random URL-safe characters (about 131 bits). */
export function newRoomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")
    .slice(0, 22);
}

/** Same-origin sync through the dev server's /sync proxy, or VITE_BRANCHMAP_SYNC_URL. */
export function defaultSyncUrl(): string {
  const configured = import.meta.env.VITE_BRANCHMAP_SYNC_URL as
    | string
    | undefined;
  if (configured) return configured;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/sync`;
}

/**
 * The sync server to use for a link. A ?sync= value in a link is honoured only
 * when it equals the configured server, so a link someone sends you cannot
 * route your map to a server they control.
 */
export function resolveSyncUrl(requested: string | null): string {
  const fallback = defaultSyncUrl();
  if (requested && requested !== fallback)
    console.warn("Ignoring ?sync= link parameter: not the configured server.");
  return fallback;
}

export type SyncStatus =
  | { state: "off" }
  | { state: "connecting"; room: string }
  | { state: "live"; room: string; peers: number }
  | { state: "offline"; room: string; reason: string };

export interface LiveSyncOptions {
  room: string;
  url: string;
  /** True when this person started sharing: their map seeds an empty room. */
  share: boolean;
  onStatus: (s: SyncStatus) => void;
}

const RETRY_MS = [1_000, 2_000, 5_000, 10_000];

/** Connects the store to a room, reconnecting until stopped. */
export class LiveSync {
  private doc = new Y.Doc();
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private first = true;
  private unsubscribe: (() => void) | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;

  constructor(private opts: LiveSyncOptions) {
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "remote") return;
      if (this.ws?.readyState === WebSocket.OPEN)
        this.ws.send(update as Uint8Array<ArrayBuffer>);
    });
    this.connect();
  }

  private connect() {
    const { room, url, onStatus } = this.opts;
    onStatus({ state: "connecting", room });
    const ws = new WebSocket(`${url.replace(/\/$/, "")}/room/${room}`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    let gotState = false;
    ws.onmessage = (e) => {
      if (typeof e.data === "string") {
        const msg = JSON.parse(e.data) as { type?: string; count?: number };
        if (msg.type === "peers")
          onStatus({ state: "live", room, peers: msg.count ?? 1 });
        return;
      }
      Y.applyUpdate(this.doc, new Uint8Array(e.data as ArrayBuffer), "remote");
      if (!gotState) {
        gotState = true;
        this.attempt = 0;
        this.onFirstState();
        // Send what we changed while offline; Yjs merges it.
        ws.send(Y.encodeStateAsUpdate(this.doc) as Uint8Array<ArrayBuffer>);
      } else this.pull();
    };
    ws.onclose = (e) => {
      this.ws = null;
      if (this.stopped) return;
      const reason = e.reason || "Can't reach the sync server.";
      onStatus({ state: "offline", room, reason });
      const delay = RETRY_MS[Math.min(this.attempt++, RETRY_MS.length - 1)]!;
      setTimeout(() => !this.stopped && this.connect(), delay);
    };
  }

  /** On the first connection, decide whose map wins, then follow both ways. */
  private onFirstState() {
    if (!this.first) return this.pull();
    this.first = false;
    const store = useMap.getState();
    if (isEmptyDoc(this.doc) && this.opts.share)
      writeToDoc(this.doc, toSaved(store.nodes, store.edges, store.sources));
    else {
      // Joining: keep an undo step back to the map you had before.
      store.checkpoint();
      this.pull();
    }
    this.unsubscribe = useMap.subscribe((s, prev) => {
      if (
        s.nodes === prev.nodes &&
        s.edges === prev.edges &&
        s.sources === prev.sources
      )
        return;
      // Batch bursts such as dragging into one update every 50 ms.
      this.pending ??= setTimeout(() => {
        this.pending = null;
        const now = useMap.getState();
        writeToDoc(this.doc, toSaved(now.nodes, now.edges, now.sources));
      }, 50);
    });
  }

  private pull() {
    // Write local edits still waiting in the batch first, so they are not lost.
    if (this.pending) {
      clearTimeout(this.pending);
      this.pending = null;
      const now = useMap.getState();
      writeToDoc(this.doc, toSaved(now.nodes, now.edges, now.sources));
    }
    useMap.getState().applyRemote(readFromDoc(this.doc));
  }

  stop() {
    this.stopped = true;
    this.unsubscribe?.();
    if (this.pending) clearTimeout(this.pending);
    this.ws?.close();
    this.doc.destroy();
    this.opts.onStatus({ state: "off" });
  }
}
