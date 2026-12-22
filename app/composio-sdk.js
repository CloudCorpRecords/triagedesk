/**
 * Official Composio SDK (@composio/core) integration for Triage Desk.
 *
 * Powers:
 *   1. Zero-friction OAuth onboarding for both workspaces:
 *        - `checkConnectionsWithSdk()` via `composio.connectedAccounts.list()`
 *        - `createConnectLink()` via `composio.toolkits.authorize()`
 *   2. The Small Business (Customer Inbox) workspace end to end:
 *        - Runtime Gmail tool discovery via `composio.tools.getRawComposioTools()`
 *        - Reading unread customer emails via `composio.tools.execute()`
 *        - Sorting by urgency + team using transparent, user-editable rules
 *        - Saving a Gmail draft via `composio.tools.execute()`
 *        - Pausing at the human Approval Gate before `GMAIL_SEND_EMAIL`
 *
 * Never logs or returns the user's API key.
 */

const { Composio } = require('@composio/core');

const DEFAULT_USER_ID = 'triage-user';

const DEFAULT_SMB_RULES = [
  {
    keywords: [
      'verification code', 'security code', 'login code', 'sign-in code', 'one-time code', 'passcode', 'otp', '2fa', 'verify your email', 'confirm your email',
      'no-reply', 'noreply', 'do-not-reply', 'donotreply', 'unsubscribe', 'newsletter', 'promo', 'save up to', '% off', 'holiday-party', 'clearance', 'flash sale', 'receipt', 'confirmation', 'digest', 'automated', 'mission advancement', 'donate', 'giving',
      '@mail.', '@em.', '@email.', '@news.', '@mg.', '@notify.',
    ],
    priority: 'P3',
    owner: 'Automated / Promo',
    note: 'Automated code, promo, or newsletter — no reply needed.',
    defaultExcluded: true,
    needsReply: false,
  },
  {
    keywords: ['urgent', 'asap', 'cancel', 'refund', 'complaint', 'broken', 'emergency', 'wrong order', 'missing'],
    priority: 'P1',
    owner: 'Owner / Manager',
    note: 'Time-sensitive customer issue — reply as soon as possible today.',
    needsReply: true,
  },
  {
    keywords: ['quote', 'price', 'booking', 'appointment', 'order', 'invoice', 'estimate', 'schedule', 'delivery'],
    priority: 'P2',
    owner: 'Sales & Orders',
    note: 'Customer inquiry or order request — worth replying to today.',
    needsReply: true,
  },
  {
    keywords: ['question', 'hours', 'menu', 'help', 'info', 'shipping', 'status'],
    priority: 'P2',
    owner: 'Customer Support',
    note: 'General customer question — quick helpful reply.',
    needsReply: true,
  },
];

const SAMPLE_SMB_EMAILS = [
  {
    id: 'sim_msg_1',
    number: 1,
    title: 'Urgent: Need to move Saturday wedding cake delivery to 11 AM',
    author: 'maya.patel@example.com',
    snippet: 'Hi! Our venue just moved setup earlier — can we change Saturday delivery from 2 PM to 11 AM?',
    labels: ['unread', 'customer'],
  },
  {
    id: 'sim_msg_2',
    number: 2,
    title: 'Quote request: 4 dozen cupcakes for Friday office party',
    author: 'david.chen@localoffice.example',
    snippet: 'Looking for a price quote and availability for 48 assorted cupcakes delivered Friday morning.',
    labels: ['unread', 'inquiry'],
  },
  {
    id: 'sim_msg_3',
    number: 3,
    title: 'Quick question about gluten-free pastries',
    author: 'sarah.k@example.com',
    snippet: 'Do you carry gluten-free muffins on weekdays or only by pre-order?',
    labels: ['unread'],
  },
  {
    id: 'sim_msg_4',
    number: 4,
    title: 'Receipt: Monthly flour & packaging supplier confirmation',
    author: 'billing@wholesalesupply.example',
    snippet: 'Your recurring order confirmation #88412 has been processed.',
    labels: ['unread', 'receipt'],
  },
];

function createClient(apiKey) {
  return new Composio({ apiKey: String(apiKey || '').trim() });
}

function classifySdkError(err) {
  const status = err && (err.status || err.statusCode || (err.cause && err.cause.status));
  const msg = String((err && err.message) || '').toLowerCase();
  if (status === 401 || msg.includes('401') || msg.includes('unauthorized') || msg.includes('invalid api key')) {
    return 'invalid_key';
  }
  if (status === 429 || msg.includes('429') || msg.includes('rate limit')) {
    return 'rate_limited';
  }
  if (msg.includes('fetch failed') || msg.includes('enotfound') || msg.includes('network') || msg.includes('timeout')) {
    return 'network_error';
  }
  return 'unknown';
}

function pickToolSlug(tools, exactNames, keywords) {
  const slugs = (Array.isArray(tools) ? tools : [])
    .map((t) => (t && typeof t === 'object' ? t.slug : t))
    .filter((s) => typeof s === 'string' && s);
  const byUpper = new Map(slugs.map((s) => [s.toUpperCase(), s]));
  for (const name of exactNames) {
    if (byUpper.has(name.toUpperCase())) return byUpper.get(name.toUpperCase());
  }
  for (const kw of keywords) {
    const matches = slugs.filter((s) => s.toUpperCase().includes(kw.toUpperCase()));
    if (matches.length) {
      matches.sort((a, b) => a.length - b.length || a.localeCompare(b));
      return matches[0];
    }
  }
  return null;
}

