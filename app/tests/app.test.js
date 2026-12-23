const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const sdk = require('../composio-sdk');
const aiEngine = require('../ai-engine');
const fw = require('../fireworks-ai');

const BRIDGE_PATH = path.join(__dirname, '..', 'bridge.py');

test('extractEmailsFromPayload handles object preview without [object Object]', () => {
  const payload = {
    data: {
      messages: [
        {
          messageId: 'm1',
          subject: 'Order update',
          sender: '"Macy\'s" <no-reply@em.macys.com>',
          preview: { subject: 'Order update', body: '<b>Book &amp; play</b> — Save 50%&#39;s today!' },
          labelIds: ['UNREAD', 'CATEGORY_PROMOTIONS'],
        },
      ],
    },
  };
  const emails = sdk.extractEmailsFromPayload(payload, 5);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].author, "Macy's");
  assert.equal(emails[0].rawAuthor, '"Macy\'s" <no-reply@em.macys.com>');
  assert.ok(!emails[0].snippet.includes('[object Object]'));
  assert.ok(!emails[0].snippet.includes('&amp;'));
  assert.equal(emails[0].snippet, "Book & play — Save 50%'s today!");
  assert.deepEqual(emails[0].labelIds, ['UNREAD', 'CATEGORY_PROMOTIONS']);
});

test('triageCustomerEmails filters 2FA codes, promos, and charity blasts as no-reply P3', () => {
  const emails = [
    {
      number: 1,
      title: '572706 - Your Algora verification code',
      author: 'Algora',
      rawAuthor: 'Algora <auth@algora.io>',
      snippet: 'Use code 572706 to sign in.',
      labelIds: ['UNREAD'],
    },
    {
      number: 2,
      title: 'Share the joy of Christmas with souls around the globe',
      author: 'EWTN Mission Advancement',
      rawAuthor: 'EWTN Mission Advancement <missionadvancement@ewtn.com>',
      snippet: 'Remember EWTN in December.',
      labelIds: ['UNREAD'],
    },
    {
      number: 3,
      title: 'Urgent: cancel my Saturday cake order',
      author: 'Maya Patel',
      rawAuthor: 'Maya Patel <maya@example.com>',
      snippet: 'We need to cancel our order #402.',
      labelIds: ['UNREAD', 'CATEGORY_PERSONAL'],
    },
  ];

  const triaged = sdk.triageCustomerEmails(emails, []);
  assert.equal(triaged[0].priority, 'P3');
  assert.equal(triaged[0].needsReply, false);
  assert.equal(triaged[1].priority, 'P3');
  assert.equal(triaged[1].needsReply, false);
  assert.equal(triaged[2].priority, 'P1');
  assert.equal(triaged[2].needsReply, true);
  assert.equal(triaged[2].included, true);
});

test('triageCustomerEmails honours custom plain-English user rules first', () => {
  const emails = [
    {
      number: 1,
      title: 'Saturday wedding cake delivery time',
      author: 'Maya',
      rawAuthor: 'maya@example.com',
      snippet: 'Can we move delivery to 11 AM?',
      labelIds: ['UNREAD'],
    },
  ];
  const triaged = sdk.triageCustomerEmails(emails, [
    { keyword: 'wedding', priority: 'P1', owner: 'Head Baker' },
  ]);
  assert.equal(triaged[0].priority, 'P1');
  assert.equal(triaged[0].owner, 'Head Baker');
  assert.equal(triaged[0].needsReply, true);
});

test('extractCalendarEvents supports all Composio shapes and returns null on unknown shapes', () => {
  const shape1 = { data: { items: [{ summary: 'Standup', start: { dateTime: '2026-12-22T10:00:00Z' } }] } };
  const shape2 = { data: { event_data: { event_data: [{ summary: 'Dentist', start: { date: '2026-12-22' } }] } } };
  const shape3 = { data: { response_data: { items: [] } } };
  const unknown = { data: { unexpected_key: 123 } };

  assert.equal(sdk.extractCalendarEvents(shape1).length, 1);
  assert.equal(sdk.extractCalendarEvents(shape1)[0].summary, 'Standup');
  assert.equal(sdk.extractCalendarEvents(shape2)[0].summary, 'Dentist');
  assert.deepEqual(sdk.extractCalendarEvents(shape3), []);
  assert.equal(sdk.extractCalendarEvents(unknown), null);
});

