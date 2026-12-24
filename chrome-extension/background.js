importScripts('idb.js', 'report.js', 'quick.js', 'server.js');

const MAX_BODY_CHARS = 1024 * 1024;
const BODY_TYPES = new Set(['XHR', 'Fetch', 'Document', 'EventSource', 'Other']);
const FORWARDED_EVENTS = new Set([
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Log.entryAdded',
  'Page.frameNavigated',
]);

const CAPTURE_RULE = chrome.extension.inIncognitoContext ? 2 : 1;
const CAPTURE_HEADER = 'X-BlackBox-Id';
const ALL_RESOURCE_TYPES = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other'];

const ARM_KEY = 'armedToken';
const SECRET_HEADER = 'X-BlackBox-Capture-Secret';

const resourceTypes = new Map();

async function getArmed() {
  const armed = (await chrome.storage.session.get(ARM_KEY))[ARM_KEY];
  if (armed && armed.expiresAt > Date.now()) return armed;
  if (armed) await chrome.storage.session.remove(ARM_KEY);
  return null;
}

async function tabServer(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return { tab, found: await Server.discover(tab.url) };
}

function noServerMessage(found) {
  if (found.status === 'not-web') return 'Not a web page: no server data.';
  if (found.status === 'no-access') return `BlackBox has no access to ${found.origin}: click Check and add in the popup.`;
  if (found.status === 'none') return `No BlackBox server found on ${found.origin}.`;
  return 'This server runs BlackBox but does not accept this extension. Ask its admin.';
}

async function arm(tabId) {
  const { found } = await tabServer(tabId);
  if (found.status !== 'found' || !found.extensionAllowed) throw new Error(noServerMessage(found));
  const uploadUrl = found.endpoint;
  const q = await Quick.get();
  const res = await postAction(uploadUrl, 'recording-arm', '', captureParams(q));
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(res.status === 401 ? `Log in to ${new URL(uploadUrl).origin} first.` : body?.error?.message || `HTTP ${res.status}`);
  const armed = { token: body.token, uploadUrl, expiresAt: Date.now() + (body.ttlMs || 0) };
  await chrome.storage.session.set({ [ARM_KEY]: armed });
  return { uploadUrl, expiresAt: armed.expiresAt };
}

// Cancel: the server deletes the token too, so it stops counting toward the 3 a user may hold
async function disarm() {
  const armed = (await chrome.storage.session.get(ARM_KEY))[ARM_KEY];
  await chrome.storage.session.remove(ARM_KEY);
  if (armed?.token && armed.expiresAt > Date.now()) {
    await postAction(armed.uploadUrl, 'recording-disarm', '', {}, { Authorization: 'BlackBox-Token ' + armed.token }).catch(() => {});
  }
  return null;
}

function captureParams(q) {
  return { allServer: String(q.allServer), gauges: String(q.gauges), traces: String(q.traces),
    otherTraces: String(q.traces && q.otherTraces), glowrootData: String(q.glowrootData),
    systemSecrets: String(q.systemSecrets), license: String(q.license) };
}

function secretHeaders(capture) {
  return capture?.captureSecret ? { [SECRET_HEADER]: capture.captureSecret } : {};
}

async function getState() {
  return (await chrome.storage.session.get(REC_KEY))[REC_KEY] || null;
}

function setState(rec) {
  return rec ? chrome.storage.session.set({ [REC_KEY]: rec }) : chrome.storage.session.remove(REC_KEY);
}

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

function toRecorder(msg) {
  return chrome.runtime.sendMessage({ target: 'recorder', ...msg });
}

async function start(tabId, mode = 'window', streamId) {
  const rec = await getState();
  if (rec) {
    await chrome.windows.update(rec.windowId, { focused: true }).catch(() => {});
    throw new Error(rec.startedAt ? 'Already recording.' : 'The recorder window is already open.');
  }
  const tab = await chrome.tabs.get(tabId);
  if (!/^(https?|file):/.test(tab.url || '')) {
    throw new Error('Open a normal web page first (chrome:// pages and the Web Store cannot be debugged).');
  }
  const win = await chrome.windows.create({
    url: 'recorder.html?' + new URLSearchParams({ tabId, mode, ...(streamId ? { streamId } : {}) }),
    type: 'popup',
    width: mode === 'tab' ? 520 : 760,
    height: mode === 'tab' ? 300 : 680,
  });
  await setState({ tabId, windowId: win.id, mode });
  return getState();
}

const ATTACH_WAIT_MS = 10000;
const MAX_EARLY_EVENTS = 5000;
let earlyEvents = [];

