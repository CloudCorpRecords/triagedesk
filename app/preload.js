const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('triageApp', {
  getState: () => ipcRenderer.invoke('get-state'),
  saveApiKey: (key) => ipcRenderer.invoke('save-api-key', key),
  clearApiKey: () => ipcRenderer.invoke('clear-api-key'),
  saveFireworksKey: (key) => ipcRenderer.invoke('save-fireworks-key', key),
  clearFireworksKey: () => ipcRenderer.invoke('clear-fireworks-key'),
  listFireworksModels: () => ipcRenderer.invoke('list-fireworks-models'),
  testFireworksModel: (modelId) => ipcRenderer.invoke('test-fireworks-model', modelId),
  saveCrmContact: (contact) => ipcRenderer.invoke('save-crm-contact', contact),
  deleteCrmContact: (email) => ipcRenderer.invoke('delete-crm-contact', email),
  getPolicy: () => ipcRenderer.invoke('get-policy'),
  savePolicy: (playbookText) => ipcRenderer.invoke('save-policy', playbookText),
  resetPolicy: () => ipcRenderer.invoke('reset-policy'),
  getUnderkeelStatus: () => ipcRenderer.invoke('get-underkeel-status'),
  downloadLocalModel: (modelId) => ipcRenderer.invoke('download-local-model', modelId),
  askAssistant: (question) => ipcRenderer.invoke('ask-assistant', question),
  onModelDownloadProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('model-download-progress', listener);
    return () => ipcRenderer.removeListener('model-download-progress', listener);
  },
  checkConnections: () => ipcRenderer.invoke('check-connections'),
  connectToolkit: (toolkit) => ipcRenderer.invoke('connect-toolkit', toolkit),
  listRepos: () => ipcRenderer.invoke('list-repos'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  resetAppData: () => ipcRenderer.invoke('reset-app-data'),
  clearHistory: () => ipcRenderer.invoke('clear-history'),
  updateDraftEntry: (payload) => ipcRenderer.invoke('update-draft-entry', payload),
  deleteDraftEntry: (id) => ipcRenderer.invoke('delete-draft-entry', id),
  listGmailDrafts: () => ipcRenderer.invoke('list-gmail-drafts'),
  getUsage: () => ipcRenderer.invoke('get-usage'),
  resetUsage: () => ipcRenderer.invoke('reset-usage'),
  listMarketplaceApps: (search) => ipcRenderer.invoke('list-marketplace-apps', search),
  listAppTools: (toolkitSlug) => ipcRenderer.invoke('list-app-tools', toolkitSlug),
  replyAction: (payload) => ipcRenderer.invoke('reply-action', payload),
  batchSendDrafts: (payload) => ipcRenderer.invoke('batch-send-drafts', payload),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  startRun: (options) => ipcRenderer.invoke('start-run', options),
  gateDecision: (payload) => ipcRenderer.invoke('gate-decision', payload),
  cancelRun: () => ipcRenderer.invoke('cancel-run'),
  onRunEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('run-event', listener);
    return () => ipcRenderer.removeListener('run-event', listener);
  },
  onWindowFocused: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('window-focused', listener);
    return () => ipcRenderer.removeListener('window-focused', listener);
  },
});