test('SDK connection & connect-link helpers fail honestly on empty API key', async () => {
  const c = await sdk.checkConnectionsWithSdk('');
  assert.equal(c.ok, false);
  assert.equal(c.errorCode, 'missing_key');

  const l = await sdk.createConnectLink('', 'slack');
  assert.equal(l.ok, false);
  assert.equal(l.errorCode, 'missing_key');

  const f = await fw.verifyFireworksKey('');
  assert.equal(f.ok, false);
  assert.equal(f.errorCode, 'missing_key');
});

test('AI Engine returns 5 compact models with a valid device recommendation', async () => {
  assert.equal(aiEngine.RECOMMENDED_LOCAL_MODELS.length, 5);
  const status = await aiEngine.getUnderkeelStatus('http://127.0.0.1:1'); // unreachable port
  assert.equal(status.online, false);
  assert.equal(status.catalog.length, 5);
  assert.equal(status.catalog.filter((m) => m.recommended).length, 1);
});

test('Python bridge enforces approval gate and defaults to deny on EOF', () => {
  const res = spawnSync('python3', [BRIDGE_PATH, 'run'], {
    input: JSON.stringify({ mode: 'sample', limit: 3 }) + '\n',
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(res.status, 0, res.stderr);
  const events = res.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const complete = events.find((e) => e.type === 'complete');
  assert.ok(complete, 'expected complete event');
  assert.equal(complete.sent, false, 'EOF at gate must default to deny');
});

test('Python bridge honours explicit human approval with custom rules', () => {
  const input = [
    JSON.stringify({
      mode: 'sample',
      limit: 4,
      customRules: [{ keyword: 'cli', priority: 'P1', owner: 'Developer Experience' }],
    }),
    JSON.stringify({ decision: 'approve', subject: 'Edited Subject', body: 'Edited Body' }),
  ].join('\n') + '\n';

  const res = spawnSync('python3', [BRIDGE_PATH, 'run'], {
    input,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(res.status, 0, res.stderr);
  const events = res.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const gate = events.find((e) => e.type === 'gate_waiting');
  const complete = events.find((e) => e.type === 'complete');
  assert.ok(gate.triaged.some((i) => i.owner === 'Developer Experience' && i.priority === 'P1'));
  assert.equal(complete.sent, true);
});

test('MCP server responds to initialize, tools/list, and triage_list_apps without exposing send_email', () => {
  const mcpPath = path.join(__dirname, '..', '..', 'mcp', 'server.js');
  const requests = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'triage_list_apps', arguments: { query: 'slack' } } }),
  ].join('\n') + '\n';

  const res = spawnSync('node', [mcpPath], {
    input: requests,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, COMPOSIO_API_KEY: '' },
  });
  assert.equal(res.status, 0, res.stderr);
  const responses = res.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(responses.length, 3);
  assert.equal(responses[0].result.serverInfo.name, 'triage-desk-mcp');
  const toolNames = responses[1].result.tools.map((t) => t.name);
  assert.ok(toolNames.includes('triage_connect_link'));
  assert.ok(toolNames.includes('triage_list_drafts'));
  assert.ok(!toolNames.some((n) => n.includes('send')), 'MCP server must never expose a send tool');
  const appsPayload = JSON.parse(responses[2].result.content[0].text);
  assert.equal(appsPayload.ok, true);
  assert.ok(appsPayload.apps.some((a) => a.slug === 'slack'));
});

