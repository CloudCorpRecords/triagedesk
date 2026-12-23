const { app, BrowserWindow, ipcMain, nativeImage, safeStorage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const ICON_PATH = path.join(__dirname, 'assets', 'icon.png');
const {
  checkConnectionsWithSdk,
  createConnectLink,
  startSmbInboxRun,
  extractCalendarEvents,
  listMarketplaceApps,
  listAppTools,
  executeReplyAction,
  listGitHubReposWithSdk,
  listGmailDraftsWithSdk,
} = require('./composio-sdk');
const { verifyFireworksKey, testFireworksModel, CURATED_FIREWORKS_MODELS, DEFAULT_MODEL: DEFAULT_FIREWORKS_MODEL } = require('./fireworks-ai');
const {
  DEFAULT_UNDERKEEL_URL,
  DEFAULT_LOCAL_MODEL,
  getUnderkeelStatus,
  downloadLocalModel,
  chatComplete,
  enrichEnterpriseGateEvent,
} = require('./ai-engine');
const { removeAppDataDirs } = require('./reset-app-data');
const { readSecret, writeSecret } = require('./secret-store');

const BRIDGE_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'bridge.py')
  : path.join(__dirname, 'bridge.py');
const PYTHON_CMD = process.platform === 'win32' ? 'python' : 'python3';

let mainWindow = null;
let activeRunProc = null;
let activeSmbRun = null;
let lastGateDraft = null;

