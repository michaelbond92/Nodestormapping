# AGENTS.md

Instructions for AI coding agents (GitHub Copilot CLI, Codex CLI, Cursor, Claude Code and similar) working in this repository. Humans should read README.md first.

## What this is

Branchmap: a local-first AI thinking canvas. React + Vite front end (`src/web`), shared logic (`src/shared`), a small Node HTTP API server (`server/index.ts`) that holds provider keys, and a Yjs sync server (`server/sync.ts`). TypeScript everywhere, run with `tsx`, tested with `vitest`.

The roadmap is in `docs/SPEC.md`. Build it in the order given there, one feature per branch and pull request.

## Commands

```bash
npm ci --ignore-scripts   # install (never `npm install <pkg>` without being asked; see Dependencies)
npm run typecheck         # must pass
npm test                  # must pass; uses fake providers, makes no network calls
npm audit                 # must report 0 moderate+ issues
npm run dev               # run the app on http://127.0.0.1:5173
```

Run typecheck and tests before every commit. Do not run `npm run eval:live`; it spends real API credit. Ask the human to run it.

## Hard rules (security)

These are not style preferences. Do not break them even if a task seems to need it; stop and ask instead.

1. **Never commit secrets.** No keys, tokens, passwords or internal URLs in code, tests, fixtures, docs or commit messages. Keys live only in `.env.local`, which is gitignored. Tests use obviously fake values like `"test-key"`.
2. **Loopback only.** The API server listens on `127.0.0.1`. Do not change that, do not add `host: true` to Vite, and do not add CORS headers.
3. **Keep the request guard.** Every API route goes through `refuseReason()` in `server/requestGuard.ts`. New routes go inside the existing handler after that check. New POST routes accept `application/json` only.
4. **User-supplied URLs go through `safeFetch()`** in `server/safeFetch.ts`. Never call `fetch()` on a URL that came from the user, a document or a model.
5. **No telemetry.** No analytics, error reporting services, remote fonts, CDN scripts or "phone home" checks. The browser talks only to its own origin.
6. **Model output is untrusted.** Render it as text. No `dangerouslySetInnerHTML`, `innerHTML`, `eval`, `new Function`, or Markdown-to-HTML without a sanitizer such as DOMPurify (ask before adding it).
7. **Tools and MCP** follow `docs/SPEC.md` "MCP tools": off by default, allowlisted per server and per tool, human confirmation for anything that writes or sends, no shell or file-system-write tools, stdio servers only from the config file, never from a model's suggestion.
8. **Validate every request body** with a zod schema, with length limits on strings and arrays, like the existing schemas in `server/index.ts`.
9. **No child processes.** Do not add `child_process`, `exec` or `spawn` without explicit approval. (The MCP stdio client in the spec is the one planned exception.)

## Dependencies

- Prefer the standard library and what is already installed.
- Before adding a package, tell the human: name, weekly downloads, license (MIT, Apache-2.0, BSD or ISC only), and why. Add it only after they agree.
- After any change to `package.json`, run `npm audit` and commit the updated `package-lock.json`.

## Code style

- Small, focused modules. Pure logic in `src/shared` with unit tests; I/O in `server/` or `src/web/`.
- Keep provider-specific code in `server/providers/<name>.ts` behind the `Provider` interface in `server/providers/types.ts`.
- Every new feature ships with tests in `tests/*.spec.ts` that use fake providers (see `tests/providers.spec.ts` for the pattern).
- Plain, short user-facing text. No em dashes in UI copy.

## Done means

- Typecheck, tests and audit pass.
- New behaviour has tests, including a test for each security rule it touches.
- README.md or docs/SPEC.md updated if behaviour changed.
- A pull request with a short summary and a "Security" line saying which rules above apply and how they are met.