test('startSmbInboxRun defaults aiProvider to off and has no enrichWithFireworks references', async () => {
  const fs = require('node:fs');
  const sdkSource = fs.readFileSync(path.join(__dirname, '..', 'composio-sdk.js'), 'utf8');
  assert.ok(!sdkSource.includes('enrichWithFireworks'), 'enrichWithFireworks should be renamed to enrichWithAi');
  assert.ok(sdkSource.includes('async function enrichWithAi('));

  const events = [];
  const run = await sdk.startSmbInboxRun({
    mode: 'sample',
    limit: 3,
    emit: (ev) => events.push(ev),
  });
  assert.ok(run);
  assert.ok(events.some((e) => e.type === 'gate_waiting'));
  assert.ok(!events.some((e) => e.type === 'trace' && e.stage === 'ai_triage'));
  const done = await run.finish('deny');
  assert.equal(done.sent, false);
});

test('reset-app-data helpers resolve platform dirs and remove only target temp directories', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { getUserDataDirs, removeAppDataDirs } = require('../reset-app-data');

  const macDirs = getUserDataDirs('darwin', '/Users/tester', {});
  assert.deepEqual(macDirs, [
    '/Users/tester/Library/Application Support/triage-desk',
    '/Users/tester/Library/Application Support/Triage Desk',
  ]);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'td-reset-test-'));
  const fakeDataDir = path.join(tmpRoot, 'triage-desk');
  const missingDir = path.join(tmpRoot, 'Triage Desk');
  fs.mkdirSync(fakeDataDir, { recursive: true });
  fs.writeFileSync(path.join(fakeDataDir, 'settings.json'), '{"workspace":"enterprise"}', 'utf8');

  try {
    const res = removeAppDataDirs([fakeDataDir, missingDir]);
    assert.equal(res.ok, true);
    assert.deepEqual(res.removed, [fakeDataDir]);
    assert.deepEqual(res.skipped, [missingDir]);
    assert.equal(fs.existsSync(fakeDataDir), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---- secret-store: saved keys must never come back as ciphertext ----

const fs = require('node:fs');
const os = require('node:os');
const { readSecret, writeSecret } = require('../secret-store');

function tmpSecretPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-secret-'));
  return path.join(dir, 'test.key');
}

const noEncryptionStorage = {
  isEncryptionAvailable: () => false,
  encryptString: () => { throw new Error('encryption unavailable'); },
  decryptString: () => { throw new Error('encryption unavailable'); },
};

// Reversible stand-in for Electron safeStorage (XOR with a fixed byte).
const xorStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from([...Buffer.from(s, 'utf8')].map((b) => b ^ 0x5a)),
  decryptString: (buf) => Buffer.from([...buf].map((b) => b ^ 0x5a)).toString('utf8'),
};

test('readSecret: enc=true with encryption unavailable is unreadable, never ciphertext', () => {
  const p = tmpSecretPath();
  assert.equal(writeSecret(p, 'fw_test_key_123', xorStorage), true);
  const onDisk = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(onDisk.enc, true);
  const res = readSecret(p, noEncryptionStorage);
  assert.equal(res.state, 'unreadable');
  assert.equal(res.value, '');
});

test('readSecret: enc=true with a failing decrypt is unreadable, not an empty key', () => {
  const p = tmpSecretPath();
  writeSecret(p, 'fw_test_key_123', xorStorage);
  const brokenStorage = {
    isEncryptionAvailable: () => true,
    decryptString: () => { throw new Error('keychain mismatch'); },
  };
  const res = readSecret(p, brokenStorage);
  assert.equal(res.state, 'unreadable');
  assert.equal(res.value, '');
});

test('readSecret: enc=false round trip still works without encryption', () => {
  const p = tmpSecretPath();
  assert.equal(writeSecret(p, 'plain-secret', noEncryptionStorage), true);
  const onDisk = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(onDisk.enc, false);
  assert.deepEqual(readSecret(p, noEncryptionStorage), { state: 'ok', value: 'plain-secret' });
});

