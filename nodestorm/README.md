# Nodestorm

A node-based thinking canvas. Each idea is a node; select one and **Expand** to have Claude add child nodes that build on the whole branch above it.

This folder is a standalone app. It does not touch the REA code in the rest of the repository.

## Run it

```bash
cd nodestorm
npm install
ant auth login        # or: export ANTHROPIC_API_KEY=...
npm run dev           # web on http://localhost:5173, API on :8787
```

The API server holds the credentials, so they never reach the browser. Set `NODESTORM_MODEL` to change the model (default `claude-opus-5-5`).

## What's in Phase 1

- Infinite canvas (React Flow): drag, zoom, snap to grid, link nodes by dragging between handles, delete with Backspace.
- **Expand** a node in two modes: *Break down* (parts, risks, gaps) or *New ideas*. An optional steer line focuses it.
- **Tidy** auto-layout (ELK, top-down).
- Node kinds (idea, question, goal, constraint, decision, note) and a **Pin as a fact** toggle.
- Autosave to the browser (IndexedDB, 2-second debounce). Export and import JSON, export Markdown.
- A sidebar panel, "What the AI will see", that shows which ancestors go in full, as summaries or not at all, and the token estimate.

## How context works

Sending every ancestor's full text grows with depth and buries the important details. Each expansion instead gets tiered context (`src/shared/context.ts`):

| Tier | What's sent |
| --- | --- |
| Root topic | Full text, always |
| Far ancestors | One-line summary written when the node was created, with its id |
| Pinned facts (goals, constraints, decisions) | Full text at any depth, never trimmed |
| Parent plus the next 2 ancestors | Full text |
| Selected node | Full text |

- **read_node tool**: the model can fetch any ancestor's full text by id when a summary leaves out a detail it needs.
- **Prompt caching**: the system prompt and the root plus summaries come first and are marked cacheable. Siblings share that prefix, so expanding several children of one node reuses the cache.
- **Cap**: about 12,000 tokens by default. Over the cap, the oldest summaries shrink to titles first, then to a list of ids, then the farther "near" ancestors drop to summaries. Root, parent, pinned facts and the target are never trimmed.
- Merged nodes (several parents) and cycles are handled; ancestors are ranked by shortest distance.

## Eval: full chain vs tiered

`eval/` builds deep branches (5 to 80 levels) with a specific number planted in one ancestor's body, outside its summary. A sibling "dropped alternative" at every level holds a near-miss number, so guessing fails.

```bash
npm run eval                 # offline: context size, whether the detail is visible or fetchable
npm run eval:live            # also asks Claude with both strategies and grades the answers (uses API credits)
npm run eval:live -- --limit 6 --max-tokens 4000
```

Offline results (cap 4,000 tokens, 24 cases):

| Strategy | Avg context | Max context | Detail in context | Detail reachable |
| --- | --- | --- | --- | --- |
| Full chain | 4,580 tok | 10,399 tok | 100% | 100% |
| Tiered | 1,176 tok | 2,094 tok | 71% | 100% |

Tiered context stays flat as depth grows; full chain grows linearly. The 29% of cases where the detail is only reachable through `read_node` are what the live run measures: whether the model fetches it, and what that costs in extra calls.

## Tests

```bash
npm test          # context builder and the expand tool loop (no API calls)
npm run typecheck
```

## Layout

```
src/shared/   types, tiered context builder, summary fallback (used by web, server and eval)
src/web/      React app: canvas, node view, sidebar, store, layout, autosave, export
server/       API server and the expand call (Claude, read_node tool loop, structured output)
eval/         synthetic deep trees and the comparison runner
tests/        vitest
```