function getDataDir() {
  const dir = app.getPath('userData');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getSettingsPath() {
  return path.join(getDataDir(), 'settings.json');
}

function getKeyPath() {
  return path.join(getDataDir(), 'composio.key');
}

function getFireworksKeyPath() {
  return path.join(getDataDir(), 'fireworks.key');
}

function getCrmPath() {
  return path.join(getDataDir(), 'crm.json');
}

function getPolicyPath() {
  return path.join(getDataDir(), 'policy.md');
}

const LOCKED_GUARDRAILS = [
  'Never send any email without explicit human approval.',
  'Never reveal, log, or include API keys, passwords, or private tokens.',
  'Never fabricate calendar events, emails, or GitHub issues when a lookup fails.',
];

const DEFAULT_PLAYBOOK = [
  '- Tone: warm, concise, and direct (keep replies under 4 sentences).',
  '- Treat automated CRM notifications, CI/CD failure alerts, and newsletters as Low priority (no reply needed).',
  '- Flag real customer questions, cancellations, and speaking/guest invitations as Needs Attention.',
  '- Never promise discounts or deadlines unless explicitly listed in my business profile.',
].join('\n');

function readPolicy() {
  let playbook = DEFAULT_PLAYBOOK;
  try {
    const raw = fs.readFileSync(getPolicyPath(), 'utf8').trim();
    if (raw) playbook = raw;
  } catch {
    // Use default starter playbook.
  }
  return {
    lockedGuardrails: LOCKED_GUARDRAILS,
    playbook,
  };
}

function writePlaybook(text) {
  const clean = String(text || '').trim() || DEFAULT_PLAYBOOK;
  fs.writeFileSync(getPolicyPath(), clean + '\n', 'utf8');
  return readPolicy();
}

function appendPlaybookRule(ruleLine) {
  const cleanRule = String(ruleLine || '').trim().replace(/^[-*•]\s*/, '');
  if (!cleanRule) return readPolicy();
  const current = readPolicy().playbook;
  const next = `${current}\n- ${cleanRule}`;
  return writePlaybook(next);
}

function readCrm() {
  try {
    const raw = fs.readFileSync(getCrmPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveCrmContact(contact) {
  const email = String((contact && contact.email) || '').trim().toLowerCase();
  if (!email || !email.includes('@')) return readCrm();
  const list = readCrm().filter((c) => String(c.email || '').toLowerCase() !== email);
  list.unshift({
    email,
    name: String((contact && contact.name) || '').trim(),
    company: String((contact && contact.company) || '').trim(),
    note: String((contact && contact.note) || '').trim(),
    updatedAt: new Date().toISOString(),
  });
  fs.writeFileSync(getCrmPath(), JSON.stringify(list, null, 2), 'utf8');
  return list;
}

function deleteCrmContact(email) {
  const target = String(email || '').trim().toLowerCase();
  const list = readCrm().filter((c) => String(c.email || '').toLowerCase() !== target);
  fs.writeFileSync(getCrmPath(), JSON.stringify(list, null, 2), 'utf8');
  return list;
}

function saveSecretFile(filePath, secret) {
  return writeSecret(filePath, secret, safeStorage);
}

// Returns the saved secret, '' when none is saved, or null when a saved
// secret exists but cannot be read on this machine (for example when the
// OS keychain entry that protects it is gone). It never returns
// ciphertext as if it were the secret.
function readSecretFile(filePath) {
  const res = readSecret(filePath, safeStorage);
  return res.state === 'unreadable' ? null : res.value;
}

function secretFileUnreadable(filePath) {
  return readSecret(filePath, safeStorage).state === 'unreadable';
}

function getHistoryPath() {
  return path.join(getDataDir(), 'history.json');
}

function getUsagePath() {
  return path.join(getDataDir(), 'usage.json');
}

const FREE_TIER_MONTHLY_CALLS = 20000;
const OVERAGE_COST_PER_CALL = 0.00025; // $0.25 per 1,000 tool calls over free tier

function currentMonthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function readUsage() {
  const month = currentMonthKey();
  try {
    const raw = fs.readFileSync(getUsagePath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.month === month) {
      return parsed;
    }
  } catch {
    // Initialize fresh month tracker.
  }
  return {
    month,
    totalCalls: 0,
    liveCalls: 0,
    sampleCalls: 0,
    byApp: {},
    recent: [],
    lastUpdated: new Date().toISOString(),
  };
}

function buildUsageSummary(data) {
  const overageCalls = Math.max(0, (data.liveCalls || 0) - FREE_TIER_MONTHLY_CALLS);
  const composioCost = Number((overageCalls * OVERAGE_COST_PER_CALL).toFixed(4));
  const aiCost = Number((data.aiCost || 0).toFixed(4));
  const estimatedCost = Number((composioCost + aiCost).toFixed(4));
  const freeRemaining = Math.max(0, FREE_TIER_MONTHLY_CALLS - (data.liveCalls || 0));
  const freePercentUsed = Math.min(100, Number((((data.liveCalls || 0) / FREE_TIER_MONTHLY_CALLS) * 100).toFixed(2)));
  return {
    ...data,
    aiTokens: data.aiTokens || 0,
    aiCalls: data.aiCalls || 0,
    aiCost,
    composioCost,
    freeTierLimit: FREE_TIER_MONTHLY_CALLS,
    freeRemaining,
    freePercentUsed,
    estimatedCost,
    costPerThousandOverFree: 0.25,
  };
}

function recordAiUsage(tokens, cost) {
  const data = readUsage();
  data.aiTokens = (data.aiTokens || 0) + (Number(tokens) || 0);
  data.aiCalls = (data.aiCalls || 0) + 1;
  data.aiCost = Number(((data.aiCost || 0) + (Number(cost) || 0)).toFixed(6));
  data.lastUpdated = new Date().toISOString();
  fs.writeFileSync(getUsagePath(), JSON.stringify(data, null, 2), 'utf8');
  return buildUsageSummary(data);
}

function recordUsage(appSlug, actionName, mode = 'live') {
  const data = readUsage();
  const appKey = String(appSlug || 'composio').toLowerCase();
  data.totalCalls += 1;
  if (mode === 'live') data.liveCalls += 1;
  else data.sampleCalls += 1;
  data.byApp[appKey] = (data.byApp[appKey] || 0) + 1;
  data.recent.unshift({
    timestamp: new Date().toISOString(),
    app: appKey,
    action: actionName,
    mode,
  });
  data.recent = data.recent.slice(0, 25);
  data.lastUpdated = new Date().toISOString();
  fs.writeFileSync(getUsagePath(), JSON.stringify(data, null, 2), 'utf8');
  return buildUsageSummary(data);
}

function readHistory() {
  try {
    const raw = fs.readFileSync(getHistoryPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function appendHistory(entry) {
  const list = readHistory();
  list.unshift({
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    ...entry,
  });
  const trimmed = list.slice(0, 20);
  fs.writeFileSync(getHistoryPath(), JSON.stringify(trimmed, null, 2), 'utf8');
  return trimmed;
}

const DEFAULT_SETTINGS = {
  workspace: 'enterprise',
  aiProvider: 'off',
  underkeelUrl: DEFAULT_UNDERKEEL_URL,
  localModel: DEFAULT_LOCAL_MODEL,
  businessName: '',
  businessDescription: '',
  tone: 'warm, concise, and helpful',
  fireworksModel: DEFAULT_FIREWORKS_MODEL,
  owner: '',
  repo: '',
  recipient: '',
  limit: 5,
  customRules: [],
  teams: {
    auth: 'Security & Login',
    cli: 'App & Tools',
    bug: 'Product & Bugs',
    docs: 'Help & Docs',
    default: 'General Team',
  },
};

function readSettings() {
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      teams: { ...DEFAULT_SETTINGS.teams, ...(parsed.teams || {}) },
    };
  } catch {
    return { ...DEFAULT_SETTINGS, teams: { ...DEFAULT_SETTINGS.teams } };
  }
}

function writeSettings(next) {
  const current = readSettings();
  const merged = {
    ...current,
    ...next,
    teams: { ...current.teams, ...(next.teams || {}) },
  };
  fs.writeFileSync(getSettingsPath(), JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function saveApiKey(key) {
  return writeSecret(getKeyPath(), key, safeStorage);
}

// Same contract as readSecretFile: the saved key, '' when none is saved,
// or null when the saved key cannot be read on this machine.
function readApiKey() {
  const res = readSecret(getKeyPath(), safeStorage);
  return res.state === 'unreadable' ? null : res.value;
}

function hasApiKey() {
  return Boolean(readApiKey());
}

async function runBridgeCheck(overrideKey = null) {
  const apiKey = overrideKey !== null ? String(overrideKey).trim() : readApiKey();
  if (!apiKey) {
    return { ok: false, keyValid: false, github: false, gmail: false, errorCode: 'missing_key' };
  }
  // Use the official @composio/core SDK directly.
  return checkConnectionsWithSdk(apiKey);
}

function denyAndCloseActiveRun() {
  if (activeSmbRun) {
    const smb = activeSmbRun;
    activeSmbRun = null;
    try {
      smb.finish('deny');
    } catch {
      // Ignore cleanup errors.
    }
  }
  if (!activeRunProc) return;
  const proc = activeRunProc;
  activeRunProc = null;
  try {
    if (proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.write(JSON.stringify({ decision: 'deny' }) + '\n');
      proc.stdin.end();
    }
  } catch {
    // Ignore write errors on already-closed stdin.
  }
  setTimeout(() => {
    try {
      if (!proc.killed) proc.kill();
    } catch {
      // Ignore if already exited.
    }
  }, 500);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1060,
    height: 780,
    minWidth: 860,
    minHeight: 620,
    icon: ICON_PATH,
    backgroundColor: '#FAF9F6',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('focus', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window-focused');
    }
  });

  mainWindow.on('closed', () => {
    denyAndCloseActiveRun();
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock && fs.existsSync(ICON_PATH)) {
    app.dock.setIcon(nativeImage.createFromPath(ICON_PATH));
  }
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  denyAndCloseActiveRun();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---- IPC Handlers ----

ipcMain.handle('get-state', async () => {
  return {
    hasApiKey: hasApiKey(),
    apiKeyUnreadable: secretFileUnreadable(getKeyPath()),
    hasFireworksKey: Boolean(readSecretFile(getFireworksKeyPath())),
    fireworksKeyUnreadable: secretFileUnreadable(getFireworksKeyPath()),
    settings: readSettings(),
    history: readHistory(),
    crm: readCrm(),
    policy: readPolicy(),
    usage: buildUsageSummary(readUsage()),
    platform: process.platform,
  };
});

ipcMain.handle('get-policy', async () => readPolicy());
ipcMain.handle('save-policy', async (_event, playbookText) => writePlaybook(playbookText));
ipcMain.handle('reset-policy', async () => writePlaybook(DEFAULT_PLAYBOOK));

ipcMain.handle('save-fireworks-key', async (_event, key) => {
  const trimmed = String(key || '').trim();
  if (!trimmed) return { ok: false, errorCode: 'missing_key', detail: 'Paste your Fireworks key first.' };
  const check = await verifyFireworksKey(trimmed);
  if (check.ok) {
    saveSecretFile(getFireworksKeyPath(), trimmed);
    const current = readSettings();
    const validIds = new Set((check.models || []).map((m) => m.id));
    if (!current.fireworksModel || !validIds.has(current.fireworksModel)) {
      const firstModel = (check.models && check.models[0] && check.models[0].id) || DEFAULT_FIREWORKS_MODEL;
      writeSettings({ fireworksModel: firstModel });
    }
    return { ok: true, models: check.models, usage: buildUsageSummary(readUsage()) };
  }
  return check;
});

ipcMain.handle('list-fireworks-models', async () => {
  const key = readSecretFile(getFireworksKeyPath());
  if (!key) return { ok: true, models: CURATED_FIREWORKS_MODELS, live: false };
  const check = await verifyFireworksKey(key);
  if (check.ok) {
    const current = readSettings();
    const validIds = new Set((check.models || []).map((m) => m.id));
    if (check.models.length && (!current.fireworksModel || !validIds.has(current.fireworksModel))) {
      writeSettings({ fireworksModel: check.models[0].id });
    }
    return { ok: true, models: check.models, live: true };
  }
  return { ok: true, models: CURATED_FIREWORKS_MODELS, live: false };
});

ipcMain.handle('test-fireworks-model', async (_event, modelId) => {
  const key = readSecretFile(getFireworksKeyPath());
  if (key === null) {
    return { ok: false, errorCode: 'key_unreadable', detail: 'Your saved Fireworks key could not be read on this computer. Paste it again to reconnect.' };
  }
  const settings = readSettings();
  const target = modelId || settings.fireworksModel || DEFAULT_FIREWORKS_MODEL;
  const res = await testFireworksModel(key, target);
  if (res.ok) {
    res.usage = recordAiUsage(res.tokens, res.cost);
  }
  return res;
});

ipcMain.handle('clear-fireworks-key', async () => {
  saveSecretFile(getFireworksKeyPath(), '');
  return { ok: true };
});

ipcMain.handle('save-crm-contact', async (_event, contact) => {
  return saveCrmContact(contact);
});

ipcMain.handle('delete-crm-contact', async (_event, email) => {
  return deleteCrmContact(email);
});

ipcMain.handle('get-underkeel-status', async () => {
  const settings = readSettings();
  return getUnderkeelStatus(settings.underkeelUrl || DEFAULT_UNDERKEEL_URL);
});

ipcMain.handle('download-local-model', async (_event, modelId) => {
  return downloadLocalModel(modelId, (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('model-download-progress', progress);
    }
  });
});

ipcMain.handle('ask-assistant', async (_event, payload) => {
  const settings = readSettings();
  const apiKey = readApiKey();
  const fwKey = readSecretFile(getFireworksKeyPath());
  const text = typeof payload === 'string' ? payload.trim() : String((payload && payload.text) || '').trim();
  const historyMsgs = (payload && Array.isArray(payload.history)) ? payload.history.slice(-8) : [];
  if (!text) return { ok: false, detail: 'Type a message first.' };

  const low = text.toLowerCase();

  // ---- Built-in Direct Composio Control Commands (work even when AI is Off!) ----
  // 1. Connect any Composio app in plain English ("connect slack", "add notion", "set up stripe")
  const connectMatch = low.match(/\b(?:connect|add|setup|set up|link|enable)\s+([a-z0-9\s-]{2,24})/);
  if (connectMatch) {
    const rawTarget = connectMatch[1].trim().replace(/\s+app$/, '').replace(/\s+for me$/, '');
    const aliasMap = {
      'gmail': 'gmail',
      'email': 'gmail',
      'github': 'github',
      'google calendar': 'googlecalendar',
      'calendar': 'googlecalendar',
      'google sheets': 'googlesheets',
      'sheets': 'googlesheets',
      'slack': 'slack',
      'notion': 'notion',
      'linear': 'linear',
      'stripe': 'stripe',
      'hubspot': 'hubspot',
      'shopify': 'shopify',
      'trello': 'trello',
      'jira': 'jira',
    };
    const slug = aliasMap[rawTarget] || rawTarget.replace(/\s+/g, '');
    if (slug && slug.length >= 2 && slug.length <= 24 && !['a', 'an', 'the', 'new', 'rule', 'my', 'it', 'ai', 'local'].includes(slug)) {
      if (!apiKey) {
        return { ok: true, text: 'Add your Composio key in Settings first, then tell me which app to connect!', action: { type: 'open_settings' } };
      }
      const status = await checkConnectionsWithSdk(apiKey);
      const uid = (status.accountUserIds && status.accountUserIds[slug]) || status.userId || 'triage-user';
      const link = await createConnectLink(apiKey, slug, uid);
      if (link.ok && link.redirectUrl) {
        await shell.openExternal(link.redirectUrl);
        return {
          ok: true,
          text: `I opened the ${rawTarget} sign-in screen through Composio for you. Click Allow in your browser and it will appear in your Workspace automatically!`,
          action: { type: 'refresh_connections' },
        };
      }
      return {
        ok: true,
        text: `I couldn't open a direct link for "${rawTarget}" (${link.detail || 'try searching in App Market'}). Opening the App Market so you can connect it there.`,
        action: { type: 'open_apps', query: rawTarget },
      };
    }
  }

  // 2. Add a plain-English sorting rule ("add rule refund -> urgent" or "if email mentions billing mark urgent")
  const ruleMatch = text.match(/(?:add\s+(?:a\s+)?rule|if\s+(?:an?\s+)?(?:email|message|issue)\s+mentions?)\s+["']?([a-z0-9,\s-]{2,40})["']?\s*(?:->|as|mark(?:\s+it)?|to)\s*(urgent|normal|low)/i);
  if (ruleMatch) {
    const keyword = ruleMatch[1].trim();
    const prioWord = ruleMatch[2].toLowerCase();
    const priority = prioWord === 'urgent' ? 'P1' : prioWord === 'low' ? 'P3' : 'P2';
    const nextRules = [...(settings.customRules || []), { keyword, priority, owner: 'Owner / Manager' }];
    writeSettings({ customRules: nextRules });
    return {
      ok: true,
      text: `Done! Added a sorting rule: any message mentioning "${keyword}" will be marked ${prioWord.toUpperCase()} (${priority}).`,
      action: { type: 'reload_settings' },
    };
  }

  // 2b. Update AI Policy / Guardrail right from chat ("add policy: ...", "remember policy: ...", "update guardrail: ...")
  const policyMatch = text.match(/^(?:add|remember|update|set)\s+(?:a\s+)?(?:policy|guardrail|playbook|concept)\s*:?\s+(.{4,240})$/i);
  if (policyMatch) {
    const ruleText = policyMatch[1].trim();
    const updated = appendPlaybookRule(ruleText);
    return {
      ok: true,
      text: `Added to your AI Playbook ✓ ("${ruleText}"). I'll follow this guardrail on every future triage and reply.`,
      policy: updated,
      action: { type: 'policy_updated', policy: updated },
    };
  }
  if (/\bopen\s+(?:policies|policy|guardrails|playbook)\b/.test(low)) {
    return { ok: true, text: 'Opening your AI Policies & Guardrails.', action: { type: 'open_policies' } };
  }

  // 3. Switch workspace or trigger triage run
  if (/\b(?:switch|change|go)\b.*\bsmall business\b|\binbox mode\b/.test(low)) {
    writeSettings({ workspace: 'smb' });
    return { ok: true, text: 'Switched to Small Business (Customer Inbox) mode.', action: { type: 'switch_workspace', workspace: 'smb' } };
  }
  if (/\b(?:switch|change|go)\b.*\b(?:product team|enterprise|github mode)\b/.test(low)) {
    writeSettings({ workspace: 'enterprise' });
    return { ok: true, text: 'Switched to Product Team (GitHub + Gmail) mode.', action: { type: 'switch_workspace', workspace: 'enterprise' } };
  }
  if (/\b(?:run|start)\b.*\b(?:triage|morning|sort)\b/.test(low)) {
    return { ok: true, text: 'Starting your morning triage now — remember, nothing sends without your OK.', action: { type: 'start_run', mode: 'live' } };
  }
  if (/\bopen\s+(?:app\s*market|apps)\b/.test(low)) {
    return { ok: true, text: 'Opening the Composio App Market.', action: { type: 'open_apps' } };
  }
  if (/\bopen\s+settings\b/.test(low)) {
    return { ok: true, text: 'Opening Settings.', action: { type: 'open_settings' } };
  }

  // Respect explicit AI opt-in: never silently load local models when AI is Off
  const provider = settings.aiProvider || 'off';
  if (provider === 'off') {
    return {
      ok: true,
      text: 'AI chat is currently Off (using 0 RAM and $0). You can still tell me commands like "Connect Slack", "Add a rule for refund -> urgent", or "Run morning triage" — or turn on Local (Underkeel) or Cloud (Fireworks) in Settings → AI Engine for full conversational AI.',
      action: { type: 'show_enable_ai_hint' },
    };
  }

  // Gather lightweight live context from connected Composio apps when relevant
  let liveContext = [];
  if (apiKey) {
    try {
      const status = await checkConnectionsWithSdk(apiKey);
      const appNames = (status.connectedApps || []).map((a) => a.name).join(', ') || 'none';
      liveContext.push(`Connected Composio apps: ${appNames}.`);

      if (status.gmail && (low.includes('email') || low.includes('inbox') || low.includes('gmail') || low.includes('message') || low.includes('find') || low.includes('search') || low.includes('from'))) {
        const { Composio } = require('@composio/core');
        const c = new Composio({ apiKey });
        const gmUser = (status.accountUserIds && status.accountUserIds.gmail) || status.userId;

        // If an LLM is active, let it craft a smart Gmail search query (e.g., "from:Brendan" or "category:primary is:unread")
        let gmailQuery = 'category:primary is:unread';
        const plan = await chatComplete({
          provider,
          underkeelUrl: settings.underkeelUrl || DEFAULT_UNDERKEEL_URL,
          localModel: settings.localModel || DEFAULT_LOCAL_MODEL,
          fireworksKey: fwKey,
          fireworksModel: settings.fireworksModel,
          maxTokens: 40,
          messages: [
            {
              role: 'system',
              content: 'Convert the user request into a concise Gmail search query string ONLY (no quotes, no explanation). Examples: "find emails from Brendan" -> from:Brendan, "summarize unread emails" -> category:primary is:unread, "receipts this month" -> receipt newer_than:30d.',
            },
            { role: 'user', content: text },
          ],
        });
        if (plan.ok && plan.text && plan.text.length < 120 && !plan.text.includes('\n')) {
          gmailQuery = plan.text.replace(/^["']|["']$/g, '').trim() || gmailQuery;
          if (plan.usage) recordAiUsage(plan.usage.tokens, plan.usage.cost);
        }

        let r = await c.tools.execute('GMAIL_FETCH_EMAILS', {
          userId: gmUser,
          connectedAccountId: status.accounts.gmail,
          arguments: { query: gmailQuery, max_results: 8 },
          dangerouslySkipVersionCheck: true,
        });
        recordUsage('gmail', 'GMAIL_FETCH_EMAILS', 'live');
        let msgs = ((r && r.data && (r.data.messages || r.data.emails)) || []).slice(0, 8);
        if (!msgs.length && gmailQuery !== 'is:unread') {
          r = await c.tools.execute('GMAIL_FETCH_EMAILS', {
            userId: gmUser,
            connectedAccountId: status.accounts.gmail,
            arguments: { query: 'is:unread', max_results: 8 },
            dangerouslySkipVersionCheck: true,
          });
          msgs = ((r && r.data && (r.data.messages || r.data.emails)) || []).slice(0, 8);
        }
        liveContext.push(`Gmail search ("${gmailQuery}") returned ${msgs.length} email(s): ` + msgs.map((m) => `"${m.subject || '(no subject)'}" from ${m.sender || m.from || 'unknown'}`).join('; '));
      }

      if (status.accounts && status.accounts.googlecalendar && (low.includes('calendar') || low.includes('meeting') || low.includes('schedule') || low.includes('today') || low.includes('event'))) {
        const { Composio } = require('@composio/core');
        const c = new Composio({ apiKey });
        const calUser = (status.accountUserIds && status.accountUserIds.googlecalendar) || status.userId;
        const now = new Date();
        const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
        const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 23, 59, 59);
        const calArgs = {
          calendar_id: 'primary',
          timeMin: startOfDay.toISOString(),
          timeMax: endOfDay.toISOString(),
          single_events: true,
          order_by: 'startTime',
          max_results: 15,
        };
        let calRes = null;
        let calErr = '';
        for (const slug of ['GOOGLECALENDAR_EVENTS_LIST', 'GOOGLECALENDAR_FIND_EVENT']) {
          try {
            const r = await c.tools.execute(slug, {
              userId: calUser,
              connectedAccountId: status.accounts.googlecalendar,
              arguments: calArgs,
              dangerouslySkipVersionCheck: true,
            });
            if (r && r.successful !== false) {
              calRes = r;
              recordUsage('googlecalendar', slug, 'live');
              break;
            }
          } catch (e) {
            calErr = String((e && e.message) || e);
          }
        }
        if (calRes) {
          const evs = extractCalendarEvents(calRes);
          if (evs === null) {
            const keys = Object.keys((calRes && calRes.data) || {}).join(', ');
            liveContext.push(`Google Calendar returned an unrecognized shape (keys: ${keys}) — do NOT tell the user their calendar is empty.`);
          } else if (evs.length === 0) {
            liveContext.push(`Today (${now.toDateString()}): 0 events found on primary Google Calendar.`);
          } else {
            const lines = evs.slice(0, 12).map((e) => `"${e.summary}"${e.start ? ` at ${e.start}` : ''}`);
            liveContext.push(`Today & tomorrow (${now.toDateString()}) Google Calendar events (${evs.length}): ${lines.join('; ')}`);
          }
        } else {
          liveContext.push(`Google Calendar lookup failed (${calErr || 'unknown error'}) — tell the user honestly that you couldn't read their calendar right now; do NOT say it is empty.`);
        }
      }
    } catch {
      // Non-fatal: still answer with available context.
    }
  }

  const currentPolicy = readPolicy();
  const systemPrompt = [
    `You are Triage Desk, a calm, plain-English assistant for "${settings.businessName || 'this user'}" (${settings.businessDescription || 'everyday work'}).`,
    `LOCKED GUARDRAILS (NEVER VIOLATE):\n${currentPolicy.lockedGuardrails.map((g) => `- ${g}`).join('\n')}`,
    `USER PLAYBOOK & POLICIES (FOLLOW CLOSELY):\n${currentPolicy.playbook}`,
    `Be concise, warm, and clear — zero developer jargon.`,
    `You can also tell the user they can say "Connect Slack", "Add policy: <rule>", or "Run morning triage" to control Triage Desk directly.`,
    liveContext.length ? `Live context from connected Composio apps:\n${liveContext.join('\n')}` : '',
  ].filter(Boolean).join('\n\n');

  const chatMessages = [
    { role: 'system', content: systemPrompt },
    ...historyMsgs.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'),
    { role: 'user', content: text },
  ];

  const res = await chatComplete({
    provider,
    underkeelUrl: settings.underkeelUrl || DEFAULT_UNDERKEEL_URL,
    localModel: settings.localModel || DEFAULT_LOCAL_MODEL,
    fireworksKey: fwKey,
    fireworksModel: settings.fireworksModel,
    messages: chatMessages,
  });

  if (res.ok && res.usage) {
    recordAiUsage(res.usage.tokens, res.usage.cost);
  }
  return {
    ...res,
    usage: buildUsageSummary(readUsage()),
  };
});

ipcMain.handle('get-usage', async () => {
  return buildUsageSummary(readUsage());
});

ipcMain.handle('reset-usage', async () => {
  const fresh = {
    month: currentMonthKey(),
    totalCalls: 0,
    liveCalls: 0,
    sampleCalls: 0,
    byApp: {},
    recent: [],
    lastUpdated: new Date().toISOString(),
  };
  fs.writeFileSync(getUsagePath(), JSON.stringify(fresh, null, 2), 'utf8');
  return buildUsageSummary(fresh);
});

ipcMain.handle('list-marketplace-apps', async (_event, search) => {
  const apiKey = readApiKey();
  return listMarketplaceApps(apiKey, search || '');
});

ipcMain.handle('list-app-tools', async (_event, toolkitSlug) => {
  const apiKey = readApiKey();
  if (apiKey) recordUsage(toolkitSlug, 'discover_tools', 'live');
  return listAppTools(apiKey, toolkitSlug);
});

ipcMain.handle('reply-action', async (_event, payload) => {
  const apiKey = readApiKey();
  const mode = payload && payload.mode === 'sample' ? 'sample' : 'live';
  const action = payload && payload.action === 'send' ? 'send' : 'draft';
  const res = await executeReplyAction({
    apiKey,
    action,
    to: payload.to,
    subject: payload.subject,
    body: payload.body,
    mode,
  });
  if (res && res.ok) {
    res.usage = recordUsage('gmail', action === 'send' ? 'GMAIL_SEND_EMAIL' : 'GMAIL_CREATE_EMAIL_DRAFT', mode);
    if (payload.entryId) {
      const list = readHistory();
      const idx = list.findIndex((e) => e.id === payload.entryId);
      if (idx !== -1) {
        list[idx].subject = payload.subject;
        list[idx].body = payload.body;
        if (action === 'send') list[idx].sent = true;
        fs.writeFileSync(getHistoryPath(), JSON.stringify(list, null, 2), 'utf8');
      }
      res.history = list;
    } else {
      res.history = appendHistory({
        workspace: 'reply',
        mode,
        target: `Reply to ${payload.to}`,
        triagedCount: 1,
        sent: action === 'send',
        recipient: payload.to || '',
        subject: payload.subject || '',
        body: payload.body || '',
      });
    }
  }
  return res;
});

ipcMain.handle('batch-send-drafts', async (_event, payload) => {
  const apiKey = readApiKey();
  const mode = payload && payload.mode === 'sample' ? 'sample' : 'live';
  const drafts = Array.isArray(payload && payload.drafts) ? payload.drafts : [];
  let sentCount = 0;
  let failedCount = 0;

  for (const d of drafts) {
    if (!d || !d.to || !d.to.includes('@') || !d.body || !String(d.body).trim()) continue;
    const res = await executeReplyAction({
      apiKey,
      action: 'send',
      to: d.to,
      subject: d.subject || 'Re: Your message',
      body: d.body,
      mode,
    });
    if (res && res.ok) {
      sentCount += 1;
      recordUsage('gmail', 'GMAIL_SEND_EMAIL', mode);
      appendHistory({
        workspace: 'reply',
        mode,
        target: `Reply to ${d.to}`,
        triagedCount: 1,
        sent: true,
        recipient: d.to,
        subject: d.subject || 'Re: Your message',
        body: d.body,
      });
    } else {
      failedCount += 1;
    }
  }

  return {
    ok: sentCount > 0 || failedCount === 0,
    sentCount,
    failedCount,
    history: readHistory(),
    usage: buildUsageSummary(readUsage()),
  };
});

ipcMain.handle('clear-history', async () => {
  fs.writeFileSync(getHistoryPath(), '[]', 'utf8');
  return [];
});

ipcMain.handle('reset-app-data', async () => {
  denyAndCloseActiveRun();
  return removeAppDataDirs([app.getPath('userData')]);
});

ipcMain.handle('update-draft-entry', async (_event, payload) => {
  const list = readHistory();
  const idx = list.findIndex((e) => e.id === payload.id);
  if (idx !== -1) {
    if (typeof payload.subject === 'string') list[idx].subject = payload.subject;
    if (typeof payload.body === 'string') list[idx].body = payload.body;
    if (typeof payload.recipient === 'string') list[idx].recipient = payload.recipient;
    if (typeof payload.sent === 'boolean') list[idx].sent = payload.sent;
    fs.writeFileSync(getHistoryPath(), JSON.stringify(list, null, 2), 'utf8');
  }
  return list;
});

ipcMain.handle('delete-draft-entry', async (_event, id) => {
  const list = readHistory().filter((e) => e.id !== id);
  fs.writeFileSync(getHistoryPath(), JSON.stringify(list, null, 2), 'utf8');
  return list;
});

ipcMain.handle('list-gmail-drafts', async () => {
  const apiKey = readApiKey();
  if (!apiKey) return { ok: false, drafts: [], errorCode: 'missing_key' };
  const res = await listGmailDraftsWithSdk(apiKey, 15);
  if (res && res.ok) {
    recordUsage('gmail', 'GMAIL_LIST_DRAFTS', 'live');
    res.usage = buildUsageSummary(readUsage());
  }
  return res;
});

ipcMain.handle('save-api-key', async (_event, key) => {
  const trimmed = String(key || '').trim();
  if (!trimmed) {
    return { ok: false, keyValid: false, github: false, gmail: false, errorCode: 'missing_key' };
  }
  const check = await runBridgeCheck(trimmed);
  if (check.keyValid) {
    saveApiKey(trimmed);
  }
  return check;
});

ipcMain.handle('clear-api-key', async () => {
  saveApiKey('');
  return { ok: true };
});

ipcMain.handle('check-connections', async () => {
  return runBridgeCheck();
});

ipcMain.handle('connect-toolkit', async (_event, toolkit) => {
  const apiKey = readApiKey();
  if (!apiKey) {
    return { ok: false, errorCode: 'missing_key' };
  }
  const status = await checkConnectionsWithSdk(apiKey);
  const toolkitUserId = (status.accountUserIds && status.accountUserIds[toolkit]) || status.userId || 'triage-user';
  const link = await createConnectLink(apiKey, toolkit, toolkitUserId);
  if (link.ok && link.redirectUrl) {
    await shell.openExternal(link.redirectUrl);
    return { ok: true, openedDirectLink: true, method: link.method };
  }
  return {
    ok: false,
    openedDirectLink: false,
    errorCode: link.errorCode || 'unknown',
    detail: link.detail || '',
  };
});

ipcMain.handle('list-repos', async () => {
  const apiKey = readApiKey();
  if (!apiKey) {
    return { ok: false, repos: [], errorCode: 'missing_key' };
  }
  const res = await listGitHubReposWithSdk(apiKey);
  if (res && res.ok) {
    recordUsage('github', res.slug || 'GITHUB_LIST_REPOS', 'live');
  }
  return res;
});

ipcMain.handle('save-settings', async (_event, settings) => {
  return writeSettings(settings);
});

ipcMain.handle('open-external', async (_event, url) => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') {
      await shell.openExternal(url);
      return { ok: true };
    }
  } catch {
    // Ignore invalid URLs.
  }
  return { ok: false };
});

ipcMain.handle('start-run', async (_event, options) => {
  denyAndCloseActiveRun();

  const settings = readSettings();
  const mode = options && options.mode === 'sample' ? 'sample' : 'live';
  const workspace = options && options.workspace === 'smb' ? 'smb' : 'enterprise';
  const apiKey = mode === 'live' ? readApiKey() : '';

  const forwardRunEvent = (ev) => {
    if (ev && ev.type === 'gate_waiting') {
      lastGateDraft = {
        subject: ev.subject || '',
        body: ev.body || '',
        recipient: ev.recipient || '',
      };
    }
    if (ev && ev.type === 'trace') {
      const stage = ev.stage || '';
      if (stage.startsWith('execute_github')) recordUsage('github', 'GITHUB_ISSUES_LIST_FOR_REPO', mode);
      else if (stage.startsWith('execute_gmail')) recordUsage('gmail', 'GMAIL_FETCH_EMAILS', mode);
      else if (stage.startsWith('execute_draft')) recordUsage('gmail', 'GMAIL_CREATE_EMAIL_DRAFT', mode);
      else if (stage.startsWith('execute_send')) recordUsage('gmail', 'GMAIL_SEND_EMAIL', mode);
      else if (stage === 'search') recordUsage('composio', 'tool_discovery', mode);
    }
    if (ev && ev.type === 'complete') {
      const history = appendHistory({
        workspace: ev.workspace || workspace,
        mode: ev.mode || mode,
        target: ev.workspace === 'smb' ? ev.owner : `${ev.owner}/${ev.repo}`,
        triagedCount: ev.triagedCount || 0,
        sent: Boolean(ev.sent),
        recipient: ev.recipient || (lastGateDraft && lastGateDraft.recipient) || '',
        subject: (lastGateDraft && lastGateDraft.subject) || `Summary — ${ev.owner}`,
        body: (lastGateDraft && lastGateDraft.body) || '',
      });
      ev.history = history;
      ev.usage = buildUsageSummary(readUsage());
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('run-event', ev);
    }
  };

  // Enterprise (GitHub) board: when the user has turned a provider on,
  // enrich the gate event with AI-written reasons at the app layer. The
  // bridge blocks waiting for the gate decision, so holding this one
  // event until enrichment finishes cannot reorder the run. Any failure
  // forwards the original event (rules reasons) untouched, and a run
  // cancelled mid-enrichment never surfaces a stale gate.
  const emitToRenderer = (ev) => {
    const aiProvider = settings.aiProvider || 'off';
    const canEnrich = ev && ev.type === 'gate_waiting' && ev.workspace === 'enterprise'
      && aiProvider !== 'off' && Array.isArray(ev.triaged) && ev.triaged.length > 0;
    if (!canEnrich) {
      forwardRunEvent(ev);
      return;
    }
    enrichEnterpriseGateEvent(ev, {
      aiProvider,
      underkeelUrl: settings.underkeelUrl || DEFAULT_UNDERKEEL_URL,
      localModel: settings.localModel || DEFAULT_LOCAL_MODEL,
      fireworksKey: aiProvider === 'fireworks' ? readSecretFile(getFireworksKeyPath()) : '',
      fireworksModel: settings.fireworksModel,
      onUsage: (u) => recordAiUsage(u.tokens, u.cost),
      onTrace: (stage, title, detail) => forwardRunEvent({ type: 'trace', mode, stage, title, detail }),
    }).then((enriched) => {
      if (activeRunProc === proc) forwardRunEvent(enriched);
    }).catch(() => {
      if (activeRunProc === proc) forwardRunEvent(ev);
    });
  };

  // Workspace 1: Small Business (Customer Inbox) — runs directly on @composio/core SDK + AI Engine (only if user opted in)
  if (workspace === 'smb') {
    activeSmbRun = await startSmbInboxRun({
      apiKey,
      aiProvider: settings.aiProvider || 'off',
      underkeelUrl: settings.underkeelUrl || DEFAULT_UNDERKEEL_URL,
      localModel: settings.localModel || DEFAULT_LOCAL_MODEL,
      fireworksKey: readSecretFile(getFireworksKeyPath()),
      fireworksModel: settings.fireworksModel,
      businessDescription: settings.businessDescription,
      tone: settings.tone,
      policyText: readPolicy().playbook,
      crmContacts: readCrm(),
      onAiUsage: (u) => recordAiUsage(u.tokens, u.cost),
      mode,
      businessName: settings.businessName,
      recipient: settings.recipient,
      limit: settings.limit || 5,
      customRules: settings.customRules || [],
      emit: emitToRenderer,
    });
    return { started: Boolean(activeSmbRun) };
  }

  // Workspace 2: Product & Enterprise (GitHub + Gmail) — runs triage.py via bridge.py
  const env = { ...process.env, PYTHONUNBUFFERED: '1' };
  if (apiKey) {
    env.COMPOSIO_API_KEY = apiKey;
  } else {
    delete env.COMPOSIO_API_KEY;
  }

  const proc = spawn(PYTHON_CMD, [BRIDGE_PATH, 'run'], { env });
  activeRunProc = proc;

  let buffer = '';
  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line);
          parsed.workspace = 'enterprise';
          emitToRenderer(parsed);
        } catch {
          // Ignore non-JSON lines.
        }
      }
      newlineIndex = buffer.indexOf('\n');
    }
  });

  proc.on('error', () => {
    if (activeRunProc === proc) activeRunProc = null;
    emitToRenderer({
      type: 'error',
      errorCode: 'python_missing',
    });
  });

  proc.on('close', () => {
    if (activeRunProc === proc) activeRunProc = null;
  });

  const payload = {
    mode,
    owner: settings.owner,
    repo: settings.repo,
    recipient: settings.recipient,
    limit: settings.limit || 5,
    teams: settings.teams,
    customRules: settings.customRules || [],
  };

  proc.stdin.write(JSON.stringify(payload) + '\n');
  return { started: true };
});

