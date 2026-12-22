# Triage Desk MCP Server

`mcp/server.js` exposes Triage Desk and its `@composio/core` integration as a standard **Model Context Protocol (MCP)** server over `stdio` (zero extra dependencies).

## Available Tools

| Tool | What it does |
|---|---|
| `triage_status` | Checks connected Composio apps and local Underkeel AI status + device recommendation |
| `triage_list_apps` | Searches the Composio App Market and shows live connection status |
| `triage_connect_link` | Generates a one-click hosted OAuth Connect Link for any Composio toolkit |
| `triage_list_tools` | Discovers live Composio tools for any toolkit at runtime |
| `triage_list_drafts` | Lists live unsent Gmail drafts via `@composio/core` |
| `triage_run_sample` | Runs an offline sample triage through `triage.py` (always default-denied at the gate) |
| `triage_run_tests` | Runs the full Python + Node regression test suite |

> **Safety rule:** This MCP server intentionally does **not** expose an email-send tool. Sending email always requires explicit human approval inside Triage Desk.

## Connect to Any MCP Client (Antigravity, Claude Desktop, Cursor)

```json
{
  "mcpServers": {
    "triage-desk": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/composio product/mcp/server.js"],
      "env": {
        "COMPOSIO_API_KEY": "your_composio_api_key_here"
      }
    }
  }
}
```
