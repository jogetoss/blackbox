const $ = (id) => document.getElementById(id);
let timer = null;

async function bg(msg) {
  const res = await chrome.runtime.sendMessage({ target: 'background', ...msg });
  if (res?.error) throw new Error(res.error);
  return res;
}

let activeTab = null;
let here = null;

function currentServer(fresh) {
  if (!here || fresh) {
    here = chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      activeTab = tab || null;
      return tab?.url ? Server.discover(tab.url, { fresh }) : { status: 'not-web' };
    });
  }
  return here;
}

async function serverDataNote(rec) {
  $('serverInfo').hidden = true;
  $('addSite').hidden = true;
  if (rec) return rec.serverCapture?.status === 'off' ? `Server data off: ${rec.serverCapture.message}` : '';
  const found = await currentServer();
  if (found.status === 'found') {
    $('serverInfo').textContent = 'Server: ' + Server.host(found.endpoint);
    $('serverInfo').title = found.endpoint;
    $('serverInfo').hidden = false;
    if (!found.extensionAllowed) return 'This server runs BlackBox but does not accept this extension. Ask its admin.';
    return Server.plainHttpNote(found.origin);
  }
  if (found.status === 'no-access') {
    // After a click on the toolbar icon (activeTab) the site can be checked from inside the tab, without access
    $('addSite').classList.remove('found');
    $('addSite').replaceChildren(`Checking ${found.origin} for BlackBox…`);
    $('addSite').hidden = false;
    const peek = await Server.peek(activeTab.id, activeTab.url);
    if (peek.status === 'absent') {
      $('addSite').hidden = true;
      return `No BlackBox server found on ${found.origin}: no server data. Set its path in Settings if it has one.`;
    }
    showAddSite(found.origin, peek.status === 'present' ? peek.endpoint : null);
    return '';
  }
  if (found.status === 'none') return `No BlackBox server found on ${found.origin}: no server data. Set its path in Settings if it has one.`;
  return '';
}

// endpoint: the server the in-tab check found; null when the tab could not be checked
function showAddSite(origin, endpoint) {
  const joget = Server.looksLikeJoget(activeTab.url);
  const ctx = Server.contextFromUrl(activeTab.url);
  $('addSite').classList.toggle('found', !!endpoint);
  if (endpoint) {
    const allow = document.createElement('button');
    allow.id = 'addSiteLink';
    allow.textContent = 'Allow';
    allow.onclick = () => addSite(origin);
    const head = document.createElement('b');
    head.textContent = `${Server.host(endpoint)} runs BlackBox`;
    $('addSite').replaceChildren(head, 'Allow access once to capture its server data and upload recordings there.', allow);
    $('addSite').hidden = false;
    return;
  }
  const go = document.createElement('a');
  go.href = '#';
  go.id = 'addSiteLink';
  go.onclick = (e) => { e.preventDefault(); addSite(origin); };
  {
    go.textContent = joget ? 'Check and add' : 'Use this site\'s BlackBox server…';
    go.title = `Allows BlackBox to reach ${origin} and looks for a BlackBox server there. Nothing is sent before you click.`;
    $('addSite').replaceChildren(...(joget ? [`${origin}${ctx} may run BlackBox. `, go] : [go]));
  }
  $('addSite').hidden = false;
}

// The click is the user gesture chrome.permissions.request needs; a failed check takes the access back
// Chrome's permission dialog usually closes the popup, so the background finishes the job (siteAdded in
// background.js) from addingSite: it looks for the server and takes the access back when none answers
async function addSite(origin) {
  $('error').textContent = '';
  const asked = chrome.permissions.request({ origins: [origin + '/*'] });
  chrome.storage.session.set({ addingSite: { origin, tabUrl: activeTab?.url || '', at: Date.now() } }).catch(() => {});
  let granted;
  try {
    granted = await asked;
  } catch (e) {
    return showError(e);
  }
  if (!granted) return showError(new Error(`BlackBox needs access to ${origin} to look for its server.`));
  $('addSite').replaceChildren(`Looking for a BlackBox server on ${origin}…`);
  const found = await currentServer(true);
  if (found.status !== 'found') {
    await chrome.permissions.remove({ origins: [origin + '/*'] }).catch(() => {});
    here = null;
    $('addSite').hidden = true;
    $('serverNote').replaceChildren(...linkify(`No BlackBox server found on ${origin}. Set its path in Settings if it has one.`));
    $('serverNote').hidden = false;
    return;
  }
  render(null);
  initQuick().catch(showError);
}

