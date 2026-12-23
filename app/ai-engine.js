/**
 * Unified AI Engine for Triage Desk:
 *   - Local LLM via Underkeel Inference (http://127.0.0.1:11435, $0.00 / private)
 *     with 1-click HuggingFace GGUF downloads into ~/.underkeel/models/
 *   - Cloud LLM via Fireworks AI (OpenAI-compatible)
 *
 * Powers both:
 *   1. Smart email spam/2FA filtering + contextual reply drafting
 *   2. The plain-English Workspace Assistant across connected Composio apps
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const FIREWORKS_URL = 'https://api.fireworks.ai/inference/v1/chat/completions';
const DEFAULT_FIREWORKS_MODEL = 'accounts/fireworks/models/llama-v3p3-70b-instruct';
const DEFAULT_UNDERKEEL_URL = 'http://127.0.0.1:11435';
const DEFAULT_LOCAL_MODEL = 'qwen3:4b';
const COST_PER_MILLION_TOKENS = 0.90;

const RECOMMENDED_LOCAL_MODELS = [
  {
    id: 'qwen3:4b',
    name: 'Qwen 3 4B (Recommended)',
    filename: 'Qwen3-4B-Q4_K_M.gguf',
    sizeLabel: '2.5 GB',
    license: 'Apache 2.0',
    desc: 'Best compact open-source model for tool calling, spam detection, and smart replies.',
    url: 'https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf',
  },
  {
    id: 'phi4:mini',
    name: 'Phi-4 Mini (3.8B)',
    filename: 'microsoft_Phi-4-mini-instruct-Q4_K_M.gguf',
    sizeLabel: '2.5 GB',
    license: 'MIT',
    desc: 'MIT-licensed, crisp structured JSON and fast reasoning on 8 GB laptops.',
    url: 'https://huggingface.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF/resolve/main/microsoft_Phi-4-mini-instruct-Q4_K_M.gguf',
  },
  {
    id: 'gemma3:4b',
    name: 'Gemma 3 4B',
    filename: 'google_gemma-3-4b-it-Q4_K_M.gguf',
    sizeLabel: '2.5 GB',
    license: 'Apache 2.0',
    desc: 'Warm, natural writing tone — great for drafting customer replies.',
    url: 'https://huggingface.co/bartowski/google_gemma-3-4b-it-GGUF/resolve/main/google_gemma-3-4b-it-Q4_K_M.gguf',
  },
  {
    id: 'llama3.2:3b',
    name: 'Llama 3.2 3B',
    filename: 'Llama-3.2-3B-Instruct-Q4_K_M.gguf',
    sizeLabel: '2.0 GB',
    license: 'Llama 3.2',
    desc: 'Lightweight and fast for smaller laptops.',
    url: 'https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/main/Llama-3.2-3B-Instruct-Q4_K_M.gguf',
  },
  {
    id: 'qwen3:0.6b',
    name: 'Qwen 3 0.6B (Ultra-Light)',
    filename: 'Qwen3-0.6B-Q8_0.gguf',
    sizeLabel: '0.6 GB',
    license: 'Apache 2.0',
    desc: 'Runs comfortably on older or low-memory devices.',
    url: 'https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q8_0.gguf',
  },
];

function getUnderkeelModelsDir() {
  return path.join(os.homedir(), '.underkeel', 'models');
}

function estimateCost(provider, totalTokens) {
  if (provider === 'local') return 0;
  return Number((((Number(totalTokens) || 0) / 1_000_000) * COST_PER_MILLION_TOKENS).toFixed(6));
}

function stripThinkingTags(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function detectDeviceAndRecommendation() {
  const ramGb = Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
  const arch = process.arch === 'arm64' ? 'Apple Silicon / ARM64' : process.arch;
  const cores = (os.cpus() || []).length;
  let recommendedId = 'qwen3:4b';
  let reason = 'Plenty of memory for fast 4B tool calling and smart triage.';
  if (ramGb < 8) {
    recommendedId = 'qwen3:0.6b';
    reason = 'Ultra-light 0.6B model fits comfortably on low-RAM devices.';
  } else if (ramGb < 16) {
    recommendedId = 'llama3.2:3b';
    reason = 'Fast 3B model leaves plenty of breathing room on 8–12 GB laptops.';
  }
  return { ramGb, arch, cores, recommendedId, reason };
}

/**
 * Check if Underkeel Inference is reachable and which models are installed.
 */
