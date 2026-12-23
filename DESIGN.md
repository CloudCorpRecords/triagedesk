# Design Notes — Triage Desk

This document explains the design ideas, copy choices, and technical decisions behind **Triage Desk**, an open-source desktop app built on top of `triage.py` and Composio.

---

## 1. Who This Is For (Both Small Business & Enterprise)

Most developer tools assume the person opening them is comfortable in a terminal, knows what an API key or OAuth slug is, and uses GitHub every day. **Triage Desk** is built for **both** worlds on the same Composio SDK foundation:

- **Small Business — Customer Inbox (Gmail only):** Designed with Muse-inspired calm simplicity for a bakery, salon, clinic, or local shop owner who lives in Gmail. One-click Gmail connection via `@composio/core`, plain-English sorting with a clear **"Why:"** reason on every card, custom keyword rules, and a human approval gate before anything is sent.
- **Product & Enterprise Teams — GitHub + Gmail:** Wraps `triage.py` untouched with one-click GitHub & Gmail Connect Links, an interactive triage board at the Approval Gate (change urgency, reassign team, or uncheck items with live draft updates), custom sorting rules, and Run History.

When someone opens the app for the first time, the welcome screen must answer three questions within 10 seconds:

1. **What does this do?** Reads your project's open requests on GitHub, sorts them by urgency, assigns each one to a team, and writes a summary email in Gmail.
2. **What do I need?** A free Composio account with GitHub and Gmail connected (guided step by step, no passwords shared with this app).
3. **What happens when I press the big button?** It checks your open requests, sorts them, and saves a draft email — then **stops and asks for your OK** before anything is sent.

We explain the word **"triage"** once in plain English (*"Triage just means sorting incoming requests by urgency and assigning each one to the right team"*) and then use everyday words everywhere else.

---

## 2. Plain Language Rules

To keep the barrier of entry low, the app follows strict copy rules:

| Instead of engineer jargon… | The app says… |
|---|---|
| `session`, `tool search`, `meta-tools`, `slugs` | Hidden from the main UI; replaced by four calm progress steps |
| `API key` (alone) | `Composio key` (with exact click-by-click instructions to find it) |
| `Repository (owner/repo)` | `GitHub project` (Owner + Project name, with clearly marked examples) |
| `P1 / P2 / P3` (alone) | **Urgent** `P1`, **Normal** `P2`, **Low** `P3` |
| `Execute GMAIL_SEND_EMAIL` | `Approve & Send Email` |
| `Deny gate / Exit 0` | `Don't send — keep as draft` |
| `HTTP 401 / LiveError` | `"Your Composio key wasn't accepted. Double-check that you copied the whole key."` |

While a run is in progress, the user sees four plain steps:

1. **Connecting your accounts**
2. **Finding your newest requests**
3. **Sorting them**
4. **Writing your summary**

---

## 3. Guided First-Time Setup (Checklist, Not a Settings Dump)

Instead of dropping a new user into a wall of configuration inputs, setup is a 5-step progress checklist where each step explains *why* it is needed and shows its live status:

1. **Get your free Composio key** — Direct link to `https://app.composio.dev` with exact instructions (*Sign in → Settings → API Keys → Create / Copy key*), a masked input field, and a **Save & Verify Key** button that immediately checks the key against Composio.
2. **Connect GitHub** — Explains that Composio handles the secure sign-in so this app never sees a GitHub password. Includes a button to open Composio's apps page and a **Check Connection** button (and automatically re-checks when the user switches back to the app window).
3. **Connect Gmail** — Same one-click flow and automatic status check.
4. **Pick your project & email** — Blank on first run with clearly marked placeholder examples (`e.g. your-company`, `e.g. customer-app`, `e.g. owner@yourcompany.com`). Users can paste a full GitHub URL (`https://github.com/owner/project`), type `owner/project`, or click **Load my GitHub projects** to pick from their connected GitHub account via Composio. Also includes an optional collapsible section where the user can rename the default teams to match their own company.
5. **Run** — Once steps 1–4 are complete, the main action button unlocks.

Nothing in the app is specific to any one person, email address, or company.

---

## 4. Real-First, Honest Sample Mode

The real live flow against the user's own GitHub and Gmail accounts is the product and the default.

Because a new user may want to see what the app does *before* creating a Composio account, we include a secondary **"Try with sample data first"** option. Whenever sample mode is active:

- A persistent amber banner clearly states: **SAMPLE DATA — Fictional example requests. No real accounts are used and no real email is sent.**
- The button, results header, and approval gate all carry a `Sample` badge.
- Live mode never silently falls back to sample data. If a live connection or key fails, the app stops honestly and tells the user how to fix it.

---

## 5. The Approval Gate — The Heart of the Product

The core safety promise of `triage.py` is: **an automated tool may draft an email, but only a human may send it.**

The UI makes this pause unmistakable:

- **Clear header:** *"Nothing sends without your OK"* with a shield icon and plain explanation that the draft is already safely saved in Gmail Drafts and nothing has left the building.
- **Scannable results first:** Each open request is shown as a clean card with its plain-word urgency badge (**Urgent**, **Normal**, **Low**), quiet `P1`/`P2`/`P3` code, title, clickable GitHub link, assigned team, and short reason. A compact summary strip at the top shows counts at a glance (e.g., `1 Urgent · 2 Normal · 1 Low`).
- **Editable email preview & direct Gmail link:** The user sees the recipient (`To`), subject line, and full plain-text body of the draft — and can tweak the subject or wording right inside the gate before approving, or click **Open Gmail Drafts** to view the saved draft in Gmail.
- **Safe default:** **Don't send — keep as draft** is always the default choice. Closing the window, cancelling, or pressing Escape always defaults to **Don't send**. The app can never auto-approve.
- **Explicit approval:** **Approve & Send Email** clearly displays who will receive the email and only executes `GMAIL_SEND_EMAIL` after the user clicks it.
- **Optional Developer View (OFF by default):** A quiet **Developer view** toggle in the top bar opens a bottom drawer showing the live Composio trace (session creation, meta-tools, Connect Link auth, runtime tool discovery, and approval gate status) so developers can inspect how Composio runs under the hood without cluttering the experience for non-technical users.