function linkify(text) {
  const parts = [];
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/\S+?(?=[.,;:!?)]*(?:\s|$))|\bSettings\b/g)) {
    const t = m[0];
    const a = document.createElement('a');
    a.href = '#';
    a.textContent = t;
    a.onclick = (e) => {
      e.preventDefault();
      if (t === 'Settings') chrome.runtime.openOptionsPage();
      else chrome.tabs.create({ url: t });
    };
    parts.push(text.slice(at, m.index), a);
    at = m.index + t.length;
  }
  parts.push(text.slice(at));
  return parts;
}

const QUICK_BOXES = [['qApps', 'apps'], ['qSample', 'sample'], ['qMask', 'mask'], ['qAllServer', 'allServer'],
  ['qGauges', 'gauges'], ['qTraces', 'traces'], ['qOtherTraces', 'otherTraces'], ['qGlowroot', 'glowrootData'],
  ['qCreds', 'credentials'], ['qSysSecrets', 'systemSecrets'], ['qLicense', 'license']];
let offer = null;

async function initQuick() {
  const s = await chrome.storage.local.get(['recordPageAudio', 'recordMic']);
  $('qPage').checked = s.recordPageAudio === true;
  $('qMic').checked = !!s.recordMic;
  $('qPage').onchange = () => chrome.storage.local.set({ recordPageAudio: $('qPage').checked });
  $('qMic').onchange = () => chrome.storage.local.set({ recordMic: $('qMic').checked });
  const q = await Quick.get();
  for (const [box, key] of QUICK_BOXES) {
    $(box).checked = !!q[key];
    $(box).onchange = () => { Quick.set({ [key]: $(box).checked }); showQuick(offer); };
  }
  const found = await currentServer();
  const endpoint = found.status === 'found' && found.extensionAllowed ? found.endpoint : null;
  showQuick(await Server.offer(endpoint));
  if (!endpoint) return;
  const fresh = await serverOffer(endpoint).catch(() => undefined);
  if (fresh !== undefined) {
    showQuick(fresh);
    await Server.setOffer(endpoint, fresh);
  }
}

async function serverOffer(endpoint) {
  try {
    $('qNote').hidden = true;
    return (await Server.me(endpoint)).options || null;
  } catch (e) {
    if (e.status === 401) {
      $('qNote').textContent = `Log in to ${new URL(endpoint).origin} for the server's options.`;
      $('qNote').hidden = false;
      return null;
    }
    throw e;
  }
}

function showQuick(o) {
  offer = o;
  $('qAppsRow').hidden = !o?.apps;
  $('qSampleRow').hidden = !o?.sample;
  $('qMaskRow').hidden = !o?.mask;
  $('qSample').disabled = !$('qApps').checked;
  $('qMask').disabled = !$('qApps').checked || !$('qSample').checked;
  $('qRealWarn').hidden = $('qSampleRow').hidden || $('qSample').disabled || !$('qSample').checked
    || (!$('qMaskRow').hidden && $('qMask').checked);
  $('qAllServerRow').hidden = !o?.allServer;
  $('qGaugesRow').hidden = !o?.gauges;
  $('qTracesRow').hidden = !o?.traces;
  $('qOtherTracesRow').hidden = !o?.otherTraces;
  $('qOtherTraces').disabled = !$('qTraces').checked;
  $('qGlowrootRow').hidden = !o?.glowrootData;
  $('qCredsRow').hidden = !o?.credentials;
  $('qSysSecretsRow').hidden = !o?.systemSecrets;
  $('qLicenseRow').hidden = !o?.license;
  armOffered = !!o?.arm;
  showArm();
  $('qServer').hidden = !(o?.apps || o?.allServer || o?.gauges || o?.traces || o?.glowrootData || o?.credentials
    || o?.systemSecrets || o?.license);
}