test('readSecret: enc=true round trip works when decryption is available', () => {
  const p = tmpSecretPath();
  writeSecret(p, 'fw_round_trip', xorStorage);
  assert.deepEqual(readSecret(p, xorStorage), { state: 'ok', value: 'fw_round_trip' });
});

test('readSecret: missing file reports missing, and an empty write removes the file', () => {
  const p = tmpSecretPath();
  assert.deepEqual(readSecret(p, noEncryptionStorage), { state: 'missing', value: '' });
  writeSecret(p, 'x', noEncryptionStorage);
  assert.equal(fs.existsSync(p), true);
  assert.equal(writeSecret(p, '', noEncryptionStorage), false);
  assert.equal(fs.existsSync(p), false);
});


// ---- GitHub board AI enrichment (app layer over the rules engine) ----

function sampleTriagedIssues() {
  return [
    { number: 101, title: '[Bug]: ZENDESK_OPEN_USERS_PROFILE fails in agent browser', labels: ['bug'], author: 'Jmanav', priority: 'P2', owner: 'maintainers', note: 'Reported bug — needs a look from the team.' },
    { number: 102, title: '[Bug] Snapchat Ad Squad incorrect optimization_goal enum', labels: ['bug'], author: 'ittao', priority: 'P2', owner: 'maintainers', note: 'Reported bug — needs a look from the team.' },
    { number: 103, title: 'Docs: add a Python tool schema example', labels: ['docs'], author: 'fayzkk889', priority: 'P3', owner: 'docs-team', note: 'Help or documentation update — usually quick to fix.' },
  ];
}

function sampleSummaryBody(items) {
  const lines = ['GitHub issue triage for ComposioHQ/composio', `${items.length} open issue(s) triaged.`, ''];
  for (const item of items) {
    lines.push(`#${item.number} [${item.priority} -> ${item.owner}] ${item.title}`);
    lines.push(`    Labels: ${item.labels.join(', ')} | Reported by: ${item.author}`);
    lines.push(`    Note: ${item.note}`);
  }
  return lines.join('\n');
}

const stubChatOk = (items) => async () => ({
  ok: true,
  text: JSON.stringify({ items }),
  provider: 'local',
  model: 'stub-model',
  usage: { tokens: 42, cost: 0 },
});

test('applyAiReasonsToIssues replaces only the note text', () => {
  const triaged = sampleTriagedIssues();
  const out = aiEngine.applyAiReasonsToIssues(triaged, [
    { index: 0, why: 'The Zendesk profile tool is mislabeled read-only, so agents hit write-scope errors.' },
    { index: 2, why: '' },
  ]);
  assert.equal(out[0].note, 'The Zendesk profile tool is mislabeled read-only, so agents hit write-scope errors.');
  assert.equal(out[0].aiReason, true);
  assert.equal(out[0].priority, 'P2');
  assert.equal(out[0].owner, 'maintainers');
  assert.equal(out[1].note, triaged[1].note);
  assert.equal(out[2].note, triaged[2].note);
  assert.equal(triaged[0].note, 'Reported bug — needs a look from the team.');
});

test('applyAiReasonsToSummaryBody rewrites Note lines in order, duplicates included', () => {
  const before = sampleTriagedIssues();
  const after = aiEngine.applyAiReasonsToIssues(before, [
    { index: 0, why: 'Reason for 101.' },
    { index: 1, why: 'Reason for 102.' },
  ]);
  const body = sampleSummaryBody(before);
  const out = aiEngine.applyAiReasonsToSummaryBody(body, before, after);
  assert.ok(out.includes('    Note: Reason for 101.'));
  assert.ok(out.includes('    Note: Reason for 102.'));
  assert.ok(out.indexOf('Reason for 101.') < out.indexOf('Reason for 102.'));
  assert.ok(!out.includes('Reported bug — needs a look from the team.'));
  assert.ok(out.includes('    Note: Help or documentation update — usually quick to fix.'));
});

