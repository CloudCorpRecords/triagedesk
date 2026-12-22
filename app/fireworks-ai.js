/**
 * Fireworks AI client for intelligent email triage & contextual reply drafting.
 *
 * Uses Fireworks' OpenAI-compatible Chat Completions endpoint via Node's native
 * `fetch` (zero extra dependencies). Never logs or returns the user's API key.
 */

const FIREWORKS_URL = 'https://api.fireworks.ai/inference/v1/chat/completions';
const FIREWORKS_MODELS_URL = 'https://api.fireworks.ai/inference/v1/models';
const DEFAULT_MODEL = 'accounts/fireworks/models/llama-v3p3-70b-instruct';

const CURATED_FIREWORKS_MODELS = [
  { id: 'accounts/fireworks/models/llama-v3p3-70b-instruct', label: 'Llama 3.3 70B Instruct (Fast & Reliable)' },
  { id: 'accounts/fireworks/models/deepseek-v3', label: 'DeepSeek V3 (Strong Reasoning)' },
  { id: 'accounts/fireworks/models/qwen3-235b-a22b', label: 'Qwen 3 235B (Flagship Agentic)' },
  { id: 'accounts/fireworks/models/qwen3-30b-a3b', label: 'Qwen 3 30B A3B (Fast & Cheap)' },
  { id: 'accounts/fireworks/models/llama4-maverick-instruct-basic', label: 'Llama 4 Maverick Instruct' },
];

// Approximate Fireworks serverless pricing ($0.90 / 1M tokens)
const COST_PER_MILLION_TOKENS = 0.90;

function estimateTokenCost(totalTokens) {
  return Number((((Number(totalTokens) || 0) / 1_000_000) * COST_PER_MILLION_TOKENS).toFixed(6));
}

/**
 * Verify a Fireworks API key via GET /v1/models (0 tokens) and return live
 * available chat models for the dropdown.
 */
async function verifyFireworksKey(apiKey) {
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, errorCode: 'missing_key', detail: 'Paste your Fireworks key first.' };
  try {
    const resp = await fetch(FIREWORKS_MODELS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
    });
    if (resp.status === 401 || resp.status === 403) {
      return { ok: false, errorCode: 'invalid_key', detail: 'Fireworks rejected that API key (HTTP 401). Double-check you copied the full key.' };
    }
    if (!resp.ok) {
      return { ok: false, errorCode: 'unknown', detail: `Fireworks returned HTTP ${resp.status}.` };
    }
    const json = await resp.json();
    const raw = Array.isArray(json && json.data) ? json.data : [];
    const seen = new Set();
    const models = [];

    // Prefer live chat-capable serverless models from Fireworks
    for (const m of raw) {
      const id = m && m.id;
      if (typeof id !== 'string' || !id || seen.has(id)) continue;
      if (m.supports_chat === false) continue;
      if (/embed|whisper|flux|sdxl|rerank|audio|image|vision-only/i.test(id)) continue;
      seen.add(id);
      const shortName = id.replace(/^accounts\/fireworks\/models\//, '');
      const isPreferred = /(deepseek|qwen|llama)/i.test(shortName);
      models.push({ id, label: shortName, _pref: isPreferred ? 0 : 1 });
    }
    models.sort((a, b) => a._pref - b._pref || a.label.localeCompare(b.label));
    const cleaned = models.map(({ id, label }) => ({ id, label }));

    if (!cleaned.length) {
      CURATED_FIREWORKS_MODELS.forEach((c) => cleaned.push(c));
    }

    return { ok: true, models: cleaned.slice(0, 60) };
  } catch (err) {
    return { ok: false, errorCode: 'network_error', detail: String((err && err.message) || 'Could not reach Fireworks AI.') };
  }
}

async function testFireworksModel(apiKey, model = DEFAULT_MODEL) {
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, detail: 'Save a Fireworks API key first.' };
  const start = Date.now();
  try {
    const resp = await fetch(FIREWORKS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: model || DEFAULT_MODEL,
        messages: [{ role: 'user', content: 'Reply with just OK.' }],
        max_tokens: 8,
        temperature: 0,
      }),
    });
    const ms = Date.now() - start;
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      return { ok: false, detail: `HTTP ${resp.status}: ${txt.slice(0, 140) || 'Model test failed'}` };
    }
    const data = await resp.json();
    const tokens = (data && data.usage && data.usage.total_tokens) || 10;
    return { ok: true, ms, tokens, cost: estimateTokenCost(tokens) };
  } catch (err) {
    return { ok: false, detail: String((err && err.message) || 'Network error') };
  }
}