function extractAccountIdentity(account) {
  if (!account || typeof account !== 'object') return '';
  const data = account.data || {};
  const val = (account.state && account.state.val) || {};
  const candidates = [
    data.email,
    data.emailAddress,
    val.email,
    val.emailAddress,
    data.login,
    data.username,
    val.login,
    val.username,
    account.email,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

const identityCache = new Map();

async function fetchConnectedIdentity(composio, toolkit, userId, connectedAccountId) {
  const cacheKey = `${toolkit}:${connectedAccountId || userId}`;
  if (identityCache.has(cacheKey)) return identityCache.get(cacheKey);
  try {
    if (toolkit === 'gmail') {
      const res = await composio.tools.execute('GMAIL_GET_PROFILE', {
        userId,
        connectedAccountId,
        arguments: { user_id: 'me' },
        dangerouslySkipVersionCheck: true,
      });
      const d = (res && res.data) || {};
      const rd = d.response_data || d;
      const email = rd.emailAddress || rd.email || d.emailAddress || d.email;
      if (typeof email === 'string' && email.includes('@')) {
        const val = email.trim();
        identityCache.set(cacheKey, val);
        return val;
      }
    }
    if (toolkit === 'github') {
      const res = await composio.tools.execute('GITHUB_GET_THE_AUTHENTICATED_USER', {
        userId,
        connectedAccountId,
        arguments: {},
        dangerouslySkipVersionCheck: true,
      });
      const d = (res && res.data) || {};
      const rd = d.response_data || d.details || d;
      const login = rd.login || d.login;
      if (typeof login === 'string' && login.trim()) {
        const val = `@${login.trim()}`;
        identityCache.set(cacheKey, val);
        return val;
      }
    }
  } catch {
    // Non-fatal: fallback to userId or generic label.
  }
  return '';
}

/**
 * Verify the Composio key and check whether GitHub and Gmail are ACTIVE
 * using the official @composio/core SDK.
 */
async function checkConnectionsWithSdk(apiKey) {
  const trimmed = String(apiKey || '').trim();
  if (!trimmed) {
    return {
      ok: false,
      keyValid: false,
      github: false,
      gmail: false,
      userId: DEFAULT_USER_ID,
      accounts: {},
      accountUserIds: {},
      accountLabels: { github: '', gmail: '' },
      errorCode: 'missing_key',
    };
  }

  try {
    const composio = createClient(trimmed);
    // Use the SDK's underlying client so `user_id` is preserved alongside `id`
    // (the high-level Zod schema omits `user_id` from list responses).
    const response = await composio.client.connectedAccounts.list({ statuses: ['ACTIVE'] });
    const items = Array.isArray(response && response.items) ? response.items : [];

    let github = false;
    let gmail = false;
    let userId = DEFAULT_USER_ID;
    let adoptedUserId = false;
    const accounts = {};
    const accountUserIds = {};
    const accountLabels = { github: '', gmail: '' };
    const connectedAppsMap = new Map();

    for (const account of items) {
      if (!account || typeof account !== 'object') continue;
      const slug = String(
        (account.toolkit && account.toolkit.slug) ||
        account.toolkitSlug ||
        account.toolkit_slug ||
        ''
      ).toLowerCase();
      const status = String(account.status || '').toUpperCase();
      if (status !== 'ACTIVE' || !slug) continue;

      const acctUserId = account.userId || account.user_id || DEFAULT_USER_ID;
      accounts[slug] = account.id;
      accountUserIds[slug] = acctUserId;
      const featured = FEATURED_APPS.find((a) => a.slug === slug);
      connectedAppsMap.set(slug, {
        slug,
        name: (featured && featured.name) || (account.toolkit && account.toolkit.name) || slug,
        category: (featured && featured.category) || 'Connected App',
        identity: extractAccountIdentity(account) || '',
      });

      if (slug === 'github') {
        github = true;
        accountLabels.github = extractAccountIdentity(account) || accountLabels.github;
      }
      if (slug === 'gmail') {
        gmail = true;
        accountLabels.gmail = extractAccountIdentity(account) || accountLabels.gmail;
      }

      if ((slug === 'github' || slug === 'gmail') && acctUserId && !adoptedUserId) {
        userId = acctUserId;
        adoptedUserId = true;
      }
    }

    // Look up actual email / GitHub handle using each toolkit's own paired userId
    const lookups = [];
    if (gmail && !accountLabels.gmail) {
      lookups.push(
        fetchConnectedIdentity(composio, 'gmail', accountUserIds.gmail || userId, accounts.gmail).then((lbl) => {
          if (lbl) {
            accountLabels.gmail = lbl;
            if (connectedAppsMap.has('gmail')) connectedAppsMap.get('gmail').identity = lbl;
          }
        })
      );
    }
    if (github && !accountLabels.github) {
      lookups.push(
        fetchConnectedIdentity(composio, 'github', accountUserIds.github || userId, accounts.github).then((lbl) => {
          if (lbl) {
            accountLabels.github = lbl;
            if (connectedAppsMap.has('github')) connectedAppsMap.get('github').identity = lbl;
          }
        })
      );
    }
    if (lookups.length) {
      await Promise.all(lookups);
    }

    const connectedApps = Array.from(connectedAppsMap.values());

    return {
      ok: true,
      keyValid: true,
      github,
      gmail,
      userId,
      accounts,
      accountUserIds,
      accountLabels,
      connectedApps,
      viaSdk: true,
    };
  } catch (err) {
    const code = classifySdkError(err);
    return {
      ok: false,
      keyValid: code !== 'invalid_key',
      github: false,
      gmail: false,
      userId: DEFAULT_USER_ID,
      accounts: {},
      accountUserIds: {},
      accountLabels: { github: '', gmail: '' },
      errorCode: code,
    };
  }
}

/**
 * Generate a one-click hosted OAuth Connect Link for ANY Composio toolkit
 * (gmail, github, slack, googlecalendar, googlesheets, notion, linear, etc.)
 * using `composio.create()` -> `session.authorize(toolkit)`.
 */
async function createConnectLink(apiKey, toolkitSlug, userId = DEFAULT_USER_ID) {
  const trimmed = String(apiKey || '').trim();
  if (!trimmed) {
    return { ok: false, errorCode: 'missing_key' };
  }
  const toolkit = String(toolkitSlug || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!toolkit) {
    return { ok: false, errorCode: 'invalid_input' };
  }

  const uid = userId || DEFAULT_USER_ID;
  const composio = createClient(trimmed);
  let lastErr = null;

  try {
    const session = await composio.create(uid, { toolkits: [toolkit] });
    const req = await session.authorize(toolkit);
    const redirectUrl = req && (req.redirectUrl || req.redirect_url);
    if (redirectUrl && String(redirectUrl).startsWith('https://')) {
      return { ok: true, redirectUrl, toolkit, method: 'session.authorize' };
    }
  } catch (err) {
    lastErr = err;
  }

  try {
    const req = await composio.toolkits.authorize(uid, toolkit);
    const redirectUrl = req && (req.redirectUrl || req.redirect_url);
    if (redirectUrl && String(redirectUrl).startsWith('https://')) {
      return { ok: true, redirectUrl, toolkit, method: 'toolkits.authorize' };
    }
  } catch (err) {
    lastErr = err;
  }

  return {
    ok: false,
    errorCode: classifySdkError(lastErr),
    detail: lastErr && lastErr.message ? String(lastErr.message).slice(0, 200) : 'Could not create Connect Link.',
  };
}

const FEATURED_APPS = [
  { slug: 'gmail', name: 'Gmail', category: 'Email', desc: 'Read unread emails, create drafts, and send human-approved replies.' },
  { slug: 'github', name: 'GitHub', category: 'Engineering', desc: 'List open issues, pull requests, and repositories for your team.' },
  { slug: 'googlecalendar', name: 'Google Calendar', category: 'Scheduling', desc: 'Check availability and book customer appointments or team meetings.' },
  { slug: 'googlesheets', name: 'Google Sheets', category: 'Operations', desc: 'Log customer orders, leads, and triage reports into spreadsheets.' },
  { slug: 'slack', name: 'Slack', category: 'Messaging', desc: 'Notify your team channel when an urgent customer message arrives.' },
  { slug: 'notion', name: 'Notion', category: 'Docs & Wiki', desc: 'Save customer notes, SOPs, and daily triage logs to Notion.' },
  { slug: 'linear', name: 'Linear', category: 'Engineering', desc: 'Turn urgent bug reports into tracked Linear issues.' },
  { slug: 'stripe', name: 'Stripe', category: 'Payments', desc: 'Check customer payment status and recent invoices.' },
  { slug: 'hubspot', name: 'HubSpot', category: 'CRM', desc: 'Look up customer profiles and log support conversations.' },
  { slug: 'shopify', name: 'Shopify', category: 'E-Commerce', desc: 'Check order status and shipping updates for customer emails.' },
  { slug: 'trello', name: 'Trello', category: 'Project Boards', desc: 'Create cards for follow-ups and customer requests.' },
  { slug: 'jira', name: 'Jira', category: 'Engineering', desc: 'Route product bugs and customer tickets to Jira.' },
];

/**
 * List available Composio apps for the App Market with live connected status.
 */
async function listMarketplaceApps(apiKey, searchQuery = '') {
  const q = String(searchQuery || '').trim().toLowerCase();
  const connectedSlugs = new Set();

  if (apiKey && String(apiKey).trim()) {
    try {
      const composio = createClient(apiKey);
      const res = await composio.client.connectedAccounts.list({ statuses: ['ACTIVE'] });
      const items = Array.isArray(res && res.items) ? res.items : [];
      for (const acct of items) {
        const s = String((acct.toolkit && acct.toolkit.slug) || acct.toolkitSlug || acct.toolkit_slug || '').toLowerCase();
        if (s && String(acct.status || '').toUpperCase() === 'ACTIVE') connectedSlugs.add(s);
      }
    } catch {
      // Non-fatal: still show catalog.
    }
  }

  let catalog = FEATURED_APPS.map((a) => ({ ...a, connected: connectedSlugs.has(a.slug) }));

  // If user searches beyond the featured list and has a key, query Composio live!
  if (q && apiKey && String(apiKey).trim()) {
    try {
      const composio = createClient(apiKey);
      const liveToolkits = await composio.toolkits.get({ limit: 40 });
      const raw = Array.isArray(liveToolkits) ? liveToolkits : (liveToolkits && liveToolkits.items) || [];
      const seen = new Set(catalog.map((c) => c.slug));
      for (const tk of raw) {
        const slug = String((tk && tk.slug) || '').toLowerCase();
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        catalog.push({
          slug,
          name: (tk && tk.name) || slug,
          category: (tk && tk.meta && tk.meta.categories && tk.meta.categories[0]) || 'Composio App',
          desc: (tk && tk.meta && tk.meta.description) || `Connect ${slug} through Composio.`,
          connected: connectedSlugs.has(slug),
        });
      }
    } catch {
      // Keep curated catalog.
    }
  }

  if (q) {
    catalog = catalog.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.slug.toLowerCase().includes(q) ||
        a.category.toLowerCase().includes(q) ||
        a.desc.toLowerCase().includes(q)
    );
  }

  return { ok: true, apps: catalog, connectedCount: connectedSlugs.size };
}

/**
 * Pull live tools for any Composio app at runtime via @composio/core.
 */
async function listAppTools(apiKey, toolkitSlug) {
  const trimmed = String(apiKey || '').trim();
  const slug = String(toolkitSlug || '').trim().toLowerCase();
  if (!trimmed) return { ok: false, tools: [], errorCode: 'missing_key' };
  if (!slug) return { ok: false, tools: [], errorCode: 'invalid_input' };
  try {
    const composio = createClient(trimmed);
    const raw = await composio.tools.getRawComposioTools({ toolkits: [slug], limit: 20 });
    const list = (Array.isArray(raw) ? raw : []).map((t) => ({
      slug: (t && t.slug) || '',
      name: (t && (t.name || t.slug)) || '',
      description: String((t && t.description) || '').slice(0, 140),
    }));
    return { ok: true, tools: list, toolkit: slug };
  } catch (err) {
    return { ok: false, tools: [], errorCode: classifySdkError(err) };
  }
}

/**
 * Create a Gmail reply draft (or send after explicit human approval) for a
 * single email — mirroring Gemini's Gmail connector flow via @composio/core.
 */
async function executeReplyAction({ apiKey, action, to, subject, body, mode = 'live' }) {
  if (mode === 'sample') {
    return { ok: true, mode: 'sample', action, to, subject };
  }
  const status = await checkConnectionsWithSdk(apiKey);
  if (!status.keyValid) return { ok: false, errorCode: 'invalid_key' };
  if (!status.gmail) return { ok: false, errorCode: 'gmail_not_connected' };
  const gmailUserId = (status.accountUserIds && status.accountUserIds.gmail) || status.userId;
  const composio = createClient(apiKey);
  const toolSlug = action === 'send' ? 'GMAIL_SEND_EMAIL' : 'GMAIL_CREATE_EMAIL_DRAFT';
  try {
    await composio.tools.execute(toolSlug, {
      userId: gmailUserId,
      connectedAccountId: status.accounts.gmail,
      arguments: {
        recipient_email: to,
        subject,
        body,
      },
      dangerouslySkipVersionCheck: true,
    });
    return { ok: true, mode: 'live', action, toolSlug, to, subject };
  } catch (err) {
    return {
      ok: false,
      errorCode: classifySdkError(err),
      detail: String((err && err.message) || 'Could not complete Gmail action.'),
    };
  }
}

/**
 * Normalize Gmail messages returned by Composio into the same clean card shape
 * used across the Approval Gate.
 */
function extractTextField(val) {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') {
    if (typeof val.body === 'string') return val.body;
    if (typeof val.text === 'string') return val.text;
    if (typeof val.snippet === 'string') return val.snippet;
    if (typeof val.subject === 'string') return val.subject;
  }
  return '';
}