async function getUnderkeelStatus(baseUrl = DEFAULT_UNDERKEEL_URL) {
  const cleanUrl = String(baseUrl || DEFAULT_UNDERKEEL_URL).replace(/\/+$/, '');
  const modelsDir = getUnderkeelModelsDir();
  const device = detectDeviceAndRecommendation();
  let filesOnDisk = [];
  try {
    filesOnDisk = fs.readdirSync(modelsDir).filter((f) => f.endsWith('.gguf'));
  } catch {
    filesOnDisk = [];
  }

  let online = false;
  let serverModels = [];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const resp = await fetch(`${cleanUrl}/v1/models`, { signal: controller.signal });
    clearTimeout(timer);
    if (resp.ok) {
      online = true;
      const json = await resp.json();
      serverModels = Array.isArray(json && json.data) ? json.data.map((m) => m.id) : [];
    }
  } catch {
    online = false;
  }

  const catalog = RECOMMENDED_LOCAL_MODELS.map((m) => ({
    ...m,
    recommended: m.id === device.recommendedId,
    installed:
      serverModels.includes(m.id) ||
      filesOnDisk.some((f) => f.toLowerCase() === m.filename.toLowerCase()),
  }));

  return {
    online,
    baseUrl: cleanUrl,
    modelsDir,
    device,
    serverModels,
    catalog,
  };
}

/**
 * Download a compact GGUF model from HuggingFace into ~/.underkeel/models/
 * with live progress callbacks.
 */
async function downloadLocalModel(modelId, onProgress = () => {}) {
  const spec = RECOMMENDED_LOCAL_MODELS.find((m) => m.id === modelId);
  if (!spec) return { ok: false, detail: 'Unknown model.' };

  const dir = getUnderkeelModelsDir();
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, spec.filename);
  const tmpDest = `${dest}.downloading`;

  try {
    onProgress({ modelId, percent: 0, status: 'starting' });
    const resp = await fetch(spec.url, { redirect: 'follow' });
    if (!resp.ok || !resp.body) {
      return { ok: false, detail: `Download failed (HTTP ${resp.status})` };
    }
    const total = Number(resp.headers.get('content-length') || 0);
    let received = 0;
    let lastEmit = 0;

    const writer = fs.createWriteStream(tmpDest);
    const reader = resp.body.getReader();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      writer.write(Buffer.from(value));
      received += value.length;
      const now = Date.now();
      if (now - lastEmit > 250) {
        lastEmit = now;
        const percent = total ? Math.min(99, Math.round((received / total) * 100)) : 0;
        onProgress({ modelId, percent, received, total, status: 'downloading' });
      }
    }

    await new Promise((resolve, reject) => {
      writer.end(() => resolve());
      writer.on('error', reject);
    });

    fs.renameSync(tmpDest, dest);
    onProgress({ modelId, percent: 100, status: 'done' });
    return { ok: true, modelId, path: dest };
  } catch (err) {
    try { if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest); } catch {}
    return { ok: false, detail: String((err && err.message) || 'Download interrupted.') };
  }
}

/**
 * Unified chat completion call: routes cleanly to Underkeel Local or Fireworks Cloud.
 */
