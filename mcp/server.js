#!/usr/bin/env node
/**
 * Triage Desk MCP Server (JSON-RPC 2.0 over stdio, zero extra dependencies).
 *
 * Lets AI coding agents and MCP clients inspect and control Triage Desk &
 * Composio cleanly:
 *   - triage_status       : check Composio connections & local Underkeel AI status
 *   - triage_list_apps    : search the Composio App Market + live connected status
 *   - triage_connect_link : generate a hosted OAuth Connect Link via @composio/core
 *   - triage_list_tools   : discover live Composio tools for any toolkit at runtime
 *   - triage_list_drafts  : list live Gmail drafts via @composio/core
 *   - triage_run_sample   : run a clearly-labelled sample triage (never sends)
 *   - triage_run_tests    : run the full Python + Node regression test suite
 *
 * Hard safety invariant: this MCP server NEVER exposes an email-send tool.
 * Sending always requires explicit human approval in Triage Desk.
 * Never logs or returns COMPOSIO_API_KEY.
 */

const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const sdk = require(path.join(ROOT_DIR, 'app', 'composio-sdk.js'));
const aiEngine = require(path.join(ROOT_DIR, 'app', 'ai-engine.js'));

const SERVER_INFO = {
  name: 'triage-desk-mcp',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'triage_status',
    description: 'Check connected Composio apps (using COMPOSIO_API_KEY env if set) and local Underkeel AI inference status.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'triage_list_apps',
    description: 'Search the Composio App Market and see which apps are connected.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional search term (e.g. slack, calendar, stripe)' },
      },
    },
  },
  {
    name: 'triage_connect_link',
    description: 'Generate a one-click hosted Composio OAuth Connect Link URL for any toolkit slug (e.g. gmail, github, slack, googlecalendar).',
    inputSchema: {
      type: 'object',
      properties: {
        toolkit: { type: 'string', description: 'Composio toolkit slug (e.g. slack, notion, googlecalendar)' },
      },
      required: ['toolkit'],
    },
  },
  {
    name: 'triage_list_tools',
    description: 'Discover live Composio tools for any toolkit at runtime via @composio/core.',
    inputSchema: {
      type: 'object',
      properties: {
        toolkit: { type: 'string', description: 'Composio toolkit slug (e.g. gmail, github, googlecalendar)' },
      },
      required: ['toolkit'],
    },
  },
  {
    name: 'triage_list_drafts',
    description: 'List live unsent Gmail drafts via @composio/core (read-only; never sends).',
    inputSchema: {
      type: 'object',
      properties: {
        maxResults: { type: 'number', description: 'Maximum drafts to return (default 10)' },
      },
    },
  },
  {
    name: 'triage_run_sample',
    description: 'Run a clearly-labelled offline sample triage through triage.py (default-denied at the approval gate; never sends).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of sample items to sort (default 4)' },
      },
    },
  },
  {
    name: 'triage_run_tests',
    description: 'Run the full Triage Desk regression test suite (95 Python core tests + Node SDK/bridge tests).',
    inputSchema: { type: 'object', properties: {} },
  },
];

function getApiKey() {
  return String(process.env.COMPOSIO_API_KEY || '').trim();
}

async function callTool(name, args = {}) {
  const apiKey = getApiKey();

  if (name === 'triage_status') {
    const [conn, uk] = await Promise.all([
      apiKey ? sdk.checkConnectionsWithSdk(apiKey) : Promise.resolve({ ok: false, errorCode: 'missing_key', connectedApps: [] }),
      aiEngine.getUnderkeelStatus(),
    ]);
    return {
      composioKeySet: Boolean(apiKey),
      connectedApps: conn.connectedApps || [],
      underkeelOnline: Boolean(uk.online),
      device: uk.device,
      installedLocalModels: (uk.catalog || []).filter((m) => m.installed).map((m) => m.id),
    };
  }

  if (name === 'triage_list_apps') {
    return sdk.listMarketplaceApps(apiKey, args.query || '');
  }

  if (name === 'triage_connect_link') {
    if (!apiKey) return { ok: false, errorCode: 'missing_key', detail: 'Set COMPOSIO_API_KEY in the MCP server env.' };
    const status = await sdk.checkConnectionsWithSdk(apiKey);
    const slug = String(args.toolkit || '').trim().toLowerCase();
    const uid = (status.accountUserIds && status.accountUserIds[slug]) || status.userId || 'triage-user';
    return sdk.createConnectLink(apiKey, slug, uid);
  }

  if (name === 'triage_list_tools') {
    return sdk.listAppTools(apiKey, args.toolkit || '');
  }

  if (name === 'triage_list_drafts') {
    return sdk.listGmailDraftsWithSdk(apiKey, Number(args.maxResults) || 10);
  }

  if (name === 'triage_run_sample') {
    const bridgePath = path.join(ROOT_DIR, 'app', 'bridge.py');
    const limit = Math.max(1, Math.min(10, Number(args.limit) || 4));
    const res = spawnSync('python3', [bridgePath, 'run'], {
      input: JSON.stringify({ mode: 'sample', limit }) + '\n' + JSON.stringify({ decision: 'deny' }) + '\n',
      encoding: 'utf8',
      timeout: 15000,
    });
    const events = (res.stdout || '').trim().split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
    const gate = events.find((e) => e.type === 'gate_waiting');
    const complete = events.find((e) => e.type === 'complete');
    return {
      mode: 'sample',
      sent: Boolean(complete && complete.sent),
      triaged: (gate && gate.triaged) || [],
      subject: (gate && gate.subject) || '',
    };
  }

  if (name === 'triage_run_tests') {
    const py = spawnSync('python3', ['-m', 'unittest', 'discover', '-s', 'tests'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      timeout: 30000,
    });
    const js = spawnSync('node', ['--test', 'app/tests/app.test.js'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      timeout: 30000,
    });
    return {
      ok: py.status === 0 && js.status === 0,
      pythonPassed: py.status === 0,
      nodePassed: js.status === 0,
      pythonSummary: (py.stderr || py.stdout || '').trim().split('\n').slice(-3).join('\n'),
      nodeSummary: (js.stdout || js.stderr || '').trim().split('\n').slice(-6).join('\n'),
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleRequest(req) {
  if (!req || typeof req !== 'object') return;
  const { id, method, params } = req;

  // Notifications have no id and expect no response.
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      const result = await callTool(toolName, toolArgs);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: String((err && err.message) || 'Internal error') },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed);
    handleRequest(req);
  } catch {
    // Ignore malformed lines.
  }
});
