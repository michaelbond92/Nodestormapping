# Nodestorm

A node-based thinking canvas. Each idea is a node; select one and **Expand** to have Claude add child nodes that build on the whole branch above it.

This folder is a standalone app. It does not touch the REA code in the rest of the repository.

## Run it

```bash
cd nodestorm
npm install
cp .env.example .env.local   # add any API keys you have; leave the rest blank
npm run dev                  # web on http://localhost:5173, API on localhost:8787, sync on localhost:8788
```

Pick the AI provider and model in the sidebar. The choice is remembered.

| Provider                       | What you need                                                               | Billing                    |
| ------------------------------ | --------------------------------------------------------------------------- | -------------------------- |
| **Claude Code (subscription)** | Claude Code installed and logged in (`claude` on PATH, or set `CLAUDE_BIN`) | Your Claude plan, e.g. Max |
| OpenAI                         | `OPENAI_API_KEY` in `.env.local`                                            | Your OpenAI API account    |
| Gemini                         | `GEMINI_API_KEY` in `.env.local`                                            | Your Gemini API account    |
| Claude API key                 | `ANTHROPIC_API_KEY` in `.env.local`                                         | Your Anthropic API account |

The local server holds the keys and runs Claude Code, so neither reaches the browser. It listens on localhost only.

### About the Claude Code provider

It runs `claude -p` (headless Claude Code) for each expansion, so it uses your logged-in subscription instead of an API key. It's meant for you, on your own computer:

- Claude Code gets only its Read tool, in a temp folder holding one file per node, with MCP servers, slash commands and session history off.
- `ANTHROPIC_API_KEY` is removed from its environment, so it can't silently bill an API key instead of your plan.
- Each call starts a Claude Code process, so it's slower than an API call (several seconds of startup) and counts toward your plan's usage limits.
- Don't put this behind a public server: a subscription is for your own use, not for serving other people.

## What's in Phase 1

- Infinite canvas (React Flow): drag, zoom, snap to grid, link nodes by dragging between handles, delete with Backspace.
- **Expand** a node in two modes: _Break down_ (parts, risks, gaps) or _New ideas_. An optional steer line focuses it.
- **Tidy** auto-layout (ELK, top-down).
- Node kinds (idea, question, goal, constraint, decision, note) and a **Pin as a fact** toggle.
- Autosave to the browser (IndexedDB, 2-second debounce). Export and import JSON, export Markdown.
- A sidebar panel, "What the AI will see", that shows which ancestors go in full, as summaries or not at all, and the token estimate.

## What's in Phase 2: sources with cited answers

- **Add sources** in the sidebar: a PDF, a Word file (.docx), a Markdown, text or CSV file, an image, or a web link. PDFs and Word files are read in your browser; links are fetched by the local server; images are read by the AI provider you picked. CSV rows become one line each, with every value labeled by its column.
- **Scanned PDFs** (no text layer) are read page by page with the AI provider you picked, after you confirm. Each page is one request, up to 100 pages.
- **Attach** a source to a node with its checkbox. It then applies to that node and everything below it, like a pinned fact.
- **Citations**: every AI node can cite passages with a short quote. The server checks each quote against the passage text and drops any that don't match, so a citation you see is a real quote. Nodes show "N cited"; select one to open each passage with the quote highlighted.
- **Pin a quote** from a node's citations. Pinned quotes go to the AI verbatim for everything below that node.
- **Answer only from sources**: a toggle under Expand. Off by default, since brainstorming needs the model's own ideas.
- Sources are saved with the map (autosave and Export JSON). Export Markdown includes the quotes.

How sources reach the model (`src/shared/sources.ts`):

| Situation                                         | What's sent                                                                                                                        |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| All passages on the branch fit about 8,000 tokens | Every passage in full, in the cacheable stable prefix                                                                              |
| They don't fit                                    | The best passages from three queries (your steer plus the node, the parent, the root), by keyword search plus meaning search if on |
| The model needs more                              | `search_sources` finds passages by topic; `read_node` reads one by id. Claude Code uses Grep and Read over passage files instead   |

**Meaning search** (embeddings) is optional. With `OPENAI_API_KEY` or `GEMINI_API_KEY` set, new sources are indexed when added (OpenAI `text-embedding-3-small`, else Gemini `gemini-embedding-2`), and older ones get an "index" link. Set `NODESTORM_EMBEDDINGS=off` to turn it off. Without it, keyword search still works with every provider.

### Audio overviews

Select a node and use **Make audio** at the bottom of the sidebar. It covers that node and everything below it, plus its sources and pinned quotes.

1. The AI provider you picked writes a script (two hosts, a one-host brief, or a debate; about 3, 6 or 10 minutes), using only the map and the sources.
2. A speech model voices it one line at a time: OpenAI `gpt-4o-mini-tts` (voices marin and cedar) or Gemini `gemini-3.8-flash-tts` (Kore and Puck). This needs `OPENAI_API_KEY` or `GEMINI_API_KEY`; Claude has no speech model, so Claude Code can write the script but not voice it.
3. The clips are joined into a WAV file you can play, download, or read as a transcript.

The overview stays available while the page is open; it is not saved with the map. The voices are AI-generated, and the player says so.

### Eval: citations

```bash
npm run eval:citations                                     # offline: checks the planted-fact cases
npm run eval:citations -- --live --provider claude-code    # expand each case for real and grade the citations
```

Each case attaches a 12-passage source with one planted number and near-miss numbers elsewhere, and runs twice: all passages sent, and a small budget that forces search. It reports the share of citations that pass the quote check, the share of children with a citation, and how often the planted number is stated and cited to the right passage.

## How context works

Sending every ancestor's full text grows with depth and buries the important details. Each expansion instead gets tiered context (`src/shared/context.ts`):