test('triageIssuesWithAi parses stubbed AI reasons', async () => {
  const res = await aiEngine.triageIssuesWithAi({
    provider: 'local',
    issues: sampleTriagedIssues(),
    repo: 'ComposioHQ/composio',
    chatCompleteImpl: stubChatOk([{ index: 1, why: 'Snapchat enum mismatch breaks ad squad creation.' }]),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.results, [{ index: 1, why: 'Snapchat enum mismatch breaks ad squad creation.' }]);
  assert.equal(res.usage.tokens, 42);
});

test('triageIssuesWithAi stays off for provider off and demands a key for fireworks', async () => {
  let calls = 0;
  const counting = async () => { calls += 1; return { ok: true, text: '{}' }; };
  const off = await aiEngine.triageIssuesWithAi({ provider: 'off', issues: sampleTriagedIssues(), chatCompleteImpl: counting });
  assert.equal(off.ok, false);
  const noKey = await aiEngine.triageIssuesWithAi({ provider: 'fireworks', fireworksKey: '', issues: sampleTriagedIssues(), chatCompleteImpl: counting });
  assert.equal(noKey.ok, false);
  assert.equal(calls, 0);
});

test('enrichEnterpriseGateEvent returns the event unchanged when provider is off', async () => {
  const ev = { type: 'gate_waiting', workspace: 'enterprise', owner: 'ComposioHQ', repo: 'composio', triaged: sampleTriagedIssues(), body: '' };
  ev.body = sampleSummaryBody(ev.triaged);
  const out = await aiEngine.enrichEnterpriseGateEvent(ev, {
    aiProvider: 'off',
    chatCompleteImpl: async () => { throw new Error('must not be called'); },
  });
  assert.equal(out, ev);
});

test('enrichEnterpriseGateEvent enriches notes and body with a stubbed AI', async () => {
  const ev = { type: 'gate_waiting', workspace: 'enterprise', owner: 'ComposioHQ', repo: 'composio', triaged: sampleTriagedIssues(), body: '' };
  ev.body = sampleSummaryBody(ev.triaged);
  let usageSeen = null;
  const out = await aiEngine.enrichEnterpriseGateEvent(ev, {
    aiProvider: 'local',
    onUsage: (u) => { usageSeen = u; },
    chatCompleteImpl: stubChatOk([
      { index: 0, why: 'Zendesk profile tool is tagged read-only but needs write scopes.' },
      { index: 1, why: 'Snapchat enum mismatch breaks ad squad creation.' },
      { index: 2, why: 'A schema example would unblock Python users wiring custom tools.' },
    ]),
  });
  assert.notEqual(out, ev);
  assert.equal(out.triaged[0].note, 'Zendesk profile tool is tagged read-only but needs write scopes.');
  assert.equal(out.triaged[1].note, 'Snapchat enum mismatch breaks ad squad creation.');
  assert.equal(out.triaged[0].priority, 'P2');
  assert.ok(out.body.includes('Note: Zendesk profile tool is tagged read-only but needs write scopes.'));
  assert.ok(!out.body.includes('Reported bug — needs a look from the team.'));
  assert.equal(usageSeen.tokens, 42);
  assert.equal(ev.triaged[0].note, 'Reported bug — needs a look from the team.');
});

test('enrichEnterpriseGateEvent falls back to rules reasons when the AI fails', async () => {
  const ev = { type: 'gate_waiting', workspace: 'enterprise', owner: 'ComposioHQ', repo: 'composio', triaged: sampleTriagedIssues(), body: '' };
  ev.body = sampleSummaryBody(ev.triaged);
  const traces = [];
  const out = await aiEngine.enrichEnterpriseGateEvent(ev, {
    aiProvider: 'local',
    onTrace: (stage, title) => traces.push(title),
    chatCompleteImpl: async () => ({ ok: false, errorCode: 'network_error', detail: 'down' }),
  });
  assert.equal(out, ev);
  assert.equal(out.triaged[0].note, 'Reported bug — needs a look from the team.');
  assert.deepEqual(traces, ['AI reasons unavailable']);
});