function cleanSenderName(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Unknown sender';
  const match = s.match(/^"?([^"<]+?)"?\s*<([^>]+)>$/);
  if (match) return match[1].trim() || match[2].trim();
  return s;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function extractEmailsFromPayload(payload, limit = 5) {
  const data = payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
  let rawList = [];
  if (Array.isArray(data)) {
    rawList = data;
  } else if (data && typeof data === 'object') {
    for (const key of ['messages', 'emails', 'items', 'results', 'details']) {
      if (Array.isArray(data[key])) {
        rawList = data[key];
        break;
      }
    }
    if (!rawList.length && data.response_data && typeof data.response_data === 'object') {
      const rd = data.response_data;
      for (const key of ['messages', 'emails', 'items', 'results', 'details']) {
        if (Array.isArray(rd[key])) {
          rawList = rd[key];
          break;
        }
      }
    }
  }

  return rawList.slice(0, limit).map((msg, idx) => {
    const rawSubject =
      extractTextField(msg && msg.subject) ||
      extractTextField(msg && msg.preview && msg.preview.subject) ||
      extractTextField(msg && msg.headers && msg.headers.Subject) ||
      '(No subject)';
    const rawSender =
      extractTextField(msg && msg.sender) ||
      extractTextField(msg && msg.from) ||
      extractTextField(msg && msg.headers && msg.headers.From) ||
      'Customer';
    const rawSnippet =
      extractTextField(msg && msg.snippet) ||
      extractTextField(msg && msg.preview) ||
      extractTextField(msg && msg.messageText) ||
      '';
    const cleanedSnippet = decodeHtmlEntities(rawSnippet)
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    const labelIds = Array.isArray(msg && msg.labelIds) ? msg.labelIds : [];
    return {
      id: (msg && (msg.messageId || msg.id)) || `msg_${idx + 1}`,
      number: idx + 1,
      title: decodeHtmlEntities(rawSubject).trim() || '(No subject)',
      author: cleanSenderName(rawSender),
      rawAuthor: rawSender,
      snippet: cleanedSnippet,
      labelIds,
      labels: ['gmail'],
      url: 'https://mail.google.com/mail/u/0/#inbox',
    };
  });
}