---

## 6. Visual Direction

- **Warm, calm, high-trust palette:** Soft alabaster background (`#FAF9F6`), pure white surfaces (`#FFFFFF`), warm stone borders (`#E7E5E0`), deep charcoal text (`#1C1917`), and a calm teal primary accent (`#0F766E`). This feels like a trustworthy business tool rather than a developer console.
- **Semantic urgency colors:** Coral red for **Urgent**, warm amber for **Normal**, calm blue for **Low** — scannable in one glance without feeling alarmist.
- **Ceremonial approval card:** The approval decision bar uses a distinct soft amber/ivory treatment with a clear visual boundary so the user naturally pauses and reads before clicking Send.

---

## 7. Architecture — Wrapping `triage.py` Without Changing It

A hard rule of this project is to keep `triage.py` and its 95 passing tests completely intact.

```
Electron Renderer (HTML / CSS / JS — plain language UI)
        │  contextBridge IPC (no Node access in renderer)
        ▼
Electron Main Process (app/main.js)
        │  encrypted key storage (Electron safeStorage)
        │  spawns python3 app/bridge.py with COMPOSIO_API_KEY in env
        ▼
Python Bridge (app/bridge.py)
        │  imports ../triage.py directly (zero changes to triage.py)
        │  emits JSON progress events over stdout
        │  pauses inside triage.run_flow()'s decide() callback, waiting on stdin
        ▼
Core Engine (triage.py)
        │  LiveBackend / SimulatedBackend -> Composio REST API
```

### Why a Python bridge importing `triage.py`?

1. **Zero changes to `triage.py`:** `triage.py` stays byte-for-byte identical, and all 95 unit tests continue to pass untouched.
2. **True interactive approval gate:** Instead of running `triage.py` twice or scraping terminal text, `app/bridge.py` passes a real `decide()` callback into `triage.run_flow()`. When `triage.py` reaches the approval gate, `bridge.py` sends the structured triaged items and draft preview to Electron over `stdout`, then blocks on `stdin` until the human clicks **Approve & Send** or **Don't Send**. If `stdin` closes unexpectedly, `decide()` returns `False` (deny).
3. **Real-time plain-English progress:** A thin delegating wrapper around `LiveBackend` / `SimulatedBackend` emits step events as each stage starts, without altering any backend behavior.
4. **Key security:**
   - The user's Composio key is encrypted at rest using Electron's `safeStorage` (macOS Keychain / Windows DPAPI / Linux libsecret).
   - The key is passed to `bridge.py` via process environment only — never on the command line, never written to logs, and never sent back to the renderer UI in plaintext.
5. **Friendly error translation:** `app/bridge.py` catches `triage.LiveError`, `ValueError`, and `RuntimeError` and maps them to structured error codes (`invalid_key`, `github_not_connected`, `gmail_not_connected`, `repo_not_found`, `rate_limited`, `network_error`, `invalid_input`, `unknown`) so the UI always shows plain-English guidance and a one-click fix button.

### Where AI touches the GitHub board

The engine stays rules-based: `triage.py` assigns every issue its priority and team from visible label rules, and that never changes. What changed (v1.0.2) is the app layer around it. When the user turns on an AI provider in Settings (Local Underkeel or Fireworks), the Electron main process passes the triaged issues through `enrichEnterpriseGateEvent()` in `app/ai-engine.js` before the approval board is shown, and the AI writes a specific one-sentence reason for each issue, replacing the generic rules note on the card and in the summary email. Priorities and team assignments always remain the rules engine's. If the provider is off, unreachable, or returns unusable output, the board quietly keeps the rules reasons, exactly as before. AI still ships off by default; enrichment only ever happens because the user turned a provider on.

---

## 8. Notes for Future Improvements to `triage.py`

Because we kept `triage.py` untouched, here are small future improvements we would consider adding to the core engine later:

1. **Pass custom triage rules into `run_flow()`:** Currently `TRIAGE_RULES` and `DEFAULT_TRIAGE` are module-level constants in `triage.py`. Today `app/bridge.py` applies user-configured team names in memory for the bridge process; adding an optional `rules=` parameter to `run_flow()` would make custom routing first-class.
2. **Structured `--json` mode in `triage.py`:** Adding a native `--json` flag and event stream directly to `triage.py` would let other frontends (CLI wrappers, web apps, CI) consume structured results without needing a bridge script.
3. **Direct Connect Link creation — implemented in the app layer:** The Electron app already creates hosted Composio Connect Links in one click via `createConnectLink()` in `app/composio-sdk.js` (`composio.create()` -> `session.authorize()`, with a `toolkits.authorize()` fallback), so the user lands on the exact GitHub or Gmail OAuth screen. The only remaining future work here, if ever desired, is a matching helper inside the standalone `triage.py` `LiveBackend`.
4. **In-app draft editing before sending — implemented in the bridge layer:** The Approval Gate already lets the user tweak the summary text before clicking **Approve & Send**: `app/bridge.py` carries the edited subject/body (`edited_send`) into the send call. The only remaining future work here, if ever desired, is native support inside the standalone `triage.py`.