async function chatComplete({
  provider = 'local',
  underkeelUrl = DEFAULT_UNDERKEEL_URL,
  localModel = DEFAULT_LOCAL_MODEL,
  fireworksKey = '',
  fireworksModel = DEFAULT_FIREWORKS_MODEL,
  messages = [],
  jsonMode = false,
  maxTokens = 700,
}) {
  const isLocal = provider === 'local';
  const url = isLocal
    ? `${String(underkeelUrl || DEFAULT_UNDERKEEL_URL).replace(/\/+$/, '')}/v1/chat/completions`
    : FIREWORKS_URL;
  const model = isLocal ? (localModel || DEFAULT_LOCAL_MODEL) : (fireworksModel || DEFAULT_FIREWORKS_MODEL);

  if (!isLocal && !String(fireworksKey || '').trim()) {
    return { ok: false, errorCode: 'missing_key', detail: 'Add your Fireworks API key in Settings, or switch to Local AI (Underkeel).' };
  }

  const headers = { 'Content-Type': 'application/json' };
  if (!isLocal) headers.Authorization = `Bearer ${String(fireworksKey).trim()}`;

  const body = {
    model,
    messages,
    temperature: 0.25,
    max_tokens: maxTokens,
  };
  if (jsonMode && !isLocal) {
    body.response_format = { type: 'json_object' };
  }

  try {
    let resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    // If Fireworks returns 404 for an outdated/deprecated model slug,
    // automatically discover a live chat model from the user's account and retry once.
    if (!isLocal && resp.status === 404) {
      const { verifyFireworksKey } = require('./fireworks-ai');
      const live = await verifyFireworksKey(fireworksKey);
      const fallbackModel = live && live.ok && live.models && live.models[0] && live.models[0].id;
      if (fallbackModel && fallbackModel !== body.model) {
        body.model = fallbackModel;
        resp = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
      }
    }

    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      return {
        ok: false,
        errorCode: resp.status === 401 ? 'invalid_key' : 'unknown',
        detail: isLocal
          ? `Underkeel local server returned HTTP ${resp.status}. Make sure Underkeel is running on ${underkeelUrl}.`
          : `Fireworks API returned HTTP ${resp.status} for ${body.model}. ${errTxt.slice(0, 140)}`,
      };
    }
    const data = await resp.json();
    const rawContent = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    const text = stripThinkingTags(rawContent || '');
    const tokens = (data && data.usage && data.usage.total_tokens) || 0;
    return {
      ok: true,
      text,
      provider: isLocal ? 'local' : 'fireworks',
      model: body.model,
      usage: {
        tokens,
        cost: estimateCost(isLocal ? 'local' : 'fireworks', tokens),
      },
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'network_error',
      detail: isLocal
        ? `Could not reach Underkeel at ${underkeelUrl}. Is Underkeel running?`
        : String((err && err.message) || 'Network error calling Fireworks AI.'),
    };
  }
}

/**
 * Triage emails using whichever AI provider is active (Local Underkeel or Fireworks Cloud).
 */
async function triageEmailsWithAi({
  provider = 'local',
  underkeelUrl = DEFAULT_UNDERKEEL_URL,
  localModel = DEFAULT_LOCAL_MODEL,
  fireworksKey = '',
  fireworksModel = DEFAULT_FIREWORKS_MODEL,
  emails = [],
  businessProfile = {},
  policyText = '',
  crmContacts = [],
  customRules = [],
}) {
  if (!emails.length) return { ok: false, results: null, usage: null };
  if (provider === 'fireworks' && !fireworksKey) return { ok: false, results: null, usage: null };

  const crmByEmail = new Map();
  for (const c of Array.isArray(crmContacts) ? crmContacts : []) {
    if (c && c.email) crmByEmail.set(String(c.email).toLowerCase(), c);
  }

  const compactEmails = emails.map((e, i) => {
    const m = String(e.rawAuthor || e.author || '').match(/[^\s<>]+@[^\s<>]+/);
    const emailAddr = m ? m[0].toLowerCase() : '';
    const crm = emailAddr ? crmByEmail.get(emailAddr) : null;
    return {
      index: i,
      from: e.rawAuthor || e.author || '',
      subject: e.title || '',
      snippet: (e.snippet || '').slice(0, 180),
      gmailLabels: e.labelIds || [],
      crmMatch: crm ? { name: crm.name, note: crm.note } : null,
    };
  });

  const bizName = businessProfile.businessName || 'this business';
  const bizDesc = businessProfile.businessDescription || 'a small business';
  const rulesText = (Array.isArray(customRules) && customRules.length)
    ? customRules.map((r) => `- If mentions "${r.keyword}" -> ${r.priority} (${r.owner})`).join('\n')
    : 'None';

  const systemPrompt = [
    `You are an inbox triage assistant for "${bizName}" (${bizDesc}).`,
    `Separate REAL human/customer emails from spam, promos, newsletters, donation blasts, receipts, and 2FA/verification codes.`,
    `Rules:`,
    `1. Automated emails (verification codes, OTP, receipts, newsletters, charity blasts, marketing promos, no-reply senders) MUST be priority "P3", needsReply: false, suggestedReply: "".`,
    `2. Urgent real customer issues -> priority "P1", needsReply: true.`,
    `3. Normal real human questions/inquiries -> priority "P2", needsReply: true.`,
    `4. When needsReply is true, write a short, natural, helpful reply. Never invent facts.`,
    `5. Custom rules:\n${rulesText}`,
    policyText ? `6. User AI Playbook & Guardrails (follow these strictly):\n${policyText}` : '',
    `Respond with ONLY valid JSON (no markdown fences): {"items":[{"index":0,"priority":"P1|P2|P3","needsReply":true|false,"owner":"short role","why":"1 plain sentence","suggestedReply":"string or empty"}]}`,
  ].filter(Boolean).join('\n');

  const res = await chatComplete({
    provider,
    underkeelUrl,
    localModel,
    fireworksKey,
    fireworksModel,
    jsonMode: true,
    maxTokens: 1200,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: JSON.stringify({ emails: compactEmails }) },
    ],
  });

  if (!res.ok) return { ok: false, results: null, usage: null };

  try {
    const jsonMatch = res.text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : res.text);
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    return { ok: true, results: items, usage: res.usage, provider: res.provider, model: res.model };
  } catch {
    return { ok: false, results: null, usage: res.usage };
  }
}