let armOffered = false;
let recording = false;

async function showArm() {
  const armed = await bg({ type: 'get-armed' }).catch(() => null);
  $('armLink').hidden = !!armed;
  $('armNote').hidden = !armed;
  if (armed) {
    const until = new Date(armed.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const cancel = document.createElement('a');
    cancel.href = '#';
    cancel.id = 'disarm';
    cancel.textContent = 'Cancel';
    cancel.onclick = async (e) => { e.preventDefault(); await bg({ type: 'disarm' }); showArm(); };
    $('armNote').replaceChildren(`Prepared until ${until}. Log out of ${new URL(armed.uploadUrl).origin}, open the page with the problem, then start recording. `, cancel);
  }
  $('arm').hidden = recording || !(armed || armOffered);
}

$('armLink').onclick = async (e) => {
  e.preventDefault();
  $('error').textContent = '';
  try {
    await currentServer();
    await bg({ type: 'arm', tabId: activeTab?.id });
  } catch (err) {
    showError(err);
  }
  showArm();
};

function render(rec) {
  recording = !!rec;
  showArm();
  $('quick').hidden = !!rec;
  $('start').hidden = !!rec;
  $('stop').hidden = !rec;
  $('stop').textContent = rec && !rec.startedAt ? 'Cancel' : 'Stop & save';
  $('discard').hidden = !rec?.startedAt;
  serverDataNote(rec).then((note) => { $('serverNote').replaceChildren(...linkify(note)); $('serverNote').hidden = !note; }, () => {});
  clearInterval(timer);
  if (!rec) { $('status').textContent = ''; return; }
  if (!rec.startedAt) {
    $('status').textContent = rec.attached ? 'Starting: waiting for the server…'
      : rec.mode === 'tab' ? 'Starting…' : 'Pick what to record in the recorder window.';
    return;
  }
  const tick = () => {
    const s = Math.floor((Date.now() - rec.startedAt) / 1000);
    $('status').textContent = `Recording… ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  tick();
  timer = setInterval(tick, 1000);
}

function showError(e) {
  $('error').textContent = e.message || String(e);
}

for (const btn of document.querySelectorAll('#start button')) {
  btn.onclick = async () => {
    const mode = btn.dataset.mode;
    for (const b of document.querySelectorAll('#start button')) b.disabled = true;
    $('error').textContent = '';
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const tabCapture = chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      const streamId = mode === 'tab' ? await tabCapture : await tabCapture.catch(() => undefined);
      await bg({ type: 'start', tabId: tab.id, mode, streamId });
      window.close();
    } catch (e) {
      showError(e);
    } finally {
      for (const b of document.querySelectorAll('#start button')) b.disabled = false;
    }
  };
}

$('stop').onclick = async () => {
  $('stop').disabled = true;
  const starting = $('stop').textContent === 'Cancel';
  $('status').textContent = starting ? 'Cancelling…' : 'Saving…';
  try {
    const res = await bg({ type: 'stop' });
    render(null);
    $('status').textContent = res ? 'Saved. Upload or download it in the viewer.' : starting ? 'Cancelled: nothing was recorded.' : 'Nothing was recording.';
  } catch (e) {
    showError(e);
  } finally {
    $('stop').disabled = false;
  }
};

confirmClick($('discard'), async () => {
  $('discard').disabled = true;
  $('stop').disabled = true;
  try {
    await bg({ type: 'discard' });
    render(null);
    $('status').textContent = 'Discarded: nothing was kept.';
  } catch (e) {
    showError(e);
  } finally {
    $('discard').disabled = false;
    $('stop').disabled = false;
  }
});

$('viewer').onclick = (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('recordings.html') });
};

$('settings').onclick = (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
};

bg({ type: 'get-state' }).then(render, showError);
initQuick().catch(showError);
if (chrome.extension.inIncognitoContext) {
  $('incognitoNote').textContent = 'Incognito: uploads use this window\'s login. Recordings kept here are lost when you close incognito: upload or download them first.';
  $('incognitoNote').hidden = false;
}
