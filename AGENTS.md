# AGENTS.md — Guide for AI Coding Agents

This file gives AI coding agents instant orientation on **Triage Desk** so you can make safe, high-quality changes without breaking core invariants.

---

## 1. Repository Map

| Path | Role |
|---|---|
| `triage.py` | **Proven core engine** (stdlib-only Python, zero dependencies). Handles GitHub issue triage -> Gmail draft -> human approval gate. **Do not silently alter its tested behavior.** |
| `tests/test_triage.py` | 95 unit tests for `triage.py` (offline, zero network). Must stay 95/95 passing. |
| `app/composio-sdk.js` | Official **`@composio/core` SDK** layer: per-toolkit `user_id` pairing, one-click hosted Connect Links (`session.authorize()`), App Market, runtime tool discovery, Small Business Gmail Inbox triage, live Gmail Drafts sync, and GitHub repo listing. |
| `app/ai-engine.js` | Unified **opt-in AI engine**: Local LLM via Underkeel (`http://127.0.0.1:11435`, 5 compact GGUF models + device RAM auto-recommendation + HuggingFace downloader) and Cloud LLM via Fireworks AI. |
| `app/fireworks-ai.js` | Fireworks AI key verification (`GET /v1/models`), live model catalog, and latency test. |
| `app/bridge.py` | Thin Python stdio bridge that imports `../triage.py` untouched, streams progress/trace events, and pauses inside `triage.run_flow()`'s `decide()` callback. |
| `app/main.js` | Electron main process: OS keychain encryption (`safeStorage`), IPC handlers, Run History, Usage & Cost tracker, Mini-CRM storage, and Composio control chatbot. |
| `app/preload.js` | Minimal `contextBridge` API (`window.triageApp`). Renderer has `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`. |
| `app/index.html`, `app/styles.css`, `app/renderer.js` | Desktop UI: Animated splash -> Focused 4-step first-time wizard -> Clean daily Workspace -> In-App Drafts -> App Market -> Settings & Usage -> Muse two-pane Approval Gate -> Optional Developer View drawer. |
| `app/tests/app.test.js` | Node built-in regression test suite (`node --test`) for SDK parsers, spam/2FA filtering, calendar envelopes, AI engine, Python bridge, and MCP server. |
| `mcp/server.js` | Zero-dependency JSON-RPC 2.0 stdio MCP server exposing safe project & Composio tools to AI agents. |
| `DESIGN.md` | Product design decisions, plain-language copy rules, and UX rationale. |

---

## 2. Hard Invariants (Never Break These)

1. **Human Approval Gate is sacred:** Never auto-approve sending an email. Default on cancel, close, Escape, or EOF is **always** `deny` (keep as draft). The MCP server must never expose a `send_email` tool.
2. **Never hardcode, print, or log secrets:** Composio and Fireworks API keys are stored encrypted via Electron `safeStorage` (`userData/*.key`) and never returned in plaintext to the renderer or printed to stdout/stderr.
3. **Keep `triage.py` intact:** Treat `triage.py` as the proven core. Run `python3 -m unittest discover -s tests` after any change to confirm all 95 tests pass.
4. **AI is explicitly opt-in (`aiProvider: 'off'` by default):** Never silently load a local LLM into RAM unless the user explicitly enables **Local (Underkeel)** or **Cloud (Fireworks)** in Settings.
5. **Pair `user_id` per toolkit:** A user's Composio project can have Gmail, GitHub, and Google Calendar connected under *different* `user_id`s. Always read `user_id` from `composio.client.connectedAccounts.list({ statuses: ['ACTIVE'] })` (the high-level Zod schema omits `user_id`) and pair each toolkit's `accountUserIds[slug]` with `accounts[slug]`.
6. **Never fake "0 items" on unknown response shapes:** Like `triage.py`, parsers (`extractCalendarEvents`, `extractEmailsFromPayload`) must handle known Composio envelopes explicitly and return `null` / report honestly on unrecognized shapes.
7. **Plain language in the main UI:** Avoid developer jargon (`session`, `slugs`, `meta-tools`, `HTTP 401`, stack traces) in primary user screens. Technical details belong in the optional **Developer view** drawer.
8. **XSS safety:** Never inject untrusted GitHub issue titles or Gmail subjects/senders via `innerHTML` — use `textContent` and DOM element builders.

---

## 3. Running & Testing

```bash
# Run the complete regression test suite (95 Python + Node SDK/Bridge/MCP tests)
npm test

# Launch the Electron desktop app
npm start

# Run the MCP server over stdio
npm run mcp
```

Always run `npm test` and syntax-check modified JS files (`node --check app/*.js`) before finishing any task.