function triageCustomerEmails(emails, customRules = []) {
  const normalizedCustom = (Array.isArray(customRules) ? customRules : [])
    .filter((r) => r && r.keyword && String(r.keyword).trim())
    .map((r) => ({
      keywords: String(r.keyword)
        .split(',')
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean),
      priority: ['P1', 'P2', 'P3'].includes(r.priority) ? r.priority : 'P2',
      owner: String(r.owner || '').trim() || 'Owner / Manager',
      note: String(r.note || '').trim() || `Matched your rule for "${r.keyword}".`,
      defaultExcluded: false,
    }));

  const allRules = [...normalizedCustom, ...DEFAULT_SMB_RULES];

  return emails.map((email) => {
    const labelIds = Array.isArray(email.labelIds) ? email.labelIds : [];
    const isGmailPromoOrAuto = labelIds.some((l) =>
      ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS', 'SPAM'].includes(String(l).toUpperCase())
    );
    const haystack = `${email.title} ${email.snippet || ''} ${email.rawAuthor || email.author || ''}`.toLowerCase();
    for (const rule of allRules) {
      if (rule.keywords.some((kw) => kw && haystack.includes(kw))) {
        return {
          ...email,
          priority: rule.priority,
          owner: rule.owner,
          note: rule.note,
          included: !rule.defaultExcluded,
          needsReply: rule.needsReply !== undefined ? Boolean(rule.needsReply) : !rule.defaultExcluded,
          suggestedReply: '',
        };
      }
    }
    if (isGmailPromoOrAuto) {
      return {
        ...email,
        priority: 'P3',
        owner: 'Automated / Promo',
        note: 'Gmail categorized this as a promo or automated update — no reply needed.',
        included: false,
        needsReply: false,
        suggestedReply: '',
      };
    }
    return {
      ...email,
      priority: 'P2',
      owner: 'Owner / Manager',
      note: 'Unread message — worth a quick look.',
      included: true,
      needsReply: true,
      suggestedReply: '',
    };
  });
}