ipcMain.handle('gate-decision', async (_event, payload) => {
  const decision = typeof payload === 'string' ? payload : (payload && payload.decision);
  const safeDecision = decision === 'approve' ? 'approve' : 'deny';
  const editedSubject = payload && typeof payload === 'object' ? payload.subject : undefined;
  const editedBody = payload && typeof payload === 'object' ? payload.body : undefined;
  if (lastGateDraft) {
    if (typeof editedSubject === 'string' && editedSubject.trim()) lastGateDraft.subject = editedSubject;
    if (typeof editedBody === 'string' && editedBody.trim()) lastGateDraft.body = editedBody;
  }

  if (activeSmbRun) {
    const smb = activeSmbRun;
    activeSmbRun = null;
    await smb.finish(safeDecision, editedSubject, editedBody);
    return { ok: true };
  }

  if (!activeRunProc || !activeRunProc.stdin || activeRunProc.stdin.destroyed) {
    return { ok: false };
  }
  const msg = { decision: safeDecision };
  if (safeDecision === 'approve') {
    if (typeof editedSubject === 'string' && editedSubject.trim()) {
      msg.subject = editedSubject;
    }
    if (typeof editedBody === 'string' && editedBody.trim()) {
      msg.body = editedBody;
    }
  }
  activeRunProc.stdin.write(JSON.stringify(msg) + '\n');
  activeRunProc.stdin.end();
  return { ok: true };
});

ipcMain.handle('cancel-run', async () => {
  denyAndCloseActiveRun();
  return { ok: true };
});
