# Developer Guide — Building on Triage Desk

This guide is for developers extending **Triage Desk** with new Composio apps, workflows, AI providers, or UI views.

---

## Architecture Overview

```text
Electron Renderer (app/index.html, styles.css, renderer.js)
   │  window.triageApp (contextBridge IPC — sandboxed, no Node in renderer)
   ▼
Electron Main Process (app/main.js)
   ├── Encrypted secrets (Electron safeStorage: composio.key, fireworks.key)
   ├── Local state (settings.json, history.json, usage.json, crm.json)
   ├── Official Composio SDK (app/composio-sdk.js -> @composio/core)
   │     ├── One-click hosted OAuth Connect Links (composio.create -> session.authorize)
   │     ├── App Market & runtime tool discovery (composio.tools.getRawComposioTools)
   │     ├── Small Business Gmail Inbox triage & live Gmail Drafts sync
   │     └── GitHub repository picker
   ├── Unified AI Engine (app/ai-engine.js + app/fireworks-ai.js)
   │     ├── Off (default, 0 RAM, $0)
   │     ├── Local LLM via Underkeel (http://127.0.0.1:11435 + 1-click GGUF download)
   │     └── Cloud LLM via Fireworks AI (OpenAI-compatible)
   └── Python Bridge (app/bridge.py -> imports ../triage.py untouched)
         └── Proven GitHub Issues -> Gmail Draft -> Approval Gate flow (95 tests)
```

---

## How `@composio/core` Is Used

All Composio SDK code lives in [app/composio-sdk.js](../app/composio-sdk.js):

1. **Checking connected accounts (preserving per-toolkit `user_id`):**
   ```javascript
   const composio = new Composio({ apiKey });
   const response = await composio.client.connectedAccounts.list({ statuses: ['ACTIVE'] });
   ```
   We use `composio.client.connectedAccounts.list()` so each connected account retains its exact `user_id` paired with its `id` (`connectedAccountId`). That prevents `user_id` mismatch errors when a user connects Gmail and GitHub under different `user_id`s.

2. **Generating one-click hosted Connect Links:**
   ```javascript
   const session = await composio.create(userId, { toolkits: [toolkitSlug] });
   const { redirectUrl } = await session.authorize(toolkitSlug);
   ```
   Works for **any** Composio toolkit (`gmail`, `github`, `googlecalendar`, `slack`, `notion`, `stripe`, etc.) and automatically sets up Composio-managed auth when needed.

3. **Discovering & executing tools at runtime:**
   ```javascript
   const tools = await composio.tools.getRawComposioTools({ toolkits: ['gmail'], limit: 50 });
   const result = await composio.tools.execute('GMAIL_FETCH_EMAILS', {
     userId,
     connectedAccountId,
     arguments: { query: 'category:primary is:unread', max_results: 10 },
     dangerouslySkipVersionCheck: true,
   });
   ```

---

## How to Add a New Composio App or Workflow

1. **Add it to the App Market catalog (optional — live search already finds all Composio apps):**
   Add an entry to `FEATURED_APPS` in [app/composio-sdk.js](../app/composio-sdk.js) with `{ slug, name, category, desc }`.
2. **Add an alias for the Chatbot (optional):**
   In `app/main.js` (`ask-assistant`), add any friendly nickname to `aliasMap` so users can type `"Connect <App>"`.
3. **Wire live tool execution:**
   - Look up `status.accounts[slug]` and `status.accountUserIds[slug]` from `checkConnectionsWithSdk(apiKey)`.
   - Call `composio.tools.execute(toolSlug, { userId, connectedAccountId, arguments, dangerouslySkipVersionCheck: true })`.
   - Record the call via `recordUsage(slug, toolSlug, 'live')` so **Settings → Usage & Costs** stays accurate.
   - **Write a response-shape parser** that returns `null` on unrecognized envelopes instead of silently returning `[]`.
4. **Add a regression test** in [app/tests/app.test.js](../app/tests/app.test.js) and run `npm test`.

---

## Local AI (Underkeel) & Cloud AI (Fireworks)

- **Underkeel Local Inference (`app/ai-engine.js`):** Connects to `http://127.0.0.1:11435/v1/chat/completions` and `/v1/models`. Detects device RAM (`os.totalmem()`) and architecture (`process.arch`) to recommend one of 5 compact GGUF models (`qwen3:4b`, `phi4:mini`, `gemma3:4b`, `llama3.2:3b`, `qwen3:0.6b`) while letting users download any of them into `~/.underkeel/models/`.
- **Fireworks AI (`app/fireworks-ai.js`):** Verifies keys via `GET https://api.fireworks.ai/inference/v1/models` (0 tokens), populates the live model dropdown, and automatically falls back to an active serverless model if a saved model slug is deprecated.

---

## Testing & Quality

```bash
# Run all 100+ automated tests (Python core + Node SDK + Bridge + MCP)
npm test

# Run only Python core tests
python3 -m unittest discover -s tests

# Run only Electron/SDK/Bridge/MCP tests
node --test app/tests/app.test.js
```

---

## Packaging a Standalone Desktop App (Optional)

To package Triage Desk as a downloadable macOS `.dmg` or Windows installer:

```bash
cd app
npm install --save-dev electron-builder
npx electron-builder
```
