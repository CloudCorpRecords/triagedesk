(() => {
  const COMPOSIO_KEYS_URL = 'https://app.composio.dev/settings';
  const GMAIL_DRAFTS_URL = 'https://mail.google.com/mail/u/0/#drafts';

  const state = {
    hasApiKey: false,
    apiKeyUnreadable: false,
    hasFireworksKey: false,
    fireworksKeyUnreadable: false,
    keyValid: false,
    github: false,
    gmail: false,
    accountLabels: { github: '', gmail: '' },
    connectedApps: [],
    workspace: 'enterprise',
    wizardStep: 1,
    history: [],
    crm: [],
    settings: {
      workspace: 'enterprise',
      businessName: '',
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
    },
    activeView: 'onboarding',
    currentMode: 'live',
    lastRunMode: 'live',
    waitingAtGate: false,
    devViewOpen: false,
    traceItems: [],
    originalDraft: { subject: '', body: '' },
    gateItems: [],
    gateContext: null,
    gateFilter: 'focus',
    selectedItemIndex: 0,
    rightTab: 'email',
    usage: null,
    chatHistory: [],
    draftFilter: 'unsent',
    selectedDraftId: null,
    liveGmailDrafts: [],
    loadingGmailDrafts: false,
    cachedApps: [],
    pendingOAuthUntil: 0,
    lastDraftsSyncAt: 0,
    policy: { lockedGuardrails: [], playbook: '' },
  };

  const $ = (id) => document.getElementById(id);
  const setVisible = (el, visible) => { if (el) el.classList.toggle('hidden', !visible); };

  function isConfiguredForWorkspace(ws = state.workspace) {
    const s = state.settings;
    if (!state.hasApiKey || !state.keyValid || !state.gmail) return false;
    if (!s.recipient || !s.recipient.includes('@')) return false;
    if (ws === 'enterprise') {
      return Boolean(state.github && s.owner && s.owner.trim() && s.repo && s.repo.trim());
    }
    return true;
  }

  function showView(viewName) {
    state.activeView = viewName;
    setVisible($('view-onboarding'), viewName === 'onboarding');
    setVisible($('view-workspace'), viewName === 'workspace');
    setVisible($('view-settings'), viewName === 'settings');
    setVisible($('view-apps'), viewName === 'apps');
    setVisible($('view-drafts'), viewName === 'drafts');
    setVisible($('view-policies'), viewName === 'policies');
    setVisible($('view-running'), viewName === 'running');
    setVisible($('view-gate'), viewName === 'gate');
    setVisible($('view-complete'), viewName === 'complete');

    const ready = isConfiguredForWorkspace();
    const showNav = viewName !== 'onboarding';
    setVisible($('nav-workspace-btn'), showNav);
    setVisible($('nav-drafts-btn'), showNav);
    setVisible($('nav-policies-btn'), showNav);
    setVisible($('nav-apps-btn'), showNav);
    setVisible($('nav-settings-btn'), showNav);
    setVisible($('connection-pill'), ready && showNav);
    if (ready) {
      $('connection-pill').classList.add('status-pill--ready');
      const count = (state.connectedApps || []).length;
      $('connection-pill-text').textContent = count > 2
        ? `${count} apps connected`
        : (state.workspace === 'smb' ? 'Gmail connected' : 'GitHub & Gmail connected');
    }

    const showSample = state.currentMode === 'sample' && (viewName === 'running' || viewName === 'gate' || viewName === 'complete');
    setVisible($('sample-banner'), showSample);
  }

  function returnHome() {
    if (isConfiguredForWorkspace()) {
      renderWorkspace();
      showView('workspace');
    } else {
      renderWizard();
      showView('onboarding');
    }
  }

  function hideError() { setVisible($('error-card'), false); }

  function showFriendlyError(errorCode, rawDetail = '') {
    const map = {
      missing_key: {
        title: 'Add your Composio key first',
        message: 'Paste your free Composio key in setup before connecting accounts.',
        actionLabel: 'Open Setup',
        onAction: () => { state.wizardStep = 2; renderWizard(); showView('onboarding'); },
      },
      invalid_key: {
        title: 'Your Composio key was not accepted',
        message: 'Double-check that you copied the full key from Composio Settings → API Keys.',
        actionLabel: 'Update Key',
        onAction: () => { renderSettings(); showView('settings'); },
      },
      github_not_connected: {
        title: 'GitHub is not connected yet',
        message: 'Click Connect GitHub to sign in once — your browser opens straight to GitHub.',
        actionLabel: 'Connect GitHub',
        onAction: () => window.triageApp.connectToolkit('github'),
      },
      gmail_not_connected: {
        title: 'Gmail is not connected yet',
        message: 'Click Connect Gmail to sign in once — your browser opens straight to Google.',
        actionLabel: 'Connect Gmail',
        onAction: () => window.triageApp.connectToolkit('gmail'),
      },
      repo_not_found: {
        title: 'Could not find that GitHub project',
        message: 'Check the owner and project name in Settings for typos.',
        actionLabel: 'Open Settings',
        onAction: () => { renderSettings(); showView('settings'); },
      },
      rate_limited: {
        title: 'Service is busy right now',
        message: 'Wait a minute and try again.',
        actionLabel: 'Try Again',
        onAction: () => startRun(state.currentMode),
      },
      network_error: {
        title: 'Could not reach Composio',
        message: 'Check your internet connection and try again.',
        actionLabel: 'Try Again',
        onAction: () => startRun(state.currentMode),
      },
      invalid_input: {
        title: 'Check your workspace details',
        message: 'Make sure your summary email (and GitHub project if in Product Team mode) is filled in.',
        actionLabel: 'Open Settings',
        onAction: () => { renderSettings(); showView('settings'); },
      },
      unknown: {
        title: 'Something went wrong',
        message: rawDetail || 'Please check your connections and try again.',
        actionLabel: 'Open Settings',
        onAction: () => { renderSettings(); showView('settings'); },
      },
    };
    const info = map[errorCode] || map.unknown;
    $('error-title').textContent = info.title;
    $('error-message').textContent = info.message;
    const btn = $('error-action-btn');
    btn.textContent = info.actionLabel;
    btn.onclick = () => { hideError(); info.onAction(); };
    setVisible($('error-card'), true);
  }

  function parseGitHubInput(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    const urlMatch = text.match(/github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
    if (urlMatch) return { owner: urlMatch[1], repo: urlMatch[2].replace(/\.git$/i, '') };
    const slashMatch = text.match(/^([^/\s]+)\/([^/\s#?]+)$/);
    if (slashMatch) return { owner: slashMatch[1], repo: slashMatch[2].replace(/\.git$/i, '') };
    return null;
  }

  function priorityMeta(code) {
    const upper = String(code || 'P3').toUpperCase();
    if (upper === 'P1') return { label: 'Urgent', code: 'P1', cls: 'urgent' };
    if (upper === 'P2') return { label: 'Normal', code: 'P2', cls: 'normal' };
    return { label: 'Low', code: 'P3', cls: 'low' };
  }

  // ---- Wizard Rendering ----
  function renderWizard() {
    const step = state.wizardStep;
    const isSmb = state.workspace === 'smb';

    $('wizard-step-label').textContent = `Step ${step} of 4`;
    document.querySelectorAll('#wizard-dots .wizard-dot').forEach((dot) => {
      const n = Number(dot.dataset.dot);
      dot.classList.toggle('wizard-dot--active', n === step);
      dot.classList.toggle('wizard-dot--done', n < step);
    });

    for (let i = 1; i <= 4; i++) {
      setVisible($(`wizard-step-${i}`), i === step);
    }

    $('onb-ws-smb').classList.toggle('choice-card--active', isSmb);
    $('onb-ws-enterprise').classList.toggle('choice-card--active', !isSmb);

    $('onb-next-2').disabled = !(state.hasApiKey && state.keyValid);

    setVisible($('onb-connect-github-row'), !isSmb);
    const ghSub = $('onb-github-status');
    ghSub.textContent = state.github
      ? (state.accountLabels.github ? `Connected as ${state.accountLabels.github} ✓` : 'Connected ✓')
      : 'Not connected yet';
    ghSub.classList.toggle('connect-row__sub--ok', state.github);
    $('onb-connect-github-btn').textContent = state.github ? 'Reconnect' : 'Connect GitHub';

    const gmSub = $('onb-gmail-status');
    gmSub.textContent = state.gmail
      ? (state.accountLabels.gmail ? `Connected as ${state.accountLabels.gmail} ✓` : 'Connected ✓')
      : 'Not connected yet';
    gmSub.classList.toggle('connect-row__sub--ok', state.gmail);
    $('onb-connect-gmail-btn').textContent = state.gmail ? 'Reconnect' : 'Connect Gmail';

    const step3Ready = isSmb ? state.gmail : (state.gmail && state.github);
    $('onb-next-3').disabled = !step3Ready;

    setVisible($('onb-smb-fields'), isSmb);
    setVisible($('onb-enterprise-fields'), !isSmb);
    $('onb-step4-title').textContent = isSmb ? 'Name your business & email' : 'Pick your GitHub project & email';
    $('onb-step4-sub').textContent = isSmb
      ? 'Almost done — tell us where your morning summary draft should go.'
      : 'Choose one of your connected GitHub projects or paste any repo link.';
    $('onb-load-repos-btn').disabled = !state.github;
    if (step === 4 && !isSmb && state.github && !$('onb-repo-picker-select').options.length) {
      loadReposInto($('onb-load-repos-btn'), $('onb-repo-picker-row'), $('onb-repo-picker-select'), $('onb-owner'), $('onb-repo'), $('onb-repo-quick'), true);
    }
  }

  // ---- Clean Daily Workspace Rendering ----
  function renderWorkspace() {
    const isSmb = state.workspace === 'smb';
    const hour = new Date().getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    const name = isSmb && state.settings.businessName ? `, ${state.settings.businessName}` : '';
    $('ws-greeting').textContent = `${greeting}${name}`;
    $('ws-target-line').textContent = isSmb
      ? 'Ready to sort your unread customer emails into a calm morning plan.'
      : `Ready to sort open requests on ${state.settings.owner}/${state.settings.repo}.`;

    $('seg-smb').classList.toggle('seg-btn--active', isSmb);
    $('seg-enterprise').classList.toggle('seg-btn--active', !isSmb);

    $('focus-source').textContent = isSmb
      ? 'Unread Gmail Inbox'
      : `${state.settings.owner}/${state.settings.repo}`;
    $('focus-recipient').textContent = state.settings.recipient || 'Not set';
    $('ws-run-live-btn').textContent = isSmb
      ? 'Sort Customer Emails & Write Draft'
      : 'Sort Open Requests & Write Draft';

    document.querySelectorAll('#ws-limit-pills .pill-choice').forEach((btn) => {
      btn.classList.toggle('pill-choice--active', Number(btn.dataset.limit) === Number(state.settings.limit || 5));
    });

    // Dynamically render every connected Composio app in the Workspace
    const appsList = $('ws-connected-apps-list');
    if (appsList) {
      appsList.textContent = '';
      const apps = Array.isArray(state.connectedApps) ? state.connectedApps : [];
      if (!apps.length) {
        const empty = document.createElement('span');
        empty.className = 'muted tiny';
        empty.textContent = 'No Composio apps connected yet.';
        appsList.appendChild(empty);
      } else {
        apps.forEach((a) => {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'ws-app-chip';
          chip.title = `Ask Triage Desk about ${a.name}`;
          chip.textContent = `● ${a.name}`;
          if (a.identity) {
            const idSpan = document.createElement('span');
            idSpan.className = 'ws-app-chip__id';
            idSpan.textContent = `(${a.identity})`;
            chip.appendChild(idSpan);
          }
          chip.addEventListener('click', () => {
            if (a.slug === 'googlecalendar' && window._runAssistantQuery) {
              window._runAssistantQuery("What's on my calendar today?");
            } else if (a.slug === 'gmail' && window._runAssistantQuery) {
              window._runAssistantQuery('Summarize my unread emails');
            } else if (a.slug === 'github') {
              state.workspace = 'enterprise';
              renderWorkspace();
            } else {
              showView('apps');
              $('apps-search-input').value = a.name;
              renderAppsMarket(a.name);
            }
          });
          appsList.appendChild(chip);
        });
      }
      // Render dynamic quick prompts based on connected Composio apps
      const promptsEl = $('assistant-quick-prompts');
      if (promptsEl) {
        promptsEl.textContent = '';
        const slugs = new Set(apps.map((a) => a.slug));
        const suggestions = [];
        if (slugs.has('gmail')) suggestions.push('Summarize my unread emails');
        if (slugs.has('googlecalendar')) suggestions.push("What's on my calendar today?");
        if (!slugs.has('slack')) suggestions.push('Connect Slack');
        else suggestions.push('Run morning triage');
        suggestions.forEach((q) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'assistant-prompt-pill';
          b.textContent = q;
          b.addEventListener('click', () => {
            $('assistant-input').value = q;
            if (window._runAssistantQuery) window._runAssistantQuery(q);
          });
          promptsEl.appendChild(b);
        });
      }

      const aiBadge = $('assistant-engine-badge');
      if (aiBadge) {
        const prov = state.settings.aiProvider || 'off';
        if (prov === 'off') {
          aiBadge.textContent = 'AI Off (0 RAM)';
          aiBadge.className = 'history-pill';
        } else if (prov === 'local') {
          aiBadge.textContent = `Local AI On · ${state.settings.localModel || 'qwen3:4b'} (uses RAM)`;
          aiBadge.className = 'history-pill history-pill--sent';
        } else {
          aiBadge.textContent = state.hasFireworksKey ? 'Cloud AI On · Fireworks' : 'Cloud AI (add key in Settings)';
          aiBadge.className = state.hasFireworksKey ? 'history-pill history-pill--sent' : 'history-pill';
        }
      }
      updateReplyPlaceholder();
    }

    renderHistory();
  }


  // The reply box hint must name the provider the user actually picked,
  // not always Fireworks.
  function updateReplyPlaceholder() {
    const ta = $('reply-body-input');
    if (!ta) return;
    const prov = (state.settings && state.settings.aiProvider) || 'off';
    if (prov === 'local') {
      ta.placeholder = 'Write your reply here, or let Local AI (Underkeel) draft it for you…';
    } else if (prov === 'fireworks') {
      ta.placeholder = state.hasFireworksKey
        ? 'Write your reply here, or let Fireworks AI draft it for you…'
        : 'Write your reply here (add your Fireworks key in Settings for smart auto-drafts)…';
    } else {
      ta.placeholder = 'Write your reply here (or turn on AI in Settings for smart auto-drafts)…';
    }
    const badge = $('reply-ai-badge');
    if (badge) {
      badge.textContent = prov === 'local' ? 'Local AI Draft' : prov === 'fireworks' ? 'Fireworks AI Draft' : 'AI Draft';
    }
  }

  // ---- Settings & Live Usage Rendering ----
  function renderUsage(u) {
    const data = u || state.usage;
    if (!data) return;
    state.usage = data;
    $('usage-live-calls').textContent = Number(data.liveCalls || 0).toLocaleString();
    $('usage-ai-tokens').textContent = Number(data.aiTokens || 0).toLocaleString();
    $('usage-est-cost').textContent = `$${Number(data.estimatedCost || 0).toFixed(4)}`;
    $('usage-bar-fill').style.width = `${Math.min(100, Number(data.freePercentUsed || 0))}%`;
    const updatedStr = data.lastUpdated
      ? new Date(data.lastUpdated).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : 'just now';
    $('usage-month-label').textContent = `Month ${data.month || ''} · Updated ${updatedStr}`;
    $('usage-tier-note').textContent =
      `${data.freePercentUsed || 0}% of ${(data.freeTierLimit || 20000).toLocaleString()} free monthly Composio calls · Fireworks AI: ${Number(data.aiTokens || 0).toLocaleString()} tokens ($${Number(data.aiCost || 0).toFixed(4)})`;

    const chips = $('usage-by-app');
    chips.textContent = '';
    const byApp = data.byApp || {};
    const entries = Object.entries(byApp);
    if (!entries.length) {
      const empty = document.createElement('span');
      empty.className = 'muted tiny';
      empty.textContent = 'No tool calls recorded yet this month.';
      chips.appendChild(empty);
    } else {
      entries.forEach(([appName, count]) => {
        const pill = document.createElement('span');
        pill.className = 'history-pill';
        pill.textContent = `${appName}: ${count} call${count === 1 ? '' : 's'}`;
        chips.appendChild(pill);
      });
    }
  }

  async function renderUnderkeelPanel() {
    const statusEl = $('uk-status-text');
    const listEl = $('uk-models-list');
    if (!statusEl || !listEl) return;
    statusEl.textContent = 'Checking Underkeel server…';
    const uk = await window.triageApp.getUnderkeelStatus();
    if (uk && uk.online) {
      statusEl.textContent = `Running locally at ${uk.baseUrl} ✓ (${(uk.serverModels || []).length} models ready · $0.00 cost)`;
      statusEl.className = 'connect-row__sub connect-row__sub--ok';
    } else {
      statusEl.textContent = `Underkeel not detected at ${(uk && uk.baseUrl) || 'http://127.0.0.1:11435'} — start Underkeel or switch to Cloud (Fireworks).`;
      statusEl.className = 'connect-row__sub';
    }

    listEl.textContent = '';
    if (uk && uk.device) {
      const devBanner = document.createElement('div');
      devBanner.className = 'uk-model-meta';
      devBanner.style.marginBottom = '6px';
      devBanner.textContent = `Detected device: ${uk.device.arch} · ${uk.device.ramGb} GB RAM (${uk.device.cores} cores) — ${uk.device.reason}`;
      listEl.appendChild(devBanner);
    }
    const catalog = (uk && Array.isArray(uk.catalog)) ? uk.catalog : [];
    const activeModel = state.settings.localModel || (uk && uk.device && uk.device.recommendedId) || 'qwen3:4b';
    catalog.forEach((m) => {
      const isSelected = m.id === activeModel;
      const row = document.createElement('div');
      row.className = `uk-model-row${isSelected ? ' uk-model-row--active' : ''}`;

      const info = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'connect-row__name';
      title.textContent = `${m.name.replace(' (Recommended)', '')} · ${m.sizeLabel} · ${m.license}`;
      if (m.recommended) {
        const rec = document.createElement('span');
        rec.className = 'history-pill history-pill--sent';
        rec.style.marginLeft = '8px';
        rec.textContent = 'Recommended for your device';
        title.appendChild(rec);
      }
      info.appendChild(title);
      const desc = document.createElement('div');
      desc.className = 'uk-model-meta';
      desc.textContent = m.desc;
      info.appendChild(desc);
      row.appendChild(info);

      const act = document.createElement('div');
      act.className = 'inline-actions';
      act.style.margin = '0';

      if (m.installed) {
        const useBtn = document.createElement('button');
        useBtn.type = 'button';
        useBtn.className = isSelected ? 'btn btn--primary btn--sm' : 'btn btn--secondary btn--sm';
        useBtn.textContent = isSelected ? 'Selected ✓' : 'Use Model';
        useBtn.addEventListener('click', async () => {
          state.settings = await window.triageApp.saveSettings({ aiProvider: 'local', localModel: m.id });
          renderUnderkeelPanel();
        });
        act.appendChild(useBtn);
      } else {
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'btn btn--secondary btn--sm';
        dlBtn.dataset.dlModel = m.id;
        dlBtn.textContent = `Download (${m.sizeLabel})`;
        dlBtn.addEventListener('click', async () => {
          dlBtn.disabled = true;
          dlBtn.textContent = 'Starting…';
          const r = await window.triageApp.downloadLocalModel(m.id);
          if (r && r.ok) {
            state.settings = await window.triageApp.saveSettings({ aiProvider: 'local', localModel: m.id });
            renderUnderkeelPanel();
          } else {
            dlBtn.disabled = false;
            dlBtn.textContent = 'Retry Download';
            showFriendlyError('network_error', (r && r.detail) || 'Model download failed.');
          }
        });
        act.appendChild(dlBtn);
      }
      row.appendChild(act);
      listEl.appendChild(row);
    });
  }

  async function populateFireworksModels(overrideModels = null) {
    const sel = $('set-fw-model-select');
    if (!sel) return;
    let models = overrideModels;
    if (!models) {
      const res = await window.triageApp.listFireworksModels();
      models = (res && Array.isArray(res.models)) ? res.models : [];
    }
    const current = state.settings.fireworksModel || 'accounts/fireworks/models/llama-v3p3-70b-instruct';
    sel.textContent = '';
    models.forEach((m) => {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label || m.id;
      if (m.id === current) opt.selected = true;
      sel.appendChild(opt);
    });
    if (sel.options.length && !Array.from(sel.options).some((o) => o.value === current)) {
      sel.selectedIndex = 0;
    }
  }

  function renderSettings() {
    renderUsage(state.usage);
    window.triageApp.getUsage().then((fresh) => { if (fresh) renderUsage(fresh); });

    const prov = state.settings.aiProvider || 'off';
    $('ai-mode-off').classList.toggle('seg-btn--active', prov === 'off');
    $('ai-mode-local').classList.toggle('seg-btn--active', prov === 'local');
    $('ai-mode-fireworks').classList.toggle('seg-btn--active', prov === 'fireworks');
    setVisible($('ai-off-pane'), prov === 'off');
    setVisible($('ai-local-pane'), prov === 'local');
    setVisible($('ai-fireworks-pane'), prov === 'fireworks');
    if (prov === 'local') renderUnderkeelPanel();
    if (prov === 'fireworks' && !$('set-fw-model-select').options.length) populateFireworksModels();
    updateReplyPlaceholder();

    $('set-key-status').textContent = state.apiKeyUnreadable
      ? 'Your saved Composio key could not be read on this computer. Paste it again to reconnect.'
      : state.hasApiKey && state.keyValid ? 'Saved and verified ✓' : 'Not saved';
    $('set-key-status').classList.toggle('connect-row__sub--ok', state.hasApiKey && state.keyValid);
    setVisible($('set-clear-key-btn'), state.hasApiKey || state.apiKeyUnreadable);

    $('set-fw-status').textContent = state.fireworksKeyUnreadable
      ? 'Your saved Fireworks key could not be read on this computer. Paste it again to reconnect.'
      : state.hasFireworksKey
        ? 'Active ✓ — Fireworks AI classifying emails & drafting replies'
        : 'Optional — paste your Fireworks key to activate AI triage';
    $('set-fw-status').classList.toggle('connect-row__sub--ok', state.hasFireworksKey);
    setVisible($('set-clear-fw-btn'), state.hasFireworksKey || state.fireworksKeyUnreadable);

    $('set-gmail-status').textContent = state.gmail
      ? (state.accountLabels.gmail ? `Connected as ${state.accountLabels.gmail} ✓` : 'Connected ✓')
      : 'Not connected';
    $('set-gmail-status').classList.toggle('connect-row__sub--ok', state.gmail);

    $('set-github-status').textContent = state.github
      ? (state.accountLabels.github ? `Connected as ${state.accountLabels.github} ✓` : 'Connected ✓')
      : 'Not connected';
    $('set-github-status').classList.toggle('connect-row__sub--ok', state.github);

    $('set-business-name').value = state.settings.businessName || '';
    $('set-business-desc').value = state.settings.businessDescription || '';
    $('set-recipient').value = state.settings.recipient || '';
    $('set-owner').value = state.settings.owner || '';
    $('set-repo').value = state.settings.repo || '';
    $('set-load-repos-btn').disabled = !(state.hasApiKey && state.keyValid && state.github);

    renderCustomRules();
  }

  function renderCustomRules() {
    const list = $('custom-rules-list');
    if (!list) return;
    list.textContent = '';
    const rules = Array.isArray(state.settings.customRules) ? state.settings.customRules : [];
    rules.forEach((rule, idx) => {
      const chip = document.createElement('div');
      chip.className = 'custom-rule-chip';
      const p = priorityMeta(rule.priority);
      const text = document.createElement('span');
      text.textContent = `If message mentions "${rule.keyword}" → ${p.label} (${p.code}) → ${rule.owner}`;
      chip.appendChild(text);

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'custom-rule-remove';
      rm.textContent = '×';
      rm.addEventListener('click', async () => {
        const nextRules = rules.filter((_, i) => i !== idx);
        state.settings = await window.triageApp.saveSettings({ customRules: nextRules });
        renderCustomRules();
      });
      chip.appendChild(rm);
      list.appendChild(chip);
    });
  }

  function renderHistory() {
    const sec = $('history-section');
    const list = $('history-list');
    if (!sec || !list) return;
    const items = Array.isArray(state.history) ? state.history : [];
    setVisible(sec, items.length > 0);
    list.textContent = '';
    items.slice(0, 6).forEach((entry) => {
      const row = document.createElement('div');
      row.className = 'history-row';

      const left = document.createElement('div');
      left.className = 'history-row__meta';
      const ws = document.createElement('span');
      ws.className = 'history-pill';
      ws.textContent = entry.workspace === 'smb' ? 'Small Business' : 'Product Team';
      left.appendChild(ws);
      if (entry.mode === 'sample') {
        const sim = document.createElement('span');
        sim.className = 'history-pill';
        sim.textContent = 'Sample';
        left.appendChild(sim);
      }
      const desc = document.createElement('span');
      desc.textContent = `${entry.target || 'Summary'} · ${entry.triagedCount || 0} sorted`;
      left.appendChild(desc);

      const right = document.createElement('div');
      right.className = 'history-row__meta';
      const outcome = document.createElement('span');
      outcome.className = `history-pill${entry.sent ? ' history-pill--sent' : ''}`;
      outcome.textContent = entry.sent ? 'Approved & Sent' : 'Kept as draft';
      right.appendChild(outcome);
      const time = document.createElement('span');
      time.className = 'muted tiny';
      try { time.textContent = new Date(entry.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch {}
      right.appendChild(time);

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn--ghost btn--sm';
      openBtn.style.padding = '3px 8px';
      openBtn.style.fontSize = '12px';
      openBtn.textContent = entry.sent ? 'View' : 'Open Draft';
      openBtn.addEventListener('click', () => {
        state.draftFilter = entry.sent ? 'sent' : 'unsent';
        state.selectedDraftId = entry.id;
        renderDraftsView();
        showView('drafts');
        syncLiveGmailDrafts();
      });
      right.appendChild(openBtn);

      const rerunBtn = document.createElement('button');
      rerunBtn.type = 'button';
      rerunBtn.className = 'btn btn--secondary btn--sm';
      rerunBtn.style.padding = '3px 9px';
      rerunBtn.style.fontSize = '12px';
      rerunBtn.textContent = 'Run again';
      rerunBtn.addEventListener('click', async () => {
        const ws = entry.workspace === 'enterprise' ? 'enterprise' : 'smb';
        state.workspace = ws;
        await window.triageApp.saveSettings({ workspace: ws });
        startRun(entry.mode === 'sample' ? 'sample' : 'live');
      });
      right.appendChild(rerunBtn);

      row.appendChild(left);
      row.appendChild(right);
      list.appendChild(row);
    });
  }

  // ---- Dev Trace ----
  function renderDevTrace() {
    const list = $('dev-trace-list');
    if (!list) return;
    list.textContent = '';
    if (!state.traceItems.length) {
      const empty = document.createElement('div');
      empty.className = 'dev-trace-empty';
      empty.textContent = 'Run a triage (live or sample) to see the Composio steps execute here.';
      list.appendChild(empty);
      return;
    }
    state.traceItems.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'dev-trace-item';
      const tag = document.createElement('span');
      tag.className = `dev-trace-tag${item.mode === 'sample' ? ' dev-trace-tag--sample' : ''}`;
      tag.textContent = item.mode === 'sample' ? 'SIM' : 'LIVE';
      row.appendChild(tag);
      const title = document.createElement('span');
      title.className = 'dev-trace-title';
      title.textContent = item.title;
      row.appendChild(title);
      if (item.detail) {
        const detail = document.createElement('span');
        detail.className = 'dev-trace-detail';
        detail.textContent = `— ${item.detail}`;
        row.appendChild(detail);
      }
      list.appendChild(row);
    });
    list.scrollTop = list.scrollHeight;
  }

  // ---- Running Progress ----
  const STEP_ORDER = ['connecting', 'fetching', 'sorting', 'drafting'];
  function updateRunProgress(activeStep) {
    const idx = STEP_ORDER.indexOf(activeStep);
    document.querySelectorAll('#run-steps-list .run-step').forEach((li) => {
      const stepIdx = STEP_ORDER.indexOf(li.dataset.runStep);
      li.classList.toggle('run-step--done', idx > stepIdx);
      li.classList.toggle('run-step--active', li.dataset.runStep === activeStep);
    });
    if (activeStep === 'sending') {
      $('running-heading').textContent = 'Sending your approved summary…';
      $('running-sub').textContent = 'Delivering your summary email through Gmail.';
    } else {
      $('running-heading').textContent = state.currentMode === 'sample' ? 'Preparing sample walkthrough…' : 'Working on your summary…';
      $('running-sub').textContent = 'This usually takes a few seconds. Nothing will be sent without your OK.';
    }
  }

  // ---- Interactive Approval Gate ----
  function updateDraftEditedState() {
    const edited =
      $('draft-subject-input').value !== state.originalDraft.subject ||
      $('draft-body-input').value !== state.originalDraft.body;
    setVisible($('draft-edited-badge'), edited);
    setVisible($('draft-reset-btn'), edited);
  }

  function renderPoliciesView() {
    const lockedEl = $('locked-guardrails-list');
    if (lockedEl) {
      lockedEl.textContent = '';
      (state.policy.lockedGuardrails || []).forEach((g) => {
        const li = document.createElement('li');
        li.textContent = g;
        lockedEl.appendChild(li);
      });
    }
    const input = $('policy-playbook-input');
    if (input) input.value = state.policy.playbook || '';
    setVisible($('policy-feedback'), false);
  }

  // ---- In-App Drafts Manager (synced live with Gmail Drafts via @composio/core) ----
  async function syncLiveGmailDrafts() {
    if (!state.hasApiKey || !state.gmail) return;
    state.loadingGmailDrafts = true;
    renderDraftsView();
    const res = await window.triageApp.listGmailDrafts();
    state.loadingGmailDrafts = false;
    if (res && res.ok && Array.isArray(res.drafts)) {
      state.liveGmailDrafts = res.drafts;
      if (res.usage) renderUsage(res.usage);
    }
    renderDraftsView();
  }

  function getMergedDraftEntries() {
    const live = Array.isArray(state.liveGmailDrafts) ? state.liveGmailDrafts : [];
    const local = Array.isArray(state.history) ? state.history : [];
    // Show live Gmail drafts first (with full online text), followed by local sent/sample entries
    const liveSubjects = new Set(live.map((d) => `${d.recipient}|${d.subject}`.toLowerCase()));
    const merged = [...live];
    for (const loc of local) {
      const key = `${loc.recipient || ''}|${loc.subject || loc.target || ''}`.toLowerCase();
      if (!loc.sent && liveSubjects.has(key)) continue;
      merged.push(loc);
    }
    return merged;
  }

  function renderDraftsView() {
    document.querySelectorAll('[data-draft-filter]').forEach((b) => {
      b.classList.toggle('muse-filter--active', b.dataset.draftFilter === state.draftFilter);
    });
    const listEl = $('drafts-list');
    if (!listEl) return;
    listEl.textContent = '';

    if (state.loadingGmailDrafts && !state.liveGmailDrafts.length) {
      const loading = document.createElement('div');
      loading.className = 'issue-empty';
      loading.textContent = 'Syncing your live Gmail drafts via Composio…';
      listEl.appendChild(loading);
      return;
    }

    const all = getMergedDraftEntries();
    const filtered = all.filter((e) => {
      if (state.draftFilter === 'unsent') return !e.sent;
      if (state.draftFilter === 'sent') return Boolean(e.sent);
      return true;
    });

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'issue-empty';
      empty.textContent = state.draftFilter === 'unsent'
        ? 'No unsent drafts right now. Run a triage to create a draft here.'
        : 'No items in this view.';
      listEl.appendChild(empty);
      setVisible($('draft-editor-empty'), true);
      setVisible($('draft-editor-wrap'), false);
      return;
    }

    if (!state.selectedDraftId || !filtered.some((e) => e.id === state.selectedDraftId)) {
      state.selectedDraftId = filtered[0].id;
    }

    filtered.forEach((entry) => {
      const card = document.createElement('article');
      card.className = `muse-card${entry.id === state.selectedDraftId ? ' muse-card--selected' : ''}`;
      card.addEventListener('click', () => {
        state.selectedDraftId = entry.id;
        renderDraftsView();
      });

      const top = document.createElement('div');
      top.className = 'muse-card__top';
      const left = document.createElement('div');
      left.className = 'muse-card__left';
      const tag = document.createElement('span');
      tag.className = `history-pill${entry.sent ? ' history-pill--sent' : ''}`;
      tag.textContent = entry.sent ? 'Sent ✓' : (entry.source === 'gmail' ? 'Gmail Draft' : 'Local Draft');
      left.appendChild(tag);
      const ws = document.createElement('span');
      ws.className = 'muse-sender';
      ws.textContent = entry.workspace === 'reply' ? 'Reply' : (entry.workspace === 'smb' ? 'Small Business' : 'Product Team');
      left.appendChild(ws);
      top.appendChild(left);

      const time = document.createElement('span');
      time.className = 'muted tiny';
      try { time.textContent = new Date(entry.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch {}
      top.appendChild(time);
      card.appendChild(top);

      const title = document.createElement('h4');
      title.className = 'muse-card__title';
      title.textContent = entry.subject || entry.target || 'Draft Summary';
      card.appendChild(title);

      const sub = document.createElement('p');
      sub.className = 'muse-card__why';
      sub.textContent = `To: ${entry.recipient || 'Not set'}`;
      card.appendChild(sub);

      listEl.appendChild(card);
    });

    const active = filtered.find((e) => e.id === state.selectedDraftId);
    if (!active) {
      setVisible($('draft-editor-empty'), true);
      setVisible($('draft-editor-wrap'), false);
      return;
    }
    setVisible($('draft-editor-empty'), false);
    setVisible($('draft-editor-wrap'), true);
    setVisible($('ed-draft-feedback'), false);
    $('ed-draft-to').textContent = active.recipient || '(No recipient)';
    $('ed-draft-status').textContent = active.sent ? 'Sent ✓' : (active.source === 'gmail' ? 'Live Gmail Draft' : 'Unsent Draft');
    $('ed-draft-status').className = `history-pill${active.sent ? ' history-pill--sent' : ''}`;
    $('ed-draft-subject').value = active.subject || active.target || '';
    $('ed-draft-body').value = active.body || '';
    $('ed-draft-send-btn').disabled = Boolean(active.sent);
    $('ed-draft-send-btn').textContent = active.sent ? 'Already Sent ✓' : 'Approve & Send Now';
  }

  // ---- Composio App Market Rendering (instant from cache, background refresh) ----
  function drawAppsGrid(apps) {
    const grid = $('apps-grid');
    if (!grid) return;
    grid.textContent = '';
    if (!apps.length) {
      grid.textContent = 'No matching apps found.';
      return;
    }
    apps.forEach((appItem) => {
      const card = document.createElement('article');
      card.className = `app-card${appItem.connected ? ' app-card--connected' : ''}`;

      const top = document.createElement('div');
      const head = document.createElement('div');
      head.className = 'app-card__head';
      const name = document.createElement('span');
      name.className = 'app-card__name';
      name.textContent = appItem.name;
      head.appendChild(name);

      const badge = document.createElement('span');
      badge.className = `history-pill${appItem.connected ? ' history-pill--sent' : ''}`;
      badge.textContent = appItem.connected ? 'Connected ✓' : appItem.category;
      head.appendChild(badge);
      top.appendChild(head);

      const desc = document.createElement('p');
      desc.className = 'app-card__desc';
      desc.textContent = appItem.desc;
      top.appendChild(desc);
      card.appendChild(top);

      const foot = document.createElement('div');
      foot.className = 'app-card__foot';

      const toolsBtn = document.createElement('button');
      toolsBtn.type = 'button';
      toolsBtn.className = 'btn btn--ghost btn--sm';
      toolsBtn.textContent = 'View Tools';
      toolsBtn.addEventListener('click', async () => {
        toolsBtn.disabled = true;
        toolsBtn.textContent = 'Pulling tools…';
        const tr = await window.triageApp.listAppTools(appItem.slug);
        toolsBtn.disabled = false;
        toolsBtn.textContent = 'View Tools';
        const panel = $('app-tools-panel');
        const list = $('app-tools-list');
        $('app-tools-title').textContent = `${appItem.name} — ${(tr.tools || []).length} live tools`;
        list.textContent = '';
        if (tr && tr.ok && tr.tools.length) {
          tr.tools.forEach((t) => {
            const row = document.createElement('div');
            row.className = 'app-tool-row';
            const slugEl = document.createElement('span');
            slugEl.className = 'app-tool-slug';
            slugEl.textContent = t.slug;
            row.appendChild(slugEl);
            if (t.description) {
              const d = document.createElement('span');
              d.className = 'muted';
              d.textContent = t.description;
              row.appendChild(d);
            }
            list.appendChild(row);
          });
        } else {
          list.textContent = 'Add your Composio key in Settings to inspect live tools for this app.';
        }
        setVisible(panel, true);
        panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
      foot.appendChild(toolsBtn);

      const connBtn = document.createElement('button');
      connBtn.type = 'button';
      connBtn.className = appItem.connected ? 'btn btn--secondary btn--sm' : 'btn btn--primary btn--sm';
      connBtn.textContent = appItem.connected ? 'Reconnect' : 'Connect';
      connBtn.addEventListener('click', () => triggerConnect(appItem.slug, connBtn));
      foot.appendChild(connBtn);

      card.appendChild(foot);
      grid.appendChild(card);
    });
  }

  async function renderAppsMarket(search = '') {
    const q = String(search || '').trim().toLowerCase();
    // Instant draw from cached catalog if we already have it
    if (state.cachedApps.length) {
      const connectedSlugs = new Set((state.connectedApps || []).map((a) => a.slug));
      const instant = state.cachedApps
        .map((a) => ({ ...a, connected: connectedSlugs.has(a.slug) }))
        .filter((a) => !q || a.name.toLowerCase().includes(q) || a.slug.toLowerCase().includes(q) || a.category.toLowerCase().includes(q));
      drawAppsGrid(instant);
      if (!q) return; // No need to refetch default catalog on every tab click
    } else {
      const grid = $('apps-grid');
      if (grid) grid.textContent = 'Loading Composio apps…';
    }

    const res = await window.triageApp.listMarketplaceApps(search);
    const apps = (res && Array.isArray(res.apps)) ? res.apps : [];
    if (!q && apps.length) state.cachedApps = apps;
    drawAppsGrid(apps);
  }

  function renderUrgencyCounts() {
    const isSmb = state.gateContext && state.gateContext.workspace === 'smb';
    const counts = { urgent: 0, normal: 0, low: 0 };
    state.gateItems.forEach((it) => {
      counts[priorityMeta(it.priority).cls] += 1;
    });
    const countsEl = $('urgency-counts');
    countsEl.textContent = '';
    [
      { key: 'urgent', label: 'Urgent', cls: 'count-chip--urgent' },
      { key: 'normal', label: 'Normal', cls: 'count-chip--normal' },
      { key: 'low', label: isSmb ? 'Promos / Low' : 'Low Priority', cls: 'count-chip--low' },
    ].forEach((spec) => {
      const chip = document.createElement('span');
      chip.className = `count-chip ${spec.cls}`;
      chip.textContent = `${counts[spec.key]} ${spec.label}`;
      countsEl.appendChild(chip);
    });
  }

  function extractEmailAddress(raw) {
    const s = String(raw || '');
    const m = s.match(/<([^>]+@[^>]+)>/);
    if (m) return m[1].trim();
    const m2 = s.match(/[^\s<>]+@[^\s<>]+/);
    return m2 ? m2[0].trim() : '';
  }

  function findCrmContact(email) {
    if (!email) return null;
    const low = String(email).toLowerCase();
    return (state.crm || []).find((c) => String(c.email || '').toLowerCase() === low) || null;
  }

  function getReadyBatchDrafts() {
    return (state.gateItems || [])
      .filter((it) => it.included !== false && it.needsReply !== false && String(it.draftBody || '').trim())
      .map((it) => ({
        to: extractEmailAddress(it.rawAuthor || it.author),
        subject: it.draftSubject || (it.title && !/^re:/i.test(it.title) ? `Re: ${it.title}` : (it.title || 'Re: Your message')),
        body: String(it.draftBody || '').trim(),
      }))
      .filter((d) => d.to && d.to.includes('@'));
  }

  function updateBatchApproveButton() {
    const btn = $('btn-batch-approve-all');
    if (!btn) return;
    const ready = getReadyBatchDrafts();
    btn.textContent = state.currentMode === 'sample'
      ? `Approve & Send All (${ready.length} Sample)`
      : `Approve & Send All (${ready.length} Ready)`;
    btn.disabled = ready.length === 0;
  }

  function renderSelectedEmailPane(forceComposer = false) {
    const item = state.gateItems[state.selectedItemIndex];
    const fb = $('reply-feedback');
    setVisible(fb, false);
    setVisible($('sel-crm-form'), false);
    if (!item) {
      $('sel-email-subject').textContent = 'No message selected';
      $('sel-email-from').textContent = '';
      $('sel-email-snippet').textContent = '';
      $('sel-email-why').textContent = '';
      setVisible($('no-reply-box'), false);
      setVisible($('reply-composer-wrap'), false);
      updateBatchApproveButton();
      return;
    }
    $('sel-email-subject').textContent = item.title || '(No subject)';
    $('sel-email-from').textContent = item.rawAuthor || item.author || '';
    $('sel-email-snippet').textContent = item.snippet || 'Open this message in Gmail to view the full thread.';
    $('sel-email-why').textContent = item.note ? `Why: ${item.note}` : '';

    const replyAddr = extractEmailAddress(item.rawAuthor || item.author) || '';
    const crm = findCrmContact(replyAddr);
    const crmBadge = $('sel-crm-badge');
    if (crm) {
      crmBadge.textContent = crm.note ? `Known Contact · ${crm.note}` : 'Known Contact ✓';
      crmBadge.className = 'history-pill history-pill--sent';
      $('sel-crm-toggle-btn').textContent = 'Edit CRM note';
    } else {
      crmBadge.textContent = 'New contact — not in CRM';
      crmBadge.className = 'history-pill';
      $('sel-crm-toggle-btn').textContent = '+ Save to CRM';
    }

    const needsReply = forceComposer || item.needsReply !== false;
    setVisible($('no-reply-box'), !needsReply);
    setVisible($('reply-composer-wrap'), needsReply);

    if (needsReply) {
      $('reply-to-label').textContent = replyAddr || '(No reply address)';
      const defaultSubj = item.title && !/^re:/i.test(item.title) ? `Re: ${item.title}` : (item.title || 'Re: Your message');
      $('reply-subject-input').value = item.draftSubject || defaultSubj;
      const hasAiDraft = Boolean(item.suggestedReply && item.suggestedReply.trim());
      setVisible($('reply-ai-badge'), hasAiDraft);
      $('reply-body-input').value = item.draftBody !== undefined ? item.draftBody : (hasAiDraft ? item.suggestedReply : '');
    }
    updateBatchApproveButton();
  }

  function setRightTab(tab) {
    state.rightTab = tab === 'summary' ? 'summary' : 'email';
    $('right-tab-email').classList.toggle('muse-filter--active', state.rightTab === 'email');
    $('right-tab-summary').classList.toggle('muse-filter--active', state.rightTab === 'summary');
    setVisible($('right-pane-email'), state.rightTab === 'email');
    setVisible($('right-pane-summary'), state.rightTab === 'summary');
  }

  function rebuildDraftFromBoard() {
    if (!state.gateContext) return;
    const included = state.gateItems.filter((it) => it.included !== false);
    const skipped = state.gateItems.length - included.length;
    const isSmb = state.gateContext.workspace === 'smb';
    const header = isSmb
      ? `Morning Summary — ${state.gateContext.owner}`
      : `GitHub Summary — ${state.gateContext.owner}/${state.gateContext.repo}`;
    const lines = [
      header,
      `${included.length} item(s) included${skipped > 0 ? ` (${skipped} skipped)` : ''}.`,
      '',
    ];
    if (!included.length) lines.push('All clear — nothing selected to send right now.', '');
    included.forEach((item) => {
      const p = priorityMeta(item.priority);
      lines.push(`• [${p.label}] ${item.title}`);
      if (item.author) lines.push(`  From: ${item.author} · Assigned: ${item.owner || 'Owner'}`);
      if (item.snippet) lines.push(`  "${item.snippet}"`);
      if (item.note) lines.push(`  Why: ${item.note}`);
      if (item.url && !isSmb) lines.push(`  ${item.url}`);
      lines.push('');
    });
    lines.push('— Prepared by Triage Desk (approved by human before sending)');
    $('draft-body-input').value = lines.join('\n');
    updateDraftEditedState();
    renderUrgencyCounts();
  }

  function renderGateCards() {
    const listEl = $('issues-list');
    if (!listEl) return;
    listEl.textContent = '';

    document.querySelectorAll('[data-gate-filter]').forEach((b) => {
      b.classList.toggle('muse-filter--active', b.dataset.gateFilter === state.gateFilter);
    });

    const filtered = state.gateItems.filter((item) => {
      if (state.gateFilter === 'focus') return item.priority !== 'P3' && item.included !== false;
      if (state.gateFilter === 'low') return item.priority === 'P3' || item.included === false;
      return true;
    });

    if (!filtered.length) {
      const isSmb = state.gateContext && state.gateContext.workspace === 'smb';
      const empty = document.createElement('div');
      empty.className = 'issue-empty';
      if (state.gateItems.length === 0) {
        empty.textContent = isSmb
          ? 'All clear — you have 0 unread emails right now.'
          : `All clear — ${state.gateContext.owner}/${state.gateContext.repo} has 0 open GitHub Issues right now (pull requests are skipped automatically).`;
      } else {
        empty.textContent = isSmb
          ? 'Nothing urgent or needing attention here — click "All" or "Promos & Low" to see skipped emails.'
          : 'No items match this filter — click "All" to view every issue.';
      }
      listEl.appendChild(empty);
      return;
    }

    const cyclePriority = (p) => (p === 'P1' ? 'P2' : p === 'P2' ? 'P3' : 'P1');

    filtered.forEach((item) => {
      const realIndex = state.gateItems.indexOf(item);
      const isSelected = realIndex === state.selectedItemIndex;
      const p = priorityMeta(item.priority);
      const card = document.createElement('article');
      card.className = `muse-card${item.included === false ? ' muse-card--skipped' : ''}${isSelected ? ' muse-card--selected' : ''}`;
      card.addEventListener('click', () => {
        state.selectedItemIndex = realIndex;
        renderGateCards();
        renderSelectedEmailPane();
        setRightTab('email');
      });

      const top = document.createElement('div');
      top.className = 'muse-card__top';

      const left = document.createElement('div');
      left.className = 'muse-card__left';

      const prioBtn = document.createElement('button');
      prioBtn.type = 'button';
      prioBtn.className = `muse-prio-pill muse-prio-pill--${p.cls}`;
      prioBtn.textContent = p.label;
      prioBtn.title = 'Click to change priority';
      prioBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        item.priority = cyclePriority(item.priority);
        renderGateCards();
        rebuildDraftFromBoard();
      });
      left.appendChild(prioBtn);

      const sender = document.createElement('span');
      sender.className = 'muse-sender';
      sender.textContent = item.author || item.owner || '';
      left.appendChild(sender);
      top.appendChild(left);

      const incBtn = document.createElement('button');
      incBtn.type = 'button';
      incBtn.className = 'btn btn--ghost btn--sm';
      incBtn.style.padding = '2px 7px';
      incBtn.style.fontSize = '11px';
      incBtn.textContent = item.included === false ? 'Skipped' : 'In Summary ✓';
      incBtn.title = 'Toggle whether this is included in the Morning Summary';
      incBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        item.included = item.included === false ? true : false;
        renderGateCards();
        rebuildDraftFromBoard();
      });
      top.appendChild(incBtn);

      card.appendChild(top);

      const title = document.createElement('h4');
      title.className = 'muse-card__title';
      title.textContent = item.title || '(No subject)';
      card.appendChild(title);

      if (item.note) {
        const why = document.createElement('p');
        why.className = 'muse-card__why';
        why.textContent = item.note;
        card.appendChild(why);
      }

      listEl.appendChild(card);
    });
  }

  function renderGate(payload) {
    state.waitingAtGate = true;
    const isSample = payload.mode === 'sample';
    const isSmb = payload.workspace === 'smb';
    state.gateContext = payload;
    state.gateItems = (Array.isArray(payload.triaged) ? payload.triaged : []).map((it) => ({
      ...it,
      included: it.included !== undefined ? Boolean(it.included) : it.priority !== 'P3',
      draftSubject: it.title && !/^re:/i.test(it.title) ? `Re: ${it.title}` : (it.title || 'Re: Your message'),
      draftBody: (it.suggestedReply && String(it.suggestedReply).trim()) || '',
    }));
    const hasFocusItems = state.gateItems.some((it) => it.priority !== 'P3' && it.included !== false);
    state.gateFilter = hasFocusItems ? 'focus' : 'all';
    state.selectedItemIndex = 0;

    const modePill = $('gate-mode-pill');
    modePill.textContent = isSample ? 'Sample Preview' : (isSmb ? 'Gmail Inbox → Gmail Draft' : 'GitHub Issues → Gmail Draft');
    modePill.classList.toggle('mode-pill--sample', isSample);
    $('gate-repo-line').textContent = isSmb
      ? `Pulling unread Gmail emails for ${payload.owner} · ${state.gateItems.length} checked`
      : `Pulling open GitHub Issues from ${payload.owner}/${payload.repo} (pull requests skipped) · ${state.gateItems.length} open issue(s)`;

    // Tailor filter & right-pane tab labels cleanly to the active workspace
    const lowFilterBtn = document.querySelector('[data-gate-filter="low"]');
    if (lowFilterBtn) lowFilterBtn.textContent = isSmb ? 'Promos & Low' : 'Low Priority';
    setVisible($('right-tab-email'), isSmb);

    renderUrgencyCounts();
    renderGateCards();
    if (isSmb) renderSelectedEmailPane();
    setRightTab(isSmb ? 'email' : 'summary');

    state.originalDraft = { subject: payload.subject || '', body: payload.body || '' };
    $('draft-to').textContent = payload.recipient || '';
    $('draft-subject-input').value = state.originalDraft.subject;
    $('draft-body-input').value = state.originalDraft.body;
    setVisible($('gate-open-gmail-btn'), !isSample);
    updateDraftEditedState();

    $('btn-approve').disabled = false;
    $('btn-deny').disabled = false;
    $('btn-approve').textContent = isSample ? 'Approve (Sample)' : 'Approve & Send';
    showView('gate');
  }

  function renderComplete(payload) {
    state.waitingAtGate = false;
    const isSample = payload.mode === 'sample';
    const sent = Boolean(payload.sent);
    $('complete-icon').textContent = sent ? '✓' : '✎';
    if (isSample) {
      $('complete-title').textContent = sent ? 'Sample walkthrough complete (approved)' : 'Sample walkthrough complete (kept as draft)';
      $('complete-message').textContent = sent
        ? `In a real run, your summary of ${payload.triagedCount} item(s) would now be sent to ${payload.recipient}.`
        : 'In a real run, nothing would be sent and your summary would stay safely in Gmail Drafts.';
    } else if (sent) {
      $('complete-title').textContent = 'Summary email sent';
      $('complete-message').textContent = `Your summary of ${payload.triagedCount} item(s) was sent to ${payload.recipient} after your approval.`;
    } else {
      $('complete-title').textContent = 'Kept as a draft — nothing was sent';
      $('complete-message').textContent = `Your summary of ${payload.triagedCount} item(s) is waiting in your Gmail Drafts folder.`;
    }
    if (Array.isArray(payload.history)) state.history = payload.history;
    setVisible($('complete-sample-note'), isSample);
    setVisible($('complete-open-gmail-btn'), !isSample && !sent);
    showView('complete');
  }

  // ---- Actions ----
  async function refreshConnections() {
    if (!state.hasApiKey) {
      state.keyValid = false; state.github = false; state.gmail = false;
      state.accountLabels = { github: '', gmail: '' };
      state.connectedApps = [];
      return;
    }
    const res = await window.triageApp.checkConnections();
    state.keyValid = Boolean(res && res.keyValid);
    state.github = Boolean(res && res.github);
    state.gmail = Boolean(res && res.gmail);
    state.accountLabels = (res && res.accountLabels) || { github: '', gmail: '' };
    state.connectedApps = (res && Array.isArray(res.connectedApps)) ? res.connectedApps : [];
  }

  let pollTimer = null;
  function startConnectionPoll(toolkit) {
    if (pollTimer) clearInterval(pollTimer);
    let tries = 0;
    pollTimer = setInterval(async () => {
      tries += 1;
      await refreshConnections();
      if (state.activeView === 'onboarding') renderWizard();
      if (state.activeView === 'settings') renderSettings();
      const done = toolkit === 'github' ? state.github : state.gmail;
      if (done || tries >= 25) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }, 3000);
  }

  async function triggerConnect(toolkit, btn) {
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Opening…';
    const res = await window.triageApp.connectToolkit(toolkit);
    btn.disabled = false;
    btn.textContent = orig;
    if (res && res.ok) {
      state.pendingOAuthUntil = Date.now() + 180000; // Watch focus for 3 min while user finishes OAuth
      startConnectionPoll(toolkit);
    } else {
      showFriendlyError((res && res.errorCode) || 'unknown', (res && res.detail) || '');
    }
  }

  async function loadReposInto(btn, row, select, ownerEl, repoEl, quickEl, silent = false) {
    btn.disabled = true;
    btn.textContent = 'Loading…';
    const res = await window.triageApp.listRepos();
    btn.disabled = false;
    btn.textContent = 'Refresh projects';
    if (res && res.ok && Array.isArray(res.repos) && res.repos.length) {
      select.textContent = '';
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = `Choose from your ${res.repos.length} GitHub projects…`;
      select.appendChild(ph);
      res.repos.forEach((r) => {
        const opt = document.createElement('option');
        opt.value = `${r.owner}/${r.repo}`;
        opt.textContent = r.private ? `${r.fullName} (private)` : r.fullName;
        select.appendChild(opt);
      });
      setVisible(row, true);
      select.onchange = () => {
        const parsed = parseGitHubInput(select.value);
        if (parsed) {
          ownerEl.value = parsed.owner;
          repoEl.value = parsed.repo;
          if (quickEl) quickEl.value = `${parsed.owner}/${parsed.repo}`;
        }
      };
    } else if (!silent) {
      showFriendlyError((res && res.errorCode) || 'github_not_connected', (res && res.detail) || '');
    }
  }

  async function startRun(mode) {
    hideError();
    state.currentMode = mode;
    state.lastRunMode = mode;
    state.waitingAtGate = false;
    state.traceItems = [];
    renderDevTrace();
    updateRunProgress('connecting');
    showView('running');
    await window.triageApp.startRun({ mode, workspace: state.workspace });
  }

  async function sendDecision(decision) {
    if (!state.waitingAtGate) return;
    $('btn-approve').disabled = true;
    $('btn-deny').disabled = true;
    if (decision === 'approve') {
      updateRunProgress('sending');
      showView('running');
      await window.triageApp.gateDecision({
        decision: 'approve',
        subject: $('draft-subject-input').value,
        body: $('draft-body-input').value,
      });
    } else {
      await window.triageApp.gateDecision({ decision: 'deny' });
    }
  }

  // ---- Event Wiring ----
  function bindEvents() {
    $('error-dismiss-btn').addEventListener('click', hideError);

    // Multi-turn Conversational Composio Chatbot
    const renderChatThread = () => {
      const thread = $('assistant-chat-thread');
      if (!thread) return;
      thread.textContent = '';
      setVisible(thread, state.chatHistory.length > 0);
      setVisible($('assistant-clear-btn'), state.chatHistory.length > 0);
      state.chatHistory.forEach((m) => {
        const bubble = document.createElement('div');
        bubble.className = `chat-msg chat-msg--${m.role === 'user' ? 'user' : 'assistant'}`;
        bubble.textContent = m.content;
        thread.appendChild(bubble);
      });
      thread.scrollTop = thread.scrollHeight;
    };

    const runAssistantQuery = async (overrideText) => {
      const input = $('assistant-input');
      const q = String(overrideText !== undefined ? overrideText : input.value).trim();
      if (!q) return;
      input.value = '';
      state.chatHistory.push({ role: 'user', content: q });
      state.chatHistory.push({ role: 'assistant', content: 'Thinking…' });
      renderChatThread();

      const btn = $('assistant-send-btn');
      btn.disabled = true;
      const res = await window.triageApp.askAssistant({
        text: q,
        history: state.chatHistory.slice(0, -2),
      });
      btn.disabled = false;

      const replyText = (res && res.ok)
        ? res.text
        : ((res && res.detail) || 'Could not reach AI engine. Check Settings → AI Engine.');
      state.chatHistory[state.chatHistory.length - 1] = { role: 'assistant', content: replyText };
      renderChatThread();

      if (res && res.usage) renderUsage(res.usage);

      // Handle live control actions returned by the chatbot
      const act = res && res.action;
      if (act && act.type === 'switch_workspace') {
        state.workspace = act.workspace;
        renderWorkspace();
      } else if (act && act.type === 'start_run') {
        startRun(act.mode || 'live');
      } else if (act && act.type === 'open_apps') {
        showView('apps');
        $('apps-search-input').value = act.query || '';
        renderAppsMarket(act.query || '');
      } else if (act && act.type === 'open_settings') {
        renderSettings();
        showView('settings');
      } else if (act && act.type === 'open_policies') {
        renderPoliciesView();
        showView('policies');
      } else if (act && act.type === 'policy_updated' && act.policy) {
        state.policy = act.policy;
      } else if (act && act.type === 'reload_settings') {
        const fresh = await window.triageApp.getState();
        state.settings = fresh.settings || state.settings;
      } else if (act && act.type === 'refresh_connections') {
        startConnectionPoll('custom');
      }
    };
    window._runAssistantQuery = runAssistantQuery;
    $('assistant-send-btn').addEventListener('click', () => runAssistantQuery());
    $('assistant-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runAssistantQuery();
    });
    $('assistant-clear-btn').addEventListener('click', () => {
      state.chatHistory = [];
      renderChatThread();
    });
    $('assistant-settings-link').addEventListener('click', () => {
      renderSettings();
      showView('settings');
    });

    // AI Engine Switcher (Off vs Local Underkeel vs Cloud Fireworks)
    document.querySelectorAll('[data-ai-provider]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextProv = ['off', 'local', 'fireworks'].includes(btn.dataset.aiProvider)
          ? btn.dataset.aiProvider
          : 'off';
        state.settings = await window.triageApp.saveSettings({ aiProvider: nextProv });
        renderSettings();
      });
    });
    $('uk-refresh-btn').addEventListener('click', () => renderUnderkeelPanel());
    window.triageApp.onModelDownloadProgress((p) => {
      if (!p || !p.modelId) return;
      const btn = document.querySelector(`[data-dl-model="${p.modelId}"]`);
      if (btn) {
        btn.textContent = p.status === 'done' ? 'Installed ✓' : `Downloading ${p.percent || 0}%…`;
      }
    });

    // Topbar — every tab switch is 0ms synchronous; network syncs happen quietly in background
    $('nav-workspace-btn').addEventListener('click', () => {
      if (state.waitingAtGate) { window.triageApp.cancelRun(); state.waitingAtGate = false; }
      returnHome();
    });
    $('nav-drafts-btn').addEventListener('click', () => {
      if (state.waitingAtGate) { window.triageApp.cancelRun(); state.waitingAtGate = false; }
      renderDraftsView();
      showView('drafts');
      if (Date.now() - state.lastDraftsSyncAt > 30000) {
        state.lastDraftsSyncAt = Date.now();
        syncLiveGmailDrafts();
      }
    });
    $('drafts-back-btn').addEventListener('click', returnHome);
    document.querySelectorAll('[data-draft-filter]').forEach((b) => {
      b.addEventListener('click', () => {
        state.draftFilter = b.dataset.draftFilter;
        renderDraftsView();
      });
    });
    $('ed-draft-save-btn').addEventListener('click', async () => {
      if (!state.selectedDraftId) return;
      state.history = await window.triageApp.updateDraftEntry({
        id: state.selectedDraftId,
        subject: $('ed-draft-subject').value,
        body: $('ed-draft-body').value,
      });
      const fb = $('ed-draft-feedback');
      fb.textContent = 'Draft edits saved ✓';
      fb.className = 'field-feedback field-feedback--ok';
      setVisible(fb, true);
      renderDraftsView();
    });
    $('ed-draft-delete-btn').addEventListener('click', async () => {
      if (!state.selectedDraftId) return;
      state.history = await window.triageApp.deleteDraftEntry(state.selectedDraftId);
      state.selectedDraftId = null;
      renderDraftsView();
    });
    $('ed-draft-send-btn').addEventListener('click', async () => {
      const entry = getMergedDraftEntries().find((e) => e.id === state.selectedDraftId);
      if (!entry || entry.sent) return;
      const btn = $('ed-draft-send-btn');
      const fb = $('ed-draft-feedback');
      btn.disabled = true; btn.textContent = 'Sending…';
      const res = await window.triageApp.replyAction({
        entryId: entry.id,
        action: 'send',
        to: entry.recipient,
        subject: $('ed-draft-subject').value,
        body: $('ed-draft-body').value,
        mode: entry.mode === 'sample' ? 'sample' : 'live',
      });
      if (res && res.ok) {
        if (res.history) state.history = res.history;
        if (res.usage) renderUsage(res.usage);
        renderDraftsView();
        fb.textContent = entry.mode === 'sample' ? 'Sample draft approved!' : `Sent to ${entry.recipient} ✓`;
        fb.className = 'field-feedback field-feedback--ok';
        setVisible(fb, true);
      } else {
        btn.disabled = false; btn.textContent = 'Approve & Send Now';
        fb.textContent = (res && res.detail) || 'Could not send email.';
        fb.className = 'field-feedback field-feedback--err';
        setVisible(fb, true);
      }
    });
    $('ws-add-app-btn').addEventListener('click', () => {
      showView('apps');
      $('apps-search-input').value = '';
      renderAppsMarket('');
    });
    $('nav-policies-btn').addEventListener('click', () => {
      if (state.waitingAtGate) { window.triageApp.cancelRun(); state.waitingAtGate = false; }
      renderPoliciesView();
      showView('policies');
    });
    $('policies-back-btn').addEventListener('click', returnHome);
    $('policy-save-btn').addEventListener('click', async () => {
      state.policy = await window.triageApp.savePolicy($('policy-playbook-input').value);
      const fb = $('policy-feedback');
      fb.textContent = 'Playbook saved ✓ — active on your next triage and chat.';
      fb.className = 'field-feedback field-feedback--ok';
      setVisible(fb, true);
    });
    $('policy-reset-btn').addEventListener('click', async () => {
      state.policy = await window.triageApp.resetPolicy();
      renderPoliciesView();
    });
    document.querySelectorAll('[data-policy-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ta = $('policy-playbook-input');
        const line = `- ${btn.dataset.policyPreset}`;
        if (!ta.value.includes(btn.dataset.policyPreset)) {
          ta.value = `${ta.value.trim()}\n${line}`.trim();
        }
      });
    });

    $('nav-apps-btn').addEventListener('click', () => {
      if (state.waitingAtGate) { window.triageApp.cancelRun(); state.waitingAtGate = false; }
      showView('apps');
      renderAppsMarket($('apps-search-input').value);
    });
    $('nav-settings-btn').addEventListener('click', () => {
      if (state.waitingAtGate) { window.triageApp.cancelRun(); state.waitingAtGate = false; }
      renderSettings();
      showView('settings');
    });

    // App Market search & close
    let searchDebounce = null;
    $('apps-search-input').addEventListener('input', (e) => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => renderAppsMarket(e.target.value), 250);
    });
    $('apps-back-btn').addEventListener('click', returnHome);
    $('app-tools-close-btn').addEventListener('click', () => setVisible($('app-tools-panel'), false));

    // Usage controls in Settings
    $('usage-refresh-btn').addEventListener('click', async () => {
      const u = await window.triageApp.getUsage();
      renderUsage(u);
    });
    $('usage-reset-btn').addEventListener('click', async () => {
      const u = await window.triageApp.resetUsage();
      renderUsage(u);
    });

    // Gemini-style Right Pane Tabs & Single-Email Reply Actions
    document.querySelectorAll('[data-right-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setRightTab(btn.dataset.rightTab));
    });
    const runSingleReply = async (action) => {
      const to = $('reply-to-label').textContent.trim();
      const subject = $('reply-subject-input').value.trim();
      const body = $('reply-body-input').value.trim();
      const fb = $('reply-feedback');
      if (!to || !to.includes('@')) {
        fb.textContent = 'No valid sender email address on this message.';
        fb.className = 'field-feedback field-feedback--err';
        setVisible(fb, true);
        return;
      }
      $('btn-reply-draft').disabled = true;
      $('btn-reply-send').disabled = true;
      const res = await window.triageApp.replyAction({
        action,
        to,
        subject,
        body,
        mode: state.currentMode,
      });
      $('btn-reply-draft').disabled = false;
      $('btn-reply-send').disabled = false;
      if (res && res.ok) {
        if (res.history) state.history = res.history;
        if (res.usage) renderUsage(res.usage);
        fb.textContent = action === 'send'
          ? (state.currentMode === 'sample' ? 'Sample reply approved (no real email sent).' : `Reply sent to ${to} ✓`)
          : (state.currentMode === 'sample' ? 'Sample reply draft saved.' : `Reply draft saved in Gmail for ${to} ✓`);
        fb.className = 'field-feedback field-feedback--ok';
        setVisible(fb, true);
      } else {
        fb.textContent = (res && res.detail) || 'Could not complete Gmail reply action.';
        fb.className = 'field-feedback field-feedback--err';
        setVisible(fb, true);
      }
    };
    $('btn-reply-draft').addEventListener('click', () => sendDecision('deny'));
    $('btn-reply-send').addEventListener('click', () => runSingleReply('send'));
    $('reply-subject-input').addEventListener('input', () => {
      const item = state.gateItems[state.selectedItemIndex];
      if (item) item.draftSubject = $('reply-subject-input').value;
    });
    $('reply-body-input').addEventListener('input', () => {
      const item = state.gateItems[state.selectedItemIndex];
      if (item) {
        item.draftBody = $('reply-body-input').value;
        item.needsReply = true;
        updateBatchApproveButton();
      }
    });
    $('btn-batch-approve-all').addEventListener('click', async () => {
      const ready = getReadyBatchDrafts();
      if (!ready.length) return;
      const btn = $('btn-batch-approve-all');
      const fb = $('reply-feedback');
      btn.disabled = true;
      btn.textContent = `Sending ${ready.length} draft(s)…`;
      const res = await window.triageApp.batchSendDrafts({
        drafts: ready,
        mode: state.currentMode,
      });
      if (res && res.history) state.history = res.history;
      if (res && res.usage) renderUsage(res.usage);
      if (res && res.ok) {
        fb.textContent = state.currentMode === 'sample'
          ? `Sample batch complete: ${res.sentCount} reply(s) approved.`
          : `Sent ${res.sentCount} approved reply(s) via Composio ✓`;
        fb.className = 'field-feedback field-feedback--ok';
        setVisible(fb, true);
        btn.textContent = `Sent ${res.sentCount} ✓`;
      } else {
        btn.disabled = false;
        updateBatchApproveButton();
        fb.textContent = `Sent ${res ? res.sentCount : 0}, failed ${res ? res.failedCount : ready.length}.`;
        fb.className = 'field-feedback field-feedback--err';
        setVisible(fb, true);
      }
    });
    $('force-reply-btn').addEventListener('click', () => renderSelectedEmailPane(true));

    // Inline Mini-CRM save on selected email
    $('sel-crm-toggle-btn').addEventListener('click', () => {
      const item = state.gateItems[state.selectedItemIndex];
      const email = item ? extractEmailAddress(item.rawAuthor || item.author) : '';
      const existing = findCrmContact(email);
      $('crm-note-input').value = (existing && existing.note) || '';
      $('sel-crm-form').classList.toggle('hidden');
    });
    $('crm-save-btn').addEventListener('click', async () => {
      const item = state.gateItems[state.selectedItemIndex];
      if (!item) return;
      const email = extractEmailAddress(item.rawAuthor || item.author);
      if (!email) return;
      state.crm = await window.triageApp.saveCrmContact({
        email,
        name: item.author || '',
        note: $('crm-note-input').value.trim(),
      });
      renderSelectedEmailPane();
    });

    // Fireworks AI Key save/clear + Model picker + Test Model in Settings
    $('set-save-fw-btn').addEventListener('click', async () => {
      const k = $('set-fw-input').value.trim();
      const fb = $('fw-inline-feedback');
      if (!k) {
        fb.textContent = 'Paste your Fireworks API key first.';
        fb.className = 'field-feedback field-feedback--err';
        setVisible(fb, true);
        return;
      }
      const btn = $('set-save-fw-btn');
      btn.disabled = true; btn.textContent = 'Verifying…';
      setVisible(fb, false);
      const res = await window.triageApp.saveFireworksKey(k);
      btn.disabled = false; btn.textContent = 'Activate';
      if (res && res.ok) {
        $('set-fw-input').value = '';
        state.hasFireworksKey = true;
        state.fireworksKeyUnreadable = false;
        if (res.usage) renderUsage(res.usage);
        await populateFireworksModels(res.models || null);
        fb.textContent = `Fireworks key verified & active ✓ (${(res.models || []).length} models loaded)`;
        fb.className = 'field-feedback field-feedback--ok';
        setVisible(fb, true);
        renderSettings();
      } else {
        fb.textContent = (res && res.detail) || 'Fireworks key was not accepted. Check your key at fireworks.ai.';
        fb.className = 'field-feedback field-feedback--err';
        setVisible(fb, true);
      }
    });
    $('set-clear-fw-btn').addEventListener('click', async () => {
      await window.triageApp.clearFireworksKey();
      state.hasFireworksKey = false;
      state.fireworksKeyUnreadable = false;
      setVisible($('fw-inline-feedback'), false);
      setVisible($('fw-test-feedback'), false);
      renderSettings();
    });
    $('set-fw-model-select').addEventListener('change', async (e) => {
      state.settings = await window.triageApp.saveSettings({ fireworksModel: e.target.value });
      const fb = $('fw-test-feedback');
      fb.textContent = `Selected model: ${e.target.value.replace(/^accounts\/fireworks\/models\//, '')}`;
      fb.className = 'field-feedback field-feedback--ok';
      setVisible(fb, true);
    });
    $('set-test-fw-btn').addEventListener('click', async () => {
      const btn = $('set-test-fw-btn');
      const fb = $('fw-test-feedback');
      const modelId = $('set-fw-model-select').value;
      btn.disabled = true; btn.textContent = 'Testing…';
      setVisible(fb, false);
      const res = await window.triageApp.testFireworksModel(modelId);
      btn.disabled = false; btn.textContent = 'Test Model';
      if (res && res.ok) {
        if (res.history) state.history = res.history;
        if (res.usage) renderUsage(res.usage);
        fb.textContent = `Model responded in ${res.ms}ms ✓ (${res.tokens} tokens)`;
        fb.className = 'field-feedback field-feedback--ok';
        setVisible(fb, true);
      } else {
        fb.textContent = (res && res.detail) || 'Model test failed — try another model from the dropdown.';
        fb.className = 'field-feedback field-feedback--err';
        setVisible(fb, true);
      }
    });
    const toggleDevView = (force) => {
      state.devViewOpen = typeof force === 'boolean' ? force : !state.devViewOpen;
      setVisible($('dev-drawer'), state.devViewOpen);
      $('dev-view-toggle-btn').setAttribute('aria-pressed', String(state.devViewOpen));
      $('dev-view-toggle-btn').textContent = state.devViewOpen ? 'Hide developer view' : 'Developer view';
      renderDevTrace();
    };
    $('dev-view-toggle-btn').addEventListener('click', () => toggleDevView());
    $('dev-drawer-close-btn').addEventListener('click', () => toggleDevView(false));

    // Onboarding Step 1
    document.querySelectorAll('[data-onb-ws]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.workspace = btn.dataset.onbWs === 'enterprise' ? 'enterprise' : 'smb';
        state.settings = await window.triageApp.saveSettings({ workspace: state.workspace });
        renderWizard();
      });
    });
    $('onb-next-1').addEventListener('click', () => { state.wizardStep = 2; renderWizard(); });
    $('onb-sample-btn-1').addEventListener('click', () => startRun('sample'));
    $('onb-sample-btn-2').addEventListener('click', () => startRun('sample'));

    // Onboarding Step 2
    $('onb-open-composio').addEventListener('click', () => window.triageApp.openExternal(COMPOSIO_KEYS_URL));
    $('onb-save-key-btn').addEventListener('click', async () => {
      const key = $('onb-key-input').value.trim();
      const fb = $('onb-key-feedback');
      if (!key) { fb.textContent = 'Paste your Composio key above first.'; fb.className = 'field-feedback field-feedback--err'; setVisible(fb, true); return; }
      const btn = $('onb-save-key-btn');
      btn.disabled = true; btn.textContent = 'Checking…';
      const res = await window.triageApp.saveApiKey(key);
      btn.disabled = false; btn.textContent = 'Verify Key';
      if (res && res.keyValid) {
        $('onb-key-input').value = '';
        state.hasApiKey = true; state.keyValid = true; state.apiKeyUnreadable = false;
        state.github = Boolean(res.github); state.gmail = Boolean(res.gmail);
        state.accountLabels = res.accountLabels || { github: '', gmail: '' };
        fb.textContent = 'Key verified!'; fb.className = 'field-feedback field-feedback--ok'; setVisible(fb, true);
        renderWizard();
      } else {
        fb.textContent = 'That key was not accepted. Check that you copied the whole key.'; fb.className = 'field-feedback field-feedback--err'; setVisible(fb, true);
      }
    });
    $('onb-back-2').addEventListener('click', () => { state.wizardStep = 1; renderWizard(); });
    $('onb-next-2').addEventListener('click', () => { state.wizardStep = 3; renderWizard(); });

    // Onboarding Step 3
    $('onb-connect-github-btn').addEventListener('click', () => triggerConnect('github', $('onb-connect-github-btn')));
    $('onb-connect-gmail-btn').addEventListener('click', () => triggerConnect('gmail', $('onb-connect-gmail-btn')));
    $('onb-recheck-btn').addEventListener('click', async () => {
      const btn = $('onb-recheck-btn');
      const fb = $('onb-recheck-feedback');
      btn.disabled = true;
      btn.textContent = 'Checking…';
      setVisible(fb, false);
      await refreshConnections();
      renderWizard();
      btn.disabled = false;
      btn.textContent = 'Check connection status';
      fb.textContent = state.gmail || state.github
        ? 'Checked just now ✓'
        : 'Checked just now — not connected yet';
      setVisible(fb, true);
    });
    $('onb-back-3').addEventListener('click', () => { state.wizardStep = 2; renderWizard(); });
    $('onb-next-3').addEventListener('click', () => {
      $('onb-business-name').value = state.settings.businessName || '';
      $('onb-owner').value = state.settings.owner || '';
      $('onb-repo').value = state.settings.repo || '';
      $('onb-recipient').value = state.settings.recipient || '';
      state.wizardStep = 4;
      renderWizard();
    });

    // Onboarding Step 4
    $('onb-repo-quick').addEventListener('input', (e) => {
      const p = parseGitHubInput(e.target.value);
      if (p) { $('onb-owner').value = p.owner; $('onb-repo').value = p.repo; }
    });
    $('onb-load-repos-btn').addEventListener('click', () => {
      loadReposInto($('onb-load-repos-btn'), $('onb-repo-picker-row'), $('onb-repo-picker-select'), $('onb-owner'), $('onb-repo'), $('onb-repo-quick'));
    });
    $('onb-back-4').addEventListener('click', () => { state.wizardStep = 3; renderWizard(); });
    $('onb-finish-btn').addEventListener('click', async () => {
      const fb = $('onb-step4-feedback');
      const isSmb = state.workspace === 'smb';
      const recipient = $('onb-recipient').value.trim();
      const owner = $('onb-owner').value.trim();
      const repo = $('onb-repo').value.trim();
      if (!isSmb && (!owner || !repo)) {
        fb.textContent = 'Enter your GitHub owner and project name (or paste a GitHub link).';
        fb.className = 'field-feedback field-feedback--err'; setVisible(fb, true); return;
      }
      if (!recipient || !recipient.includes('@')) {
        fb.textContent = 'Enter a valid email address for your summary draft.';
        fb.className = 'field-feedback field-feedback--err'; setVisible(fb, true); return;
      }
      state.settings = await window.triageApp.saveSettings({
        workspace: state.workspace,
        businessName: $('onb-business-name').value.trim(),
        owner, repo, recipient,
      });
      renderWorkspace();
      showView('workspace');
    });

    // Daily Workspace
    document.querySelectorAll('[data-seg-ws]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextWs = btn.dataset.segWs === 'enterprise' ? 'enterprise' : 'smb';
        state.workspace = nextWs;
        state.settings = await window.triageApp.saveSettings({ workspace: nextWs });
        if (isConfiguredForWorkspace(nextWs)) {
          renderWorkspace();
        } else {
          state.wizardStep = !state.github && nextWs === 'enterprise' ? 3 : 4;
          renderWizard();
          showView('onboarding');
        }
      });
    });
    document.querySelectorAll('#ws-limit-pills .pill-choice').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.settings = await window.triageApp.saveSettings({ limit: Number(btn.dataset.limit) });
        renderWorkspace();
      });
    });
    $('ws-run-live-btn').addEventListener('click', () => startRun('live'));
    $('ws-run-sample-btn').addEventListener('click', () => startRun('sample'));
    $('clear-history-btn').addEventListener('click', async () => {
      state.history = await window.triageApp.clearHistory();
      renderHistory();
    });

    // Settings
    $('settings-back-btn').addEventListener('click', returnHome);
    $('set-save-key-btn').addEventListener('click', async () => {
      const k = $('set-key-input').value.trim();
      if (!k) return;
      const res = await window.triageApp.saveApiKey(k);
      if (res && res.keyValid) {
        $('set-key-input').value = '';
        state.hasApiKey = true; state.keyValid = true; state.apiKeyUnreadable = false;
        state.github = Boolean(res.github); state.gmail = Boolean(res.gmail);
        renderSettings();
      } else {
        showFriendlyError('invalid_key');
      }
    });
    $('set-clear-key-btn').addEventListener('click', async () => {
      await window.triageApp.clearApiKey();
      state.hasApiKey = false; state.keyValid = false; state.apiKeyUnreadable = false; state.github = false; state.gmail = false;
      renderSettings();
    });
    $('set-connect-gmail-btn').addEventListener('click', () => triggerConnect('gmail', $('set-connect-gmail-btn')));
    $('set-connect-github-btn').addEventListener('click', () => triggerConnect('github', $('set-connect-github-btn')));
    $('set-repo-quick').addEventListener('input', (e) => {
      const p = parseGitHubInput(e.target.value);
      if (p) { $('set-owner').value = p.owner; $('set-repo').value = p.repo; }
    });
    $('set-load-repos-btn').addEventListener('click', () => {
      loadReposInto($('set-load-repos-btn'), $('set-repo-picker-row'), $('set-repo-picker-select'), $('set-owner'), $('set-repo'), $('set-repo-quick'));
    });
    $('set-save-details-btn').addEventListener('click', async () => {
      state.settings = await window.triageApp.saveSettings({
        businessName: $('set-business-name').value.trim(),
        businessDescription: $('set-business-desc').value.trim(),
        recipient: $('set-recipient').value.trim(),
        owner: $('set-owner').value.trim(),
        repo: $('set-repo').value.trim(),
      });
      const fb = $('set-details-feedback');
      fb.textContent = 'Saved!'; fb.className = 'field-feedback field-feedback--ok'; setVisible(fb, true);
      setTimeout(() => setVisible(fb, false), 1800);
    });
    $('add-rule-btn').addEventListener('click', async () => {
      const kw = $('rule-keyword').value.trim();
      if (!kw) return;
      const next = [...(state.settings.customRules || []), {
        keyword: kw,
        priority: $('rule-priority').value,
        owner: $('rule-owner').value.trim() || 'Owner / Manager',
      }];
      state.settings = await window.triageApp.saveSettings({ customRules: next });
      $('rule-keyword').value = ''; $('rule-owner').value = '';
      renderCustomRules();
    });
    $('reopen-wizard-btn').addEventListener('click', () => {
      state.wizardStep = 1;
      renderWizard();
      showView('onboarding');
    });
    $('reset-app-data-btn').addEventListener('click', async () => {
      if (!window.confirm('Remove all saved settings, keys, history, and contacts? You will need to restart Triage Desk afterward.')) {
        return;
      }
      const btn = $('reset-app-data-btn');
      const fb = $('reset-app-data-feedback');
      btn.disabled = true;
      const res = await window.triageApp.resetAppData();
      if (res && res.ok) {
        const removedText = res.removed && res.removed.length ? res.removed.join(', ') : 'saved app data';
        fb.textContent = `Removed ${removedText}. Quit and restart Triage Desk to start onboarding.`;
        fb.className = 'field-feedback field-feedback--ok';
      } else {
        btn.disabled = false;
        fb.textContent = `Could not remove all files: ${(res && res.errors && res.errors.join('; ')) || 'unknown error'}`;
        fb.className = 'field-feedback field-feedback--err';
      }
      setVisible(fb, true);
    });

    // Gate filters, Running & Complete
    document.querySelectorAll('[data-gate-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.gateFilter = btn.dataset.gateFilter;
        renderGateCards();
      });
    });
    $('cancel-run-btn').addEventListener('click', async () => {
      await window.triageApp.cancelRun();
      state.waitingAtGate = false;
      returnHome();
    });
    $('draft-subject-input').addEventListener('input', updateDraftEditedState);
    $('draft-body-input').addEventListener('input', updateDraftEditedState);
    $('draft-reset-btn').addEventListener('click', () => {
      $('draft-subject-input').value = state.originalDraft.subject;
      $('draft-body-input').value = state.originalDraft.body;
      updateDraftEditedState();
    });
    $('gate-open-gmail-btn').addEventListener('click', () => window.triageApp.openExternal(GMAIL_DRAFTS_URL));
    $('complete-open-gmail-btn').addEventListener('click', () => window.triageApp.openExternal(GMAIL_DRAFTS_URL));
    $('btn-deny').addEventListener('click', () => sendDecision('deny'));
    $('btn-approve').addEventListener('click', () => sendDecision('approve'));
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.activeView === 'gate' && state.waitingAtGate) sendDecision('deny');
    });
    $('complete-home-btn').addEventListener('click', returnHome);
    $('complete-rerun-btn').addEventListener('click', () => startRun(state.lastRunMode));

    window.triageApp.onRunEvent((ev) => {
      if (!ev || !ev.type) return;
      if (ev.type === 'trace') {
        state.traceItems.push(ev);
        if (state.devViewOpen) renderDevTrace();
      } else if (ev.type === 'step') {
        updateRunProgress(ev.step);
      } else if (ev.type === 'gate_waiting') {
        renderGate(ev);
      } else if (ev.type === 'complete') {
        renderComplete(ev);
      } else if (ev.type === 'error') {
        state.waitingAtGate = false;
        returnHome();
        showFriendlyError(ev.errorCode || 'unknown', ev.detail || '');
      }
    });

    // Only re-check connections on window focus if user recently clicked Connect/Reconnect
    window.triageApp.onWindowFocused(async () => {
      if (state.hasApiKey && Date.now() < state.pendingOAuthUntil) {
        await refreshConnections();
        if (state.activeView === 'onboarding') renderWizard();
        if (state.activeView === 'settings') renderSettings();
        if (state.activeView === 'workspace') renderWorkspace();
        if (state.activeView === 'apps') renderAppsMarket($('apps-search-input').value);
      }
    });
  }

  async function init() {
    bindEvents();
    const minSplash = new Promise((r) => setTimeout(r, 1850));

    const initial = await window.triageApp.getState();
    state.hasApiKey = Boolean(initial.hasApiKey);
    state.apiKeyUnreadable = Boolean(initial.apiKeyUnreadable);
    state.hasFireworksKey = Boolean(initial.hasFireworksKey);
    state.fireworksKeyUnreadable = Boolean(initial.fireworksKeyUnreadable);
    state.settings = initial.settings || state.settings;
    state.workspace = state.settings.workspace === 'smb' ? 'smb' : 'enterprise';
    state.history = Array.isArray(initial.history) ? initial.history : [];
    state.crm = Array.isArray(initial.crm) ? initial.crm : [];
    state.policy = initial.policy || state.policy;
    state.usage = initial.usage || null;

    if (state.hasApiKey) {
      $('splash-status').textContent = 'Checking your connected accounts…';
      await refreshConnections();
    } else {
      $('splash-status').textContent = 'Preparing your workspace…';
    }

    await minSplash;

    // Decide initial screen cleanly: Daily Workspace if already set up, else Focused Setup Wizard
    if (isConfiguredForWorkspace()) {
      renderWorkspace();
      showView('workspace');
    } else {
      const needsConn = state.workspace === 'enterprise' ? (!state.gmail || !state.github) : !state.gmail;
      state.wizardStep = !state.hasApiKey || !state.keyValid ? 1 : (needsConn ? 3 : 4);
      renderWizard();
      showView('onboarding');
    }

    // Smoothly dissolve the animated splash screen
    const splash = $('splash-screen');
    splash.classList.add('splash--done');
    setTimeout(() => setVisible(splash, false), 600);
  }

  init();
})();