/**
 * Ask the active AI provider for a specific, per-issue reason for GitHub
 * issues that the rules engine (triage.py) already sorted. The AI only
 * writes the "why" text; priority and team always stay with the rules.
 * Any failure returns { ok: false } so callers fall back to the rules
 * reasons without surfacing an error.
 */
async function triageIssuesWithAi({
  provider = 'local',
  underkeelUrl = DEFAULT_UNDERKEEL_URL,
  localModel = DEFAULT_LOCAL_MODEL,
  fireworksKey = '',
  fireworksModel = DEFAULT_FIREWORKS_MODEL,
  issues = [],
  repo = '',
  timeoutMs = 60000,
  chatCompleteImpl = null,
} = {}) {
  if (!Array.isArray(issues) || !issues.length) return { ok: false, results: null, usage: null };
  if (!provider || provider === 'off' || provider === 'none') return { ok: false, results: null, usage: null };
  if (provider === 'fireworks' && !String(fireworksKey || '').trim()) return { ok: false, results: null, usage: null };

  const compactIssues = issues.map((item, i) => ({
    index: i,
    number: item.number,
    title: String(item.title || '').slice(0, 220),
    labels: Array.isArray(item.labels) ? item.labels : [],
    author: item.author || '',
    rulesPriority: item.priority || '',
    rulesTeam: item.owner || '',
    rulesReason: item.note || '',
  }));

  const systemPrompt = [
    `You are a triage assistant for the GitHub repository "${repo || 'this repository'}".`,
    'A rules engine has already assigned each issue a priority and a team. Do NOT change those.',
    'For each issue, write exactly one plain sentence (at most 30 words) explaining specifically why this issue matters or what it needs, based on its title and labels.',
    'Be concrete: name the affected feature, tool, or failure from the title. Never write generic filler like "needs a look from the team" or "reported bug".',
    'Respond with ONLY valid JSON (no markdown fences): {"items":[{"index":0,"why":"one specific sentence"}]}',
  ].join('\n');

  const call = chatCompleteImpl || chatComplete;
  let timer = null;
  let res;
  try {
    res = await Promise.race([
      call({
        provider,
        underkeelUrl,
        localModel,
        fireworksKey,
        fireworksModel,
        jsonMode: true,
        maxTokens: 1800,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify({ issues: compactIssues }) },
        ],
      }),
      new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, errorCode: 'timeout', detail: 'AI request timed out.' }),
          Math.max(1000, timeoutMs || 60000)
        );
      }),
    ]);
  } catch {
    return { ok: false, results: null, usage: null };
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!res || !res.ok) return { ok: false, results: null, usage: null };

  try {
    const jsonMatch = res.text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : res.text);
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const cleaned = items
      .filter((r) => r && Number.isFinite(Number(r.index)) && typeof r.why === 'string' && r.why.trim())
      .map((r) => ({ index: Number(r.index), why: r.why.trim() }));
    if (!cleaned.length) return { ok: false, results: null, usage: res.usage || null };
    return { ok: true, results: cleaned, usage: res.usage || null, provider: res.provider, model: res.model };
  } catch {
    return { ok: false, results: null, usage: res.usage || null };
  }
}

/**
 * Merge AI reasons into rules-triaged issues. Only the note text changes;
 * priority, team, and every other field stay exactly as the rules engine
 * produced them. Issues without an AI reason keep their rules note.
 */
function applyAiReasonsToIssues(triaged, results) {
  if (!Array.isArray(triaged)) return triaged;
  if (!Array.isArray(results) || !results.length) return triaged;
  const byIdx = new Map(results.map((r) => [Number(r.index), r]));
  return triaged.map((item, idx) => {
    const r = byIdx.get(idx);
    if (!r || typeof r.why !== 'string' || !r.why.trim()) return item;
    return { ...item, note: r.why.trim(), aiReason: true };
  });
}