function formatSmbSummary(businessName, triaged) {
  const label = businessName || 'Your Business';
  const included = triaged.filter((i) => i.included !== false);
  const skipped = triaged.length - included.length;
  const lines = [
    `Morning Summary — ${label}`,
    `${included.length} message(s) need attention${skipped > 0 ? ` (${skipped} promo/automated skipped)` : ''}.`,
    '',
  ];
  if (!included.length) {
    lines.push('All clear — nothing urgent right now.');
    lines.push('');
  }
  for (const item of included) {
    const urgency = item.priority === 'P1' ? 'Urgent' : item.priority === 'P2' ? 'Normal' : 'Low';
    lines.push(`• [${urgency}] ${item.title}`);
    lines.push(`  From: ${item.author} · Assigned: ${item.owner}`);
    if (item.snippet) lines.push(`  "${item.snippet}"`);
    lines.push(`  Why: ${item.note}`);
    lines.push('');
  }
  lines.push('— Prepared by Triage Desk (approved by human before sending)');
  return lines.join('\n');
}

/**
 * Run the Small Business (Customer Inbox) flow using @composio/core SDK
 * (or clearly labelled sample data), stopping BEFORE send at the Approval Gate.
 */
async function startSmbInboxRun({
  apiKey,
  aiProvider = 'local',
  underkeelUrl = 'http://127.0.0.1:11435',
  localModel = 'qwen3:4b',
  fireworksKey = '',
  fireworksModel = '',
  businessDescription = '',
  tone = '',
  policyText = '',
  crmContacts = [],
  onAiUsage = null,
  mode = 'live',
  businessName = '',
  recipient = '',
  limit = 5,
  customRules = [],
  emit = () => {},
}) {
  const { triageEmailsWithAi } = require('./ai-engine');
  const isSample = mode === 'sample';
  const biz = String(businessName || '').trim() || (isSample ? 'Sunny Bakery (Sample)' : 'My Business');
  const toEmail = String(recipient || '').trim() || (isSample ? 'owner@sunnybakery.example' : '');

  if (!isSample && (!toEmail || !toEmail.includes('@'))) {
    emit({ type: 'error', errorCode: 'invalid_input', detail: 'Enter a valid summary email address.' });
    return null;
  }

  const trace = (stage, title, detail) => {
    emit({ type: 'trace', mode, stage, title, detail });
  };

  async function enrichWithFireworks(rawEmails, fallbackTriaged) {
    if (!aiProvider || aiProvider === 'off' || aiProvider === 'none' || !rawEmails.length) return fallbackTriaged;
    if (aiProvider === 'fireworks' && !fireworksKey) return fallbackTriaged;
    const ai = await triageEmailsWithAi({
      provider: aiProvider,
      underkeelUrl,
      localModel,
      fireworksKey,
      fireworksModel: fireworksModel || undefined,
      emails: rawEmails,
      businessProfile: { businessName: biz, businessDescription, tone },
      policyText,
      crmContacts,
      customRules,
    });
    if (!ai.ok || !Array.isArray(ai.results)) return fallbackTriaged;
    if (ai.usage && typeof onAiUsage === 'function') {
      onAiUsage(ai.usage);
    }
    const label = ai.provider === 'local' ? `Local AI (Underkeel · ${ai.model})` : `Fireworks AI (${ai.model})`;
    trace(
      'ai_triage',
      `${label} classified emails & drafted replies`,
      `${ai.results.length} email(s) analyzed (${ai.usage ? ai.usage.tokens : 0} tokens)`
    );
    const byIdx = new Map(ai.results.map((r) => [Number(r.index), r]));
    return fallbackTriaged.map((item, idx) => {
      const r = byIdx.get(idx);
      if (!r) return item;
      const prio = ['P1', 'P2', 'P3'].includes(r.priority) ? r.priority : item.priority;
      const needsReply = Boolean(r.needsReply);
      return {
        ...item,
        priority: prio,
        owner: (r.owner && String(r.owner).trim()) || item.owner,
        note: (r.why && String(r.why).trim()) || item.note,
        needsReply,
        included: needsReply && prio !== 'P3',
        suggestedReply: needsReply && typeof r.suggestedReply === 'string' ? r.suggestedReply.trim() : '',
        aiClassified: true,
        aiProvider: ai.provider,
      };
    });
  }

  if (isSample) {
    emit({ type: 'step', step: 'connecting' });
    trace('sdk', 'Composio SDK (@composio/core) — Sample mode', 'Simulated Gmail connection; no real account touched');
    emit({ type: 'step', step: 'fetching' });
    const rawSample = SAMPLE_SMB_EMAILS.slice(0, limit);
    trace('execute_gmail', 'Sample customer emails loaded', `${rawSample.length} fictional small-business emails`);
    emit({ type: 'step', step: 'sorting' });
    const baseTriaged = triageCustomerEmails(rawSample, customRules);
    const triaged = await enrichWithFireworks(rawSample, baseTriaged);
    emit({ type: 'step', step: 'drafting' });
    const subject = `Morning Customer Summary — ${biz}`;
    const body = formatSmbSummary(biz, triaged);
    trace('execute_draft', 'Sample Gmail draft prepared (unsent)', `To: ${toEmail}`);
    trace('gate', 'Paused at human approval gate', 'Waiting for explicit human OK before sending');

    emit({
      type: 'gate_waiting',
      workspace: 'smb',
      mode: 'sample',
      owner: biz,
      repo: 'Customer Inbox',
      recipient: toEmail,
      subject,
      body,
      draftId: 'draft_sim_smb',
      triaged,
    });

    return {
      workspace: 'smb',
      mode: 'sample',
      owner: biz,
      repo: 'Customer Inbox',
      recipient: toEmail,
      triagedCount: triaged.length,
      urgentCount: triaged.filter((i) => i.priority === 'P1').length,
      async finish(decision, editedSubject, editedBody) {
        const approved = decision === 'approve';
        if (approved) {
          emit({ type: 'step', step: 'sending' });
          trace('gate_result', 'Gate decision: APPROVED (sample)', `Subject: ${editedSubject || subject}`);
        } else {
          trace('gate_result', 'Gate decision: DENIED (sample)', 'Kept as draft');
        }
        const complete = {
          type: 'complete',
          workspace: 'smb',
          mode: 'sample',
          sent: approved,
          triagedCount: triaged.length,
          urgentCount: triaged.filter((i) => i.priority === 'P1').length,
          draftId: 'draft_sim_smb',
          recipient: toEmail,
          owner: biz,
          repo: 'Customer Inbox',
        };
        emit(complete);
        return complete;
      },
    };
  }

  // ---- REAL LIVE MODE via @composio/core SDK ----
  try {
    emit({ type: 'step', step: 'connecting' });
    const status = await checkConnectionsWithSdk(apiKey);
    if (!status.keyValid) {
      emit({ type: 'error', errorCode: status.errorCode || 'invalid_key' });
      return null;
    }
    if (!status.gmail) {
      emit({ type: 'error', errorCode: 'gmail_not_connected' });
      return null;
    }
    const gmailUserId = (status.accountUserIds && status.accountUserIds.gmail) || status.userId;
    trace(
      'auth',
      'Composio SDK verified active Gmail connection',
      `composio.connectedAccounts.list() -> userId=${gmailUserId}`
    );

    const composio = createClient(apiKey);
    const gmailTools = await composio.tools.getRawComposioTools({
      toolkits: ['gmail'],
      limit: 50,
    });
    trace(
      'search',
      'Runtime tool discovery via @composio/core',
      `composio.tools.getRawComposioTools({ toolkits: ['gmail'] }) -> ${Array.isArray(gmailTools) ? gmailTools.length : 0} tools`
    );

    const fetchSlug = pickToolSlug(
      gmailTools,
      ['GMAIL_FETCH_EMAILS', 'GMAIL_LIST_MESSAGES'],
      ['FETCH_EMAILS', 'LIST_MESSAGES']
    );
    const draftSlug = pickToolSlug(
      gmailTools,
      ['GMAIL_CREATE_EMAIL_DRAFT', 'GMAIL_CREATE_DRAFT'],
      ['CREATE_EMAIL_DRAFT', 'CREATE_DRAFT']
    );
    const sendSlug = pickToolSlug(
      gmailTools,
      ['GMAIL_SEND_EMAIL'],
      ['SEND_EMAIL']
    );

    if (!fetchSlug || !draftSlug || !sendSlug) {
      emit({
        type: 'error',
        errorCode: 'unknown',
        detail: 'Could not discover required Gmail tools in Composio.',
      });
      return null;
    }

    emit({ type: 'step', step: 'fetching' });
    // Search Primary human inbox first so promos/social/updates don't crowd out real messages.
    const primaryQuery = 'category:primary is:unread -category:promotions -category:social -category:updates';
    let fetchRes = null;
    let usedQuery = primaryQuery;
    try {
      const primaryRes = await composio.tools.execute(fetchSlug, {
        userId: gmailUserId,
        connectedAccountId: status.accounts.gmail,
        arguments: { query: primaryQuery, max_results: limit },
        dangerouslySkipVersionCheck: true,
      });
      const primaryEmails = extractEmailsFromPayload(primaryRes, limit);
      if (primaryEmails.length > 0) {
        fetchRes = primaryRes;
      }
    } catch {
      // Fall through to broader unread query.
    }

    if (!fetchRes) {
      usedQuery = 'is:unread';
      try {
        fetchRes = await composio.tools.execute(fetchSlug, {
          userId: gmailUserId,
          connectedAccountId: status.accounts.gmail,
          arguments: { query: 'is:unread', max_results: limit },
          dangerouslySkipVersionCheck: true,
        });
      } catch {
        fetchRes = await composio.tools.execute(fetchSlug, {
          userId: gmailUserId,
          connectedAccountId: status.accounts.gmail,
          arguments: { max_results: limit },
          dangerouslySkipVersionCheck: true,
        });
      }
    }

    const emails = extractEmailsFromPayload(fetchRes, limit);
    trace(
      'execute_gmail',
      `Executed ${fetchSlug} via @composio/core (${usedQuery})`,
      `Fetched ${emails.length} unread email(s)`
    );

    emit({ type: 'step', step: 'sorting' });
    const baseTriaged = triageCustomerEmails(emails, customRules);
    const triaged = await enrichWithFireworks(emails, baseTriaged);

    emit({ type: 'step', step: 'drafting' });
    const subject = `Morning Customer Summary — ${biz}`;
    const body = formatSmbSummary(biz, triaged);
    const draftRes = await composio.tools.execute(draftSlug, {
      userId: gmailUserId,
      connectedAccountId: status.accounts.gmail,
      arguments: {
        recipient_email: toEmail,
        subject,
        body,
      },
      dangerouslySkipVersionCheck: true,
    });
    const draftData = (draftRes && draftRes.data) || {};
    const draftId =
      (draftData.response_data && (draftData.response_data.id || draftData.response_data.draft_id)) ||
      draftData.id ||
      draftData.draft_id ||
      'created';

    trace(
      'execute_draft',
      `Executed ${draftSlug} (safe, unsent)`,
      `draft_id=${draftId} to ${toEmail}`
    );
    trace(
      'gate',
      'Paused at human approval gate',
      `Waiting for explicit human OK before calling ${sendSlug}`
    );

    emit({
      type: 'gate_waiting',
      workspace: 'smb',
      mode: 'live',
      owner: biz,
      repo: 'Customer Inbox',
      recipient: toEmail,
      subject,
      body,
      draftId,
      triaged,
    });

    return {
      workspace: 'smb',
      mode: 'live',
      owner: biz,
      repo: 'Customer Inbox',
      recipient: toEmail,
      triagedCount: triaged.length,
      urgentCount: triaged.filter((i) => i.priority === 'P1').length,
      async finish(decision, editedSubject, editedBody) {
        const approved = decision === 'approve';
        let sent = false;
        if (approved) {
          emit({ type: 'step', step: 'sending' });
          trace('gate_result', 'Gate decision: APPROVED by human', `Executing ${sendSlug} via @composio/core`);
          await composio.tools.execute(sendSlug, {
            userId: gmailUserId,
            connectedAccountId: status.accounts.gmail,
            arguments: {
              recipient_email: toEmail,
              subject: editedSubject || subject,
              body: editedBody || body,
            },
            dangerouslySkipVersionCheck: true,
          });
          sent = true;
          trace('execute_send', `Executed ${sendSlug}`, `Sent approved summary to ${toEmail}`);
        } else {
          trace('gate_result', 'Gate decision: DENIED by human', `${sendSlug} not called; draft stays in Gmail Drafts`);
        }
        const complete = {
          type: 'complete',
          workspace: 'smb',
          mode: 'live',
          sent,
          triagedCount: triaged.length,
          urgentCount: triaged.filter((i) => i.priority === 'P1').length,
          draftId,
          recipient: toEmail,
          owner: biz,
          repo: 'Customer Inbox',
        };
        emit(complete);
        return complete;
      },
    };
  } catch (err) {
    emit({
      type: 'error',
      errorCode: classifySdkError(err),
      detail: String((err && err.message) || 'Failed to run Customer Inbox triage.'),
    });
    return null;
  }
}

