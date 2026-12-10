# Security

Branchmap is built to run on one person's computer, on a work network, without exposing anything. This file says what it protects against, how, and what you must not change without a review.

## Threat model in one paragraph

The API server holds your provider keys and spends money on your behalf. The things that could go wrong are: a web page you visit quietly calling that server (CSRF or DNS rebinding), a pasted link making the server read internal addresses (SSRF), a shared link routing your map to someone else's server, a secret landing in git, a compromised npm package, and, once tools arrive, a model calling a tool you did not approve. Each has a control below.

## Controls

| Risk | Control | Where |
| --- | --- | --- |
| Server reachable from the network | API, sync and Vite dev servers bind to `127.0.0.1` only. The API bind is hard-coded. | `server/index.ts`, `server/sync.ts`, `vite.config.ts` |
| Other websites calling the local API (CSRF) | POSTs must be `application/json` (forces a CORS preflight, which the server never grants). Browser `Origin` must be loopback. `Sec-Fetch-Site: cross-site` is refused. | `server/requestGuard.ts` |
| DNS rebinding | `Host` header must be `localhost`, `127.0.0.1` or `[::1]` unless you list more in `BRANCHMAP_ALLOWED_HOSTS`. Same check on the sync server's WebSocket upgrade. | `server/requestGuard.ts`, `server/sync.ts` |
| SSRF through "add a web link" | Only http/https on ports 80/443, no credentials in URLs, no `localhost`/`.local`/`.internal` names. Every resolved IP is checked at connect time against loopback, private, link-local (incl. 169.254.169.254 cloud metadata), CGNAT, multicast and reserved ranges, IPv4 and IPv6. Redirects are followed by hand, max 5, each hop re-checked. 5 MB and 15 s limits. | `server/safeFetch.ts`, `server/fetchUrl.ts` |
| Shared link sends your map elsewhere | `?sync=` in a link is ignored unless it equals the configured `VITE_BRANCHMAP_SYNC_URL`. | `src/web/sync.ts` |
| Keys in the browser | Keys are read from `.env.local` by the server only. No endpoint returns them. Error messages are mapped so provider errors do not echo request details. | `server/env.ts`, `server/index.ts` |
| Secrets in git | `.env*` is gitignored except `.env.example`. CI runs gitleaks over full history. | `.gitignore`, `.github/workflows/ci.yml` |
| Supply chain | `package-lock.json` is committed; install with `npm ci --ignore-scripts`. `.npmrc` disables install scripts. CI runs `npm audit`. Dependabot is on. | `.npmrc`, CI |
| Telemetry | None. No analytics, crash reporting or CDN assets. The browser only talks to its own origin. | |
| Untrusted model output | Rendered as React text, never as HTML. No `dangerouslySetInnerHTML`, `eval` or `new Function`. | `src/web/` |

Tests for the guards: `tests/security.spec.ts`.

## Do not change without a review

- Do not bind the API server to anything but `127.0.0.1`. It holds your keys.
- Do not add CORS headers (`Access-Control-Allow-Origin`) to either server.
- Do not set `BRANCHMAP_ALLOW_PRIVATE_URLS=1` unless your IT team agrees. It lets a pasted link read intranet pages.
- Do not set `BRANCHMAP_SYNC_HOST=0.0.0.0` on a work network. Anyone who can reach the port and learns a room link can read that map. If you need team sharing, put the sync server behind your company's HTTPS reverse proxy and SSO, and set `BRANCHMAP_ALLOWED_HOSTS` and `BRANCHMAP_ALLOWED_ORIGINS` to match.
- Do not render model output as HTML or Markdown-to-HTML without a sanitizer.
- MCP and tool calls (roadmap) must follow the rules in `docs/SPEC.md` section "MCP tools": allowlist, per-call confirmation for anything that writes, no shell tool.

## Corporate networks

- **Approved keys and data rules.** Map text and attached sources are sent to the provider you pick. Use a provider and account your employer allows for that data.
- **AI gateways.** The OpenAI and Anthropic SDKs read `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` from the environment, so you can point them at an internal gateway or Azure-style endpoint in `.env.local` without code changes (check the gateway's model names).
- **Outbound proxy.** Node does not use `HTTPS_PROXY` by default. On Node 24+, set `NODE_USE_ENV_PROXY=1`; on Node 22, ask IT how other Node tools reach the internet.
- **Ownership.** Check your employer's policy on building and running your own tools on a work machine before you start.

## Reporting

Open a private security advisory on the repository, or tell the maintainer directly. Do not file public issues for vulnerabilities.