// Startup, step 1: attach the debugger (fails after ATTACH_WAIT_MS: no recording)
async function attach() {
  const rec = await getState();
  if (!rec) throw new Error('Recording was cancelled.');
  const { tabId } = rec;
  resourceTypes.clear();
  earlyEvents = [];
  const t0 = Date.now();
  const attaching = (async () => {
    await chrome.debugger.attach({ tabId }, '1.3');
    await cdp(tabId, 'Network.enable', { maxPostDataSize: 64 * 1024 });
    await cdp(tabId, 'Runtime.enable');
    await cdp(tabId, 'Log.enable');
    await cdp(tabId, 'Page.enable');
  })();
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ATTACH_WAIT_MS / 1000} s`)), ATTACH_WAIT_MS);
  });
  try {
    await Promise.race([attaching, late]);
  } catch (e) {
    attaching.then(() => chrome.debugger.detach({ tabId }), () => {}).catch(() => {});
    const now = await getState();
    if (now?.windowId === rec.windowId) await setState(null);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    throw new Error('Could not attach to the tab: ' + e.message);
  } finally {
    clearTimeout(timer);
  }
  const debuggerAttachMs = Date.now() - t0;
  const now = await getState();
  if (now?.windowId !== rec.windowId) {
    await chrome.debugger.detach({ tabId }).catch(() => {});
    throw new Error('Recording was cancelled.');
  }
  await setState({ ...now, attached: true });
  return { debuggerAttachMs };
}

// Startup, step 2: the server capture. An answer that comes after a cancel or a skip is stopped on the server.
async function serverStart() {
  const rec = await getState();
  if (!rec?.attached) throw new Error('Recording was cancelled.');
  const t0 = Date.now();
  const serverCapture = await startServerCapture(rec.tabId);
  const serverStartMs = Date.now() - t0;
  const now = await getState();
  if (now?.windowId !== rec.windowId || now.serverSkipped) {
    if (serverCapture.id) await postAction(serverCapture.uploadUrl, 'recording-stop', serverCapture.id, {}, secretHeaders(serverCapture)).catch(() => {});
    if (now?.windowId !== rec.windowId) throw new Error('Recording was cancelled.');
    return { discarded: true, serverStartMs };
  }
  const { startMs, ...kept } = serverCapture;
  await setState({ ...now, serverCapture: kept });
  if (kept.id) {
    await startTagging(rec.tabId, kept);
    // Cancelled meanwhile: the rule goes, unless a newer recording has set its own
    const after = await getState();
    if (after?.windowId !== rec.windowId) {
      if (!after?.serverCapture?.id) await stopTagging();
      throw new Error('Recording was cancelled.');
    }
  }
  return { serverCapture: kept, serverStartMs, serverHandledMs: startMs };
}

// The user chose Record without server data while the server was slow
async function serverSkip(waitedMs) {
  const rec = await getState();
  if (!rec) throw new Error('Recording was cancelled.');
  if (rec.serverCapture) return { serverCapture: rec.serverCapture, answered: true };
  const serverCapture = { status: 'off', skipped: true,
    message: `Skipped: the server did not answer in ${Math.round(waitedMs / 1000)} s (you chose Record without server data)` };
  await setState({ ...rec, serverSkipped: true, serverCapture });
  return { serverCapture };
}

// Startup done: the recorder has started recording
async function recordingStarted(startedAt) {
  const rec = await getState();
  if (!rec?.attached || !rec.serverCapture) throw new Error('Recording was cancelled.');
  await setState({ ...rec, startedAt });
  const early = earlyEvents;
  earlyEvents = [];
  for (const e of early) {
    toRecorder({ type: 'cdp', method: e.method, params: e.params, t: Math.max(0, e.at - startedAt), body: e.body }).catch(() => {});
  }
  await showRecordingBadge(rec.serverCapture);
  const tab = await chrome.tabs.get(rec.tabId);
  return { url: tab.url, title: tab.title };
}

// A start that never reached recording: detach and stop what it opened
async function cancelStart(rec) {
  if (rec.attached) await chrome.debugger.detach({ tabId: rec.tabId }).catch(() => {});
  await stopServerCapture(rec.serverCapture);
}

async function showRecordingBadge(capture) {
  const on = capture?.status === 'on';
  await chrome.action.setBadgeBackgroundColor({ color: on ? '#d93025' : '#e37400' });
  await chrome.action.setBadgeText({ text: 'REC' });
  await chrome.action.setTitle({ title: on ? 'BlackBox: recording' : `BlackBox: recording, server data off (${capture?.message || 'not started'})` });
}

async function clearBadge() {
  const otherKey = REC_KEY === 'rec' ? 'recIncognito' : 'rec';
  const other = (await chrome.storage.session.get(otherKey))[otherKey];
  if (other?.startedAt) return showRecordingBadge(other.serverCapture);
  await chrome.action.setBadgeText({ text: '' });
  await chrome.action.setTitle({ title: 'BlackBox' });
}

async function startServerCapture(tabId) {
  const { tab, found } = await tabServer(tabId);
  if (found.status !== 'found') return { status: 'off', ...(found.origin ? { server: found.origin } : {}), message: noServerMessage(found) };
  const uploadUrl = found.endpoint;
  const endpoint = uploadUrl;
  const origin = found.origin;
  if (!found.extensionAllowed) return { status: 'off', server: origin, endpoint, message: noServerMessage(found) };
  const id = crypto.randomUUID();
  let slowMs;
  let pingMs, lostMs;
  let maxSizeMb;
  let maxRecordingMs;
  let captureSecret;
  let startMs;
  const armed = await getArmed();
  const token = armed && armed.uploadUrl === uploadUrl ? armed.token : null;
  if (token) await chrome.storage.session.remove(ARM_KEY);
  try {
    const q = await Quick.get();
    const res = await postAction(uploadUrl, 'recording-start', id, captureParams(q),
      token ? { Authorization: 'BlackBox-Token ' + token } : {});
    const body = await res.json().catch(() => null);
    slowMs = (body?.serverCapture || body?.systemLog)?.slowThresholdMs;
    ({ pingMs, lostMs, maxRecordingMs, maxSizeMb } = body?.serverCapture || {});
    captureSecret = body?.captureSecret;
    startMs = body?.startMs;
    if (!res.ok) {
      const message = res.status === 401 ? (token ? body?.error?.message || 'The prepared recording expired.' : `Not logged in to ${origin}.`)
        : body?.error?.message || `HTTP ${res.status}`;
      if (res.status === 404) await Server.forget(tab.url);
      return { status: 'off', server: origin, endpoint, message, maxRecordingMs, startMs };
    }
  } catch (e) {
    await Server.forget(tab.url);
    return { status: 'off', server: origin, endpoint, message: e instanceof TypeError ? `Could not reach ${origin}` : e.message };
  }
  return { status: 'on', id, server: origin, endpoint, uploadUrl, slowMs, pingMs, lostMs, maxRecordingMs, maxSizeMb, startMs,
    ...(captureSecret ? { captureSecret, armed: true } : {}) };
}

// The tab's requests to the server carry the capture's id
function startTagging(tabId, capture) {
  return chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [CAPTURE_RULE],
    addRules: [{
      id: CAPTURE_RULE,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: CAPTURE_HEADER, operation: 'set', value: capture.id }] },
      condition: { tabIds: [tabId, chrome.tabs.TAB_ID_NONE], urlFilter: '|' + capture.server + '/', resourceTypes: ALL_RESOURCE_TYPES },
    }],
  });
}

function stopTagging() {
  return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [CAPTURE_RULE] }).catch(() => {});
}

async function stopServerCapture(capture, params = {}) {
  await stopTagging();
  if (!capture?.id) return;
  await postAction(capture.uploadUrl, 'recording-stop', capture.id, params, secretHeaders(capture))
    .catch(() => {});
}

function postAction(uploadUrl, action, id, params, headers = {}) {
  return fetch(uploadUrl + '?' + new URLSearchParams({ action, id, ...params }), { method: 'POST', credentials: 'include', headers, redirect: 'error' });
}

async function stop(reason) {
  const rec = await getState();
  if (!rec) return null;
  await setState(null);
  await clearBadge();
  if (!rec.startedAt) {
    await cancelStart(rec);
    if (reason === 'user') await chrome.windows.remove(rec.windowId).catch(() => {});
    else await toRecorder({ type: 'cancelled', reason }).catch(() => {});
    return null;
  }
  await chrome.debugger.detach({ tabId: rec.tabId }).catch(() => {});
  await stopTagging();
  let res;
  try {
    res = await toRecorder({ type: 'stop', reason });
  } finally {
    if (!res?.stopSent) await stopServerCapture(rec.serverCapture);
  }
  if (res?.error) throw new Error(res.error);
  return res;
}

// The server deletes the capture at once; a plugin without recording-discard gets a stop without app export, and its
// sweep deletes the capture later (Delete server data not uploaded after)
async function discardServerCapture(capture) {
  await stopTagging();
  if (!capture?.id) return;
  const res = await postAction(capture.uploadUrl, 'recording-discard', capture.id, {}, secretHeaders(capture)).catch(() => null);
  if (!res?.ok) await stopServerCapture(capture, { apps: 'false' });
}

// Ends the recording and keeps nothing: no recording, no app export, no server capture
async function discard() {
  const rec = await getState();
  if (!rec) return false;
  if (!rec.startedAt) {
    await stop('user');
    return true;
  }
  await setState(null);
  await clearBadge();
  await chrome.debugger.detach({ tabId: rec.tabId }).catch(() => {});
  await stopTagging();
  await toRecorder({ type: 'discard' }).catch(() => {});
  await discardServerCapture(rec.serverCapture);
  return true;
}

chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  .catch((e) => console.warn('Could not keep the settings from content scripts:', e));

const fromExtension = (sender) => sender.id === chrome.runtime.id && (sender.url || '').startsWith(chrome.runtime.getURL(''));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== 'background' || sender.id !== chrome.runtime.id) return;
  if (msg.type === 'display') {
    chrome.storage.local.get(['theme', 'textSize']).then(({ theme, textSize }) => sendResponse({ theme, textSize }),
      () => sendResponse(null));
    return true;
  }
  if (!fromExtension(sender)) return;
  const handlers = {
    'get-state': () => getState(),
    'start': () => start(msg.tabId, msg.mode, msg.streamId),
    'attach': () => attach(),
    'server-start': () => serverStart(),
    'server-skip': () => serverSkip(msg.waitedMs || 0),
    'recording-started': () => recordingStarted(msg.startedAt),
    'stop': () => stop(msg.reason || 'user'),
    'discard': () => discard(),
    'arm': () => (Number.isInteger(msg.tabId) ? arm(msg.tabId) : Promise.reject(new Error('No tab.'))),
    'disarm': () => disarm(),
    'get-armed': () => getArmed().then((a) => (a ? { uploadUrl: a.uploadUrl, expiresAt: a.expiresAt } : null)),
  };
  const fn = handlers[msg.type];
  if (!fn) return;
  fn().then(sendResponse, (e) => sendResponse({ error: e.message || String(e) }));
  return true;
});

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  if (!FORWARDED_EVENTS.has(method)) return;
  const at = Date.now();
  const rec = await getState();
  if (!rec?.attached || source.tabId !== rec.tabId) return;

  if (method === 'Network.responseReceived') resourceTypes.set(params.requestId, params.type);

  let body;
  if (method === 'Network.loadingFinished') {
    const type = resourceTypes.get(params.requestId);
    resourceTypes.delete(params.requestId);
    if (!type || BODY_TYPES.has(type)) body = await readBody(rec.tabId, params.requestId);
  }

  const now = await getState();
  if (!now?.startedAt) {
    if (now?.attached && earlyEvents.length < MAX_EARLY_EVENTS) earlyEvents.push({ method, params, at, body });
    return;
  }
  toRecorder({ type: 'cdp', method, params, t: Math.max(0, at - now.startedAt), body }).catch(() => {});
});

async function readBody(tabId, requestId) {
  try {
    const r = await cdp(tabId, 'Network.getResponseBody', { requestId });
    if (r.base64Encoded) return { skipped: 'binary', size: r.body.length };
    if (r.body.length > MAX_BODY_CHARS) {
      return { text: r.body.slice(0, MAX_BODY_CHARS), truncated: true, size: r.body.length };
    }
    return { text: r.body };
  } catch (e) {
    return { skipped: e.message };
  }
}

chrome.debugger.onDetach.addListener(async (source, reason) => {
  const rec = await getState();
  if (rec?.attached && source.tabId === rec.tabId) stop('debugger-detached: ' + reason).catch(console.error);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const rec = await getState();
  if (rec && tabId === rec.tabId) stop('tab-closed').catch(console.error);
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const rec = await getState();
  if (!rec || rec.windowId !== windowId) return;
  await setState(null);
  await clearBadge();
  if (rec.startedAt) {
    await chrome.debugger.detach({ tabId: rec.tabId }).catch(() => {});
    await stopServerCapture(rec.serverCapture);
    await recoverPartials().catch((e) => console.warn('Could not recover the recording:', e));
  } else {
    await cancelStart(rec);
  }
});

chrome.runtime.onStartup.addListener(() => {
  recoverPartials().catch((e) => console.warn('Could not recover recordings:', e));
});

let serverPagesSync = Promise.resolve();

// Theme and Text size on the BlackBox pages (<context>/blackbox/*) of every Joget server found on an allowed site
async function serverPageMatches() {
  const { found = {}, legacyUploadUrl } = await chrome.storage.local.get(['found', 'legacyUploadUrl']);
  const allowed = new Set(await Server.allowedOrigins());
  const endpoints = Object.values(found).map((f) => f.endpoint).concat(legacyUploadUrl || []);
  const matches = new Set();
  for (const e of endpoints) {
    if (typeof e !== 'string') continue;
    const u = new URL(e);
    const context = u.pathname.match(/^(.*)\/api\/blackbox$/)?.[1];
    if (context !== undefined && allowed.has(u.origin)) matches.add(u.origin + context + '/blackbox/*');
  }
  return [...matches].sort();
}

function syncServerPages() {
  serverPagesSync = serverPagesSync.then(async () => {
    const matches = await serverPageMatches();
    const [now] = await chrome.scripting.getRegisteredContentScripts({ ids: ['server-pages'] });
    if (JSON.stringify(now?.matches?.slice().sort() || []) === JSON.stringify(matches)) return;
    if (now) await chrome.scripting.unregisterContentScripts({ ids: ['server-pages'] });
    if (!matches.length) return;
    await chrome.scripting.registerContentScripts([{ id: 'server-pages', matches, js: ['theme.js'], runAt: 'document_start' }]);
  }).catch((e) => console.warn('Could not set Theme and Text size for the servers\' pages:', e));
}

chrome.permissions.onRemoved.addListener(async ({ origins = [] }) => {
  for (const o of origins) {
    const origin = o.replace(/\/\*$/, '');
    if (Server.webOrigin(origin) === origin) await Server.forgetSite(origin);
  }
  syncServerPages();
});
// A site was granted: look for its server from its open tabs (or its root). For a grant from the popup (addingSite),
// whose dialog closed the popup, the tab it was opened on is tried first and no server takes the access back.
async function siteAdded(origin) {
  if (Server.webOrigin(origin) !== origin) return;
  const { addingSite } = await chrome.storage.session.get('addingSite');
  const fromPopup = addingSite?.origin === origin && Date.now() - addingSite.at < 5 * 60 * 1000 ? addingSite : null;
  if (fromPopup) await chrome.storage.session.remove('addingSite');
  const tabs = await chrome.tabs.query({ url: origin + '/*' });
  const urls = [...new Set([fromPopup?.tabUrl, ...tabs.map((t) => t.url)].filter((u) => u && Server.webOrigin(u) === origin))];
  if (!urls.length) urls.push(origin + '/');
  let found = false;
  for (const u of urls.slice(0, 5)) if ((await Server.discover(u, { fresh: true })).status === 'found') found = true;
  if (!found && fromPopup) await chrome.permissions.remove({ origins: [origin + '/*'] }).catch(() => {});
}

chrome.permissions.onAdded.addListener(async ({ origins = [] }) => {
  for (const o of origins) await siteAdded(o.replace(/\/\*$/, '')).catch((e) => console.warn('Could not look for a BlackBox server:', e));
  syncServerPages();
});
chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.found || c.legacyUploadUrl)) syncServerPages(); });
// The toolbar icon turns green with BlackBox's red dot on pages whose address looks like Joget (<context>/web/ or
// /plugin/): a hint to open the popup. declarativeContent needs no host access and tells the extension nothing.
function jogetIcon(size) {
  const c = new OffscreenCanvas(size, size);
  const g = c.getContext('2d');
  const r = size * 0.22;
  g.fillStyle = '#2fbf8f';
  g.beginPath();
  g.roundRect(0, 0, size, size, r);
  g.fill();
  g.fillStyle = 'rgba(255, 255, 255, .35)';
  g.beginPath();
  g.arc(size / 2, size / 2, size * 0.34, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#e8372b';
  g.beginPath();
  g.arc(size / 2, size / 2, size * 0.22, 0, Math.PI * 2);
  g.fill();
  return g.getImageData(0, 0, size, size);
}

function highlightJogetPages() {
  const dc = chrome.declarativeContent;
  dc.onPageChanged.removeRules(['joget-pages'], () => {
    dc.onPageChanged.addRules([{
      id: 'joget-pages',
      conditions: [new dc.PageStateMatcher({ pageUrl: { schemes: ['http', 'https'], urlMatches: '^https?://[^/]+(/[^/?#]+)?/(web|plugin)/' } })],
      actions: [new dc.SetIcon({ imageData: { 16: jogetIcon(16), 32: jogetIcon(32) } })],
    }], () => void chrome.runtime.lastError);
  });
}
chrome.runtime.onInstalled.addListener(highlightJogetPages);

Server.migrate().catch((e) => console.warn('Could not move the old Upload URL setting:', e)).then(syncServerPages);