/**
 * List repositories from the user's connected GitHub account via @composio/core
 * using the exact paired GitHub userId + connectedAccountId.
 */
async function listGitHubReposWithSdk(apiKey) {
  const status = await checkConnectionsWithSdk(apiKey);
  if (!status.keyValid) return { ok: false, repos: [], errorCode: 'invalid_key' };
  if (!status.github) return { ok: false, repos: [], errorCode: 'github_not_connected' };

  const ghUserId = (status.accountUserIds && status.accountUserIds.github) || status.userId;
  const ghUsername = String((status.accountLabels && status.accountLabels.github) || '').replace(/^@/, '').trim();
  const composio = createClient(apiKey);

  const attempts = [
    { slug: 'GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER', args: { per_page: 30, sort: 'updated' } },
    { slug: 'GITHUB_REPOS_LIST_FOR_AUTHENTICATED_USER', args: { per_page: 30, sort: 'updated' } },
  ];
  if (ghUsername) {
    attempts.push({ slug: 'GITHUB_LIST_REPOSITORIES_FOR_A_USER', args: { username: ghUsername, per_page: 30, sort: 'updated' } });
  }

  let payload = null;
  let usedSlug = '';
  let lastErr = null;

  for (const att of attempts) {
    try {
      const res = await composio.tools.execute(att.slug, {
        userId: ghUserId,
        connectedAccountId: status.accounts.github,
        arguments: att.args,
        dangerouslySkipVersionCheck: true,
      });
      if (res && res.successful !== false) {
        payload = res;
        usedSlug = att.slug;
        break;
      }
    } catch (err) {
      lastErr = err;
    }
  }

  if (!payload) {
    return {
      ok: false,
      repos: [],
      errorCode: classifySdkError(lastErr),
      detail: String((lastErr && lastErr.message) || 'Could not list GitHub repositories.'),
    };
  }

  const data = payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
  let rawList = [];
  if (Array.isArray(data)) rawList = data;
  else if (data && typeof data === 'object') {
    for (const k of ['details', 'repositories', 'repos', 'items', 'results']) {
      if (Array.isArray(data[k])) { rawList = data[k]; break; }
    }
    if (!rawList.length && data.response_data) {
      const rd = data.response_data;
      if (Array.isArray(rd)) rawList = rd;
      else if (typeof rd === 'object') {
        for (const k of ['details', 'repositories', 'repos', 'items', 'results']) {
          if (Array.isArray(rd[k])) { rawList = rd[k]; break; }
        }
      }
    }
  }

  const repos = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    let owner = (item.owner && typeof item.owner === 'object' ? item.owner.login : item.owner) || '';
    let repo = item.name || '';
    if ((!owner || !repo) && typeof item.full_name === 'string' && item.full_name.includes('/')) {
      const parts = item.full_name.split('/');
      owner = owner || parts[0];
      repo = repo || parts[1];
    }
    if (owner && repo) {
      const fullName = `${owner}/${repo}`;
      if (!seen.has(fullName)) {
        seen.add(fullName);
        repos.push({ owner, repo, fullName, private: Boolean(item.private) });
      }
    }
  }

  return { ok: true, repos, slug: usedSlug };
}