/**
 * Rewrite the "Note:" lines of a triage.py summary body so the email the
 * human approves carries the same reasons as the board. Items appear in
 * the body in the same order as the triaged list, so replacements walk
 * forward with a cursor (several issues can share one generic rules note).
 */
function applyAiReasonsToSummaryBody(body, before, after) {
  if (typeof body !== 'string' || !body) return body;
  if (!Array.isArray(before) || !Array.isArray(after)) return body;
  let out = body;
  let cursor = 0;
  for (let i = 0; i < before.length; i += 1) {
    const oldNote = before[i] && before[i].note;
    const newNote = after[i] && after[i].note;
    if (!oldNote || !newNote || oldNote === newNote) continue;
    const needle = `Note: ${oldNote}`;
    const at = out.indexOf(needle, cursor);
    if (at === -1) continue;
    const replacement = `Note: ${newNote}`;
    out = out.slice(0, at) + replacement + out.slice(at + needle.length);
    cursor = at + replacement.length;
  }
  return out;
}

/**
 * Enrich one enterprise (GitHub) gate_waiting event with AI reasons at
 * the app layer. The bridge/triage.py engine stays rules-based; this runs
 * after the engine, only when the user has turned a provider on. Returns
 * the event unchanged on any failure (provider off, key unreadable,
 * provider down, unusable output) so the board keeps the rules reasons.
 * onUsage / onTrace mirror the SMB path's bookkeeping hooks.
 */
async function enrichEnterpriseGateEvent(ev, {
  aiProvider = 'off',
  underkeelUrl = DEFAULT_UNDERKEEL_URL,
  localModel = DEFAULT_LOCAL_MODEL,
  fireworksKey = '',
  fireworksModel = DEFAULT_FIREWORKS_MODEL,
  onUsage = null,
  onTrace = null,
  chatCompleteImpl = null,
} = {}) {
  if (!ev || !Array.isArray(ev.triaged) || !ev.triaged.length) return ev;
  if (!aiProvider || aiProvider === 'off' || aiProvider === 'none') return ev;
  if (aiProvider === 'fireworks' && !String(fireworksKey || '').trim()) {
    if (typeof onTrace === 'function') {
      onTrace('ai_triage', 'AI reasons skipped', 'The Fireworks key could not be read, so the board keeps the standard reasons.');
    }
    return ev;
  }
  const ai = await triageIssuesWithAi({
    provider: aiProvider,
    underkeelUrl,
    localModel,
    fireworksKey,
    fireworksModel,
    issues: ev.triaged,
    repo: `${ev.owner || ''}/${ev.repo || ''}`,
    chatCompleteImpl,
  });
  if (!ai.ok || !Array.isArray(ai.results)) {
    if (typeof onTrace === 'function') {
      onTrace('ai_triage', 'AI reasons unavailable', 'The AI did not respond, so the board keeps the standard reasons.');
    }
    return ev;
  }
  if (ai.usage && typeof onUsage === 'function') {
    onUsage(ai.usage);
  }
  const enriched = applyAiReasonsToIssues(ev.triaged, ai.results);
  const changed = enriched.filter((item, i) => item.note !== ev.triaged[i].note).length;
  if (typeof onTrace === 'function') {
    const label = ai.provider === 'local' ? `Local AI (Underkeel · ${ai.model})` : `Fireworks AI (${ai.model})`;
    onTrace('ai_triage', `${label} wrote issue reasons`, `${changed} of ${ev.triaged.length} issue(s) enriched (${ai.usage ? ai.usage.tokens : 0} tokens)`);
  }
  if (!changed) return ev;
  return {
    ...ev,
    triaged: enriched,
    body: applyAiReasonsToSummaryBody(ev.body || '', ev.triaged, enriched),
  };
}

module.exports = {
  DEFAULT_UNDERKEEL_URL,
  DEFAULT_LOCAL_MODEL,
  DEFAULT_FIREWORKS_MODEL,
  RECOMMENDED_LOCAL_MODELS,
  getUnderkeelStatus,
  downloadLocalModel,
  chatComplete,
  triageEmailsWithAi,
  triageIssuesWithAi,
  applyAiReasonsToIssues,
  applyAiReasonsToSummaryBody,
  enrichEnterpriseGateEvent,
};