| Tier                                         | What's sent                                                     |
| -------------------------------------------- | --------------------------------------------------------------- |
| Root topic                                   | Full text, always                                               |
| Far ancestors                                | One-line summary written when the node was created, with its id |
| Pinned facts (goals, constraints, decisions) | Full text at any depth, never trimmed                           |
| Parent plus the next 2 ancestors             | Full text                                                       |
| Selected node                                | Full text                                                       |

- **read_node tool**: the model can fetch any ancestor's full text by id when a summary leaves out a detail it needs.
- **Prompt caching**: the system prompt and the root plus summaries come first. Siblings share that prefix, so expanding several children of one node reuses the cache (explicit cache marks on the Claude API; automatic prefix caching on OpenAI, Gemini and Claude Code).
- **Cap**: about 12,000 tokens by default. Over the cap, the oldest summaries shrink to titles first, then to a list of ids, then the farther "near" ancestors drop to summaries. Root, parent, pinned facts and the target are never trimmed.
- Merged nodes (several parents) and cycles are handled; ancestors are ranked by shortest distance.

## Eval: full chain vs tiered

`eval/` builds deep branches (5 to 80 levels) with a specific number planted in one ancestor's body, outside its summary. A sibling "dropped alternative" at every level holds a near-miss number, so guessing fails.

```bash
npm run eval                                         # offline: context size, whether the detail is visible or fetchable
npm run eval:live -- --provider claude-code          # ask the model with both strategies and grade the answers
npm run eval:live -- --provider openai --model gpt-6.2-astra --limit 6
npm run eval:live -- --provider gemini
```

A full live run is 48 calls (24 cases x 2 strategies). Start with `--limit 6` to check cost and speed.

Offline results (cap 4,000 tokens, 24 cases):

| Strategy   | Avg context | Max context | Detail in context | Detail reachable |
| ---------- | ----------- | ----------- | ----------------- | ---------------- |
| Full chain | 4,580 tok   | 10,399 tok  | 100%              | 100%             |
| Tiered     | 1,176 tok   | 2,094 tok   | 71%               | 100%             |

Tiered context stays flat as depth grows; full chain grows linearly. The 29% of cases where the detail is only reachable through `read_node` are what the live run measures: whether the model fetches it, and what that costs in extra calls.

## What's in Phase 3: thinking tools, sharing and export

- **Ask me first** (decision mode): before expanding, the AI asks 2 to 4 multiple-choice questions. Each answer becomes a pinned decision node chained under the selected node, and the expansion runs under the last one, so your answers bind the whole branch.
- **Ask (Ctrl+K or Cmd+K)**: chat about the map. The assistant sees an outline of every node and the selected branch, and can propose new nodes; each waits for your **Add** or **Skip**. **Suggest next steps** asks for gaps and open questions.
- **Storm**: 2 to 4 models (mix providers, or two models of one) debate the selected node for up to 3 rounds. After each round the moderator (the model picked under Expand) checks for consensus and stops early when they agree, then writes a report node: the answer, where they agree, and what's still disputed.
- **Research on the web**: the model plans 2 to 4 search questions, answers each with its provider's own web search (OpenAI web search, Gemini Google Search grounding, Claude's web search tool, or Claude Code's WebSearch and WebFetch), then writes a report node with linked sources. Every page gets a 0 to 100 trust score with a reason; pages under 40, or not used, are listed as dropped. The report has an overall quality score. Only pages the search really returned can be kept.
- **Undo and redo**: Ctrl+Z, and Ctrl+Shift+Z or Ctrl+Y (Cmd on a Mac), or the toolbar buttons. Typing in one node counts as one step. Text fields keep their own undo.
- **Path highlighting**: selecting a node outlines the path up to its root.
- **Link styles**: curved, rounded steps, steps or straight.
- **Export** as PNG, PDF (an overview page, then readable tiles for large maps), Word (one heading per node, nested by depth, with quotes), Markdown or JSON.

### Live sharing

**Share live** in the toolbar starts a shared copy of the map on Nodestorm's own small sync server (`npm run sync`, started by `npm run dev`) and copies a link. Anyone who opens the link sees edits as they happen, and the toolbar shows how many people are in. There are no accounts: the link holds a random 22-character room id, so treat it like a password. Edits made offline merge when you reconnect. **Leave** stops syncing; your copy stays.

- The sync server only relays and stores maps (in `.nodestorm-sync/`, gitignored). It holds no API keys and runs no models, so it is safe to expose, unlike the API server.
- To share with other devices on your network, run it with `NODESTORM_SYNC_HOST=0.0.0.0`. Each person runs Nodestorm with their own provider, and adds `&sync=ws://<your computer's address>:8788` to the link. Beyond your network, run it on a server behind HTTPS and use `wss://`.
- Selection, undo history and AI settings stay per person.

### What's not built

- **Mermaid diagrams and "journey" narrative context**: the tiered branch context already covers what they were for.
- **Folder nodes, Excel and PowerPoint import, interactive audio (talking back to the hosts), hosted accounts**: not built. Ask if you want any of them.
- **Live API runs**: tested against fake providers only so far.

## Tests

```bash
npm test          # context builder, sources and citations, and every provider's read_node loop against fake clients (no API calls)
npm run typecheck
```

## Layout

```
src/shared/   types, tiered context builder, sources (splitting, search, citation checks), summary fallback
src/web/      React app: canvas, node view, sidebar, store (with undo), assistant, feature panels, live sync, export
server/       local API server, expand, features (clarify, assistant, storm, research), sync server, and providers/
eval/         synthetic deep trees and the comparison runner
tests/        vitest (*.spec.ts, so the REA test runner ignores them)
```