/**
 * Extract calendar events from any known Composio Google Calendar response shape.
 * Returns an array of normalized events, or `null` if the envelope is unrecognized
 * (so callers never falsely claim "0 events" on an unknown response shape).
 */
function extractCalendarEvents(payload) {
  const d = (payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload) || {};
  if (Array.isArray(d)) return d;
  if (!d || typeof d !== 'object') return null;
  const rd = (d.response_data && typeof d.response_data === 'object') ? d.response_data : d;
  const raw = (
    Array.isArray(d.items) ? d.items :
    Array.isArray(d.events) ? d.events :
    Array.isArray(rd.items) ? rd.items :
    Array.isArray(rd.events) ? rd.events :
    Array.isArray(d.event_data && d.event_data.event_data) ? d.event_data.event_data :
    Array.isArray(rd.event_data && rd.event_data.event_data) ? rd.event_data.event_data :
    null
  );
  if (raw === null) return null;
  return raw.map((e) => ({
    summary: (e && e.summary) || '(untitled)',
    start: (e && e.start && (e.start.dateTime || e.start.date)) || '',
  }));
}

/**
 * Fetch real live Gmail Drafts directly from the user's connected Gmail account
 * via @composio/core (`GMAIL_LIST_DRAFTS`), returning full subject, recipient,
 * and body text so the in-app Drafts view matches Gmail online.
 */
