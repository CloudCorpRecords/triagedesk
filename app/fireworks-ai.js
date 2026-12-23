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

module.exports = {
  DEFAULT_MODEL,
  CURATED_FIREWORKS_MODELS,
  verifyFireworksKey,
  testFireworksModel,
};