/**
 * Classify a batch of emails with Fireworks AI using the user's Business Profile
 * and Mini-CRM contacts, and draft genuine human replies ONLY for emails that
 * actually need a reply.
 */
async function triageEmailsWithFireworks({
  apiKey,
  model = DEFAULT_MODEL,
  emails = [],
  businessProfile = {},
  crmContacts = [],
  customRules = [],
}) {
  const key = String(apiKey || '').trim();
  if (!key || !emails.length) {
    return { ok: false, results: null, usage: null };
  }

  const crmByEmail = new Map();
  for (const c of Array.isArray(crmContacts) ? crmContacts : []) {
    if (c && c.email) crmByEmail.set(String(c.email).toLowerCase(), c);
  }

  const compactEmails = emails.map((e, i) => {
    const emailAddr = extractEmail(e.rawAuthor || e.author);
    const crm = emailAddr ? crmByEmail.get(emailAddr.toLowerCase()) : null;
    return {
      index: i,
      from: e.rawAuthor || e.author || '',
      subject: e.title || '',
      snippet: (e.snippet || '').slice(0, 220),
      gmailLabels: e.labelIds || [],
      crmMatch: crm ? { name: crm.name, company: crm.company, note: crm.note } : null,
    };
  });

  const bizName = businessProfile.businessName || 'this business';
  const bizDesc = businessProfile.businessDescription || 'a small business';
  const bizTone = businessProfile.tone || 'warm, concise, and helpful';
  const rulesText = (Array.isArray(customRules) && customRules.length)
    ? customRules.map((r) => `- If mentions "${r.keyword}" -> ${r.priority} (${r.owner})`).join('\n')
    : 'None';

  const systemPrompt = [
    `You are an intelligent morning inbox triage assistant for "${bizName}" (${bizDesc}).`,
    `Your job is to separate REAL human/customer emails from spam, promos, newsletters, donation blasts, receipts, and 2FA/verification codes.`,
    `Rules:`,
    `1. Automated emails (verification codes, OTP, receipts, newsletters, charity blasts, marketing promos, no-reply senders) MUST be priority "P3", category "automated" or "promo", needsReply: false, and suggestedReply: "".`,
    `2. Real human/customer messages needing urgent action (cancellations, refunds, broken orders, angry customers, urgent deadlines) -> priority "P1", needsReply: true.`,
    `3. Real human inquiries, quotes, bookings, normal questions -> priority "P2", needsReply: true.`,
    `4. When needsReply is true, write a short, natural, genuinely helpful reply in a ${bizTone} tone using the business details and any crmMatch context. Never use robotic placeholders like "[Insert X]".`,
    `5. Custom user rules (honour these when relevant):\n${rulesText}`,
    `Respond ONLY with valid JSON: {"items":[{"index":0,"priority":"P1|P2|P3","category":"customer|inquiry|promo|automated|newsletter","needsReply":true|false,"owner":"short team/role","why":"1 plain sentence explaining why","suggestedReply":"string or empty"}]}.`,
  ].join('\n');

  try {
    const resp = await fetch(FIREWORKS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: model || DEFAULT_MODEL,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify({ emails: compactEmails }) },
        ],
      }),
    });

    if (!resp.ok) {
      return { ok: false, results: null, errorCode: resp.status === 401 ? 'invalid_key' : 'unknown' };
    }

    const data = await resp.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    const totalTokens = (data && data.usage && data.usage.total_tokens) || 0;
    const parsed = JSON.parse(content || '{}');
    const items = Array.isArray(parsed.items) ? parsed.items : [];

    return {
      ok: true,
      results: items,
      usage: {
        tokens: totalTokens,
        cost: estimateTokenCost(totalTokens),
        model: model || DEFAULT_MODEL,
      },
    };
  } catch {
    return { ok: false, results: null, usage: null };
  }
}

function extractEmail(raw) {
  const s = String(raw || '');
  const m = s.match(/<([^>]+@[^>]+)>/);
  if (m) return m[1].trim();
  const m2 = s.match(/[^\s<>]+@[^\s<>]+/);
  return m2 ? m2[0].trim() : '';
}

module.exports = {
  DEFAULT_MODEL,
  CURATED_FIREWORKS_MODELS,
  verifyFireworksKey,
  testFireworksModel,
  triageEmailsWithFireworks,
};
