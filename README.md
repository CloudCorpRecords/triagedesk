<p align="center">
  <img src="docs/assets/hero.png" alt="Triage Desk mascot calmly sorting envelopes and project cards with a teal approval shield" width="760" />
</p>

<h1 align="center">Triage Desk</h1>

<p align="center">
  <strong>Sort your morning inbox or GitHub issues by urgency, organize drafts in one calm desktop app, and approve sending with one click.</strong><br/>
  Powered by the official <a href="https://composio.dev">Composio SDK</a> — <strong>nothing ever sends without your OK.</strong>
</p>

---

## Why People Use Triage Desk

- **For Small Businesses (Gmail only):** Filters out promos, newsletters, and 2FA codes so real customer emails stand out, tracks contacts in a built-in Mini-CRM, and keeps all your drafts organized inside the app.
- **For Product & Engineering Teams (GitHub + Gmail):** Pulls open GitHub Issues (skipping pull requests), sorts them by urgency, assigns teams, and drafts a clean summary.
- **Connect More Apps in One Click:** Built-in **Composio App Market** (Gmail, GitHub, Google Calendar, Slack, Notion, Google Sheets, Stripe, Linear, and more) — no passwords ever shared with this app.
- **Private Local AI or Cloud AI (Always Opt-In):** Starts with **AI Off (0 RAM, $0)**. Turn on **Local AI (Underkeel)** with 1-click compact open-source models (auto-recommended for your device) or **Cloud AI (Fireworks)** whenever you want smart replies and chat.

---

## Download & Run in 30 Seconds

**Requirements:** Node.js 18+ and Python 3. *(A free [Composio](https://app.composio.dev) account is only needed for live runs — you can preview with sample data first with no account.)*

- **Mac (easiest):** Download this repo and double-click **`Start Triage Desk.command`**.
- **Any terminal:**
  ```bash
  git clone https://github.com/CloudCorpRecords/triagedesk.git
  cd triagedesk
  npm start
  ```

On first open, a 4-step wizard walks you through connecting your accounts in one click. After that, Triage Desk opens straight into your daily workspace.

---

## Screenshots

The GitHub workspace, pointed at a real repo and ready to run:

![GitHub workspace](docs/assets/workspace-github.png)

The morning board at the approval gate during a live run on ComposioHQ/composio: 15 real open issues triaged into a summary draft, waiting on the user decision. Nothing sends without an explicit approve:

![Approval gate during a live run](docs/assets/gate-live-run.png)

The Small Business inbox workspace:

![Small Business workspace](docs/assets/workspace-smb.png)

---

## The One Hard Rule: Nothing Sends Without Your OK

```text
Read Inbox / Issues -> Sort & Write Drafts -> Human Approval Gate -> Send
                                                      │
                                        (only when YOU click Approve)
```

- Every run stops at the **Approval Gate** and keeps drafts unsent by default.
- Closing the app, pressing `Escape`, or clicking **Keep in Drafts** never sends anything.
- Define your own guardrails and tone in the **Policies** tab (or by typing `"Add policy: …"` in chat).

---

## Further Documentation

This README stays simple on purpose. Dive deeper based on who you are:

### 1. For Human Developers
- **[Developer Guide](docs/DEVELOPER-GUIDE.md)** — Full architecture, `@composio/core` SDK patterns, how to add new Composio apps & workflows, Underkeel/Fireworks AI routing, and packaging a `.dmg`.
- **[Design Notes](DESIGN.md)** — UX decisions, plain-language rules, and product rationale.
- **[Contributing](CONTRIBUTING.md)** — Setup, coding guidelines, and PR checklist.
- **Zero-dependency Python CLI:** `python3 triage.py` (core engine) · `npm test` (104 offline tests).

### 2. For AI Agents & MCP
- **[AGENTS.md](AGENTS.md)** — Repo map, hard safety invariants, per-toolkit `user_id` pairing rules, and verification commands for AI coding agents.
- **[MCP Server Guide](mcp/README.md)** ([mcp/server.js](mcp/server.js)) — Zero-dependency stdio MCP server (`npm run mcp`) so AI agents can inspect status, search the Composio App Market, generate Connect Links, discover live tools, list live Gmail drafts, and run tests — without ever exposing an email-send tool.

---

## License

MIT — see [LICENSE](LICENSE). Free to download, customize, and share.