async function listGmailDraftsWithSdk(apiKey, maxResults = 15) {
  const status = await checkConnectionsWithSdk(apiKey);
  if (!status.keyValid) return { ok: false, drafts: [], errorCode: 'invalid_key' };
  if (!status.gmail) return { ok: false, drafts: [], errorCode: 'gmail_not_connected' };

  const gmailUserId = (status.accountUserIds && status.accountUserIds.gmail) || status.userId;
  const composio = createClient(apiKey);

  try {
    const res = await composio.tools.execute('GMAIL_LIST_DRAFTS', {
      userId: gmailUserId,
      connectedAccountId: status.accounts.gmail,
      arguments: { max_results: maxResults, verbose: true },
      dangerouslySkipVersionCheck: true,
    });

    const data = (res && res.data) || {};
    const rd = (data.response_data && typeof data.response_data === 'object') ? data.response_data : data;
    const rawList =
      Array.isArray(data.drafts) ? data.drafts :
      Array.isArray(rd.drafts) ? rd.drafts :
      Array.isArray(data.items) ? data.items :
      Array.isArray(rd.items) ? rd.items :
      Array.isArray(data) ? data : [];

    const drafts = [];
    for (const item of rawList.slice(0, maxResults)) {
      if (!item || typeof item !== 'object') continue;
      const draftId = item.id || item.draft_id || (item.message && item.message.id) || '';
      const msg = item.message && typeof item.message === 'object' ? item.message : item;
      const headers = {};
      if (Array.isArray(msg.payload && msg.payload.headers)) {
        for (const h of msg.payload.headers) {
          if (h && h.name) headers[String(h.name).toLowerCase()] = h.value || '';
        }
      }
      const subject = decodeHtmlEntities(
        extractTextField(item.subject) ||
        extractTextField(msg.subject) ||
        extractTextField(item.preview && item.preview.subject) ||
        headers.subject ||
        '(No subject)'
      ).trim();
      const recipient = (
        extractTextField(item.to) ||
        extractTextField(msg.to) ||
        headers.to ||
        ''
      ).trim();
      const body = decodeHtmlEntities(
        extractTextField(item.messageText) ||
        extractTextField(msg.messageText) ||
        extractTextField(item.body) ||
        extractTextField(msg.body) ||
        extractTextField(item.preview) ||
        extractTextField(msg.snippet) ||
        extractTextField(item.snippet) ||
        ''
      ).trim();

      drafts.push({
        id: `gmail_${draftId || Math.random().toString(36).slice(2, 8)}`,
        draftId,
        source: 'gmail',
        workspace: subject.toLowerCase().includes('github') ? 'enterprise' : 'smb',
        mode: 'live',
        sent: false,
        subject: subject || '(No subject)',
        recipient,
        body,
        timestamp: item.messageTimestamp || msg.messageTimestamp || new Date().toISOString(),
      });
    }

    return { ok: true, drafts };
  } catch (err) {
    return {
      ok: false,
      drafts: [],
      errorCode: classifySdkError(err),
      detail: String((err && err.message) || 'Could not load Gmail drafts.'),
    };
  }
}

module.exports = {
  checkConnectionsWithSdk,
  createConnectLink,
  startSmbInboxRun,
  triageCustomerEmails,
  extractEmailsFromPayload,
  extractCalendarEvents,
  listMarketplaceApps,
  listAppTools,
  executeReplyAction,
  listGitHubReposWithSdk,
  listGmailDraftsWithSdk,
};
