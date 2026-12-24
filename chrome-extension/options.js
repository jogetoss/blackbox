const $ = (id) => document.getElementById(id);
const pick = new URLSearchParams(location.search).get('site');

chrome.storage.local.get(['theme', 'openOnServer', 'textSize']).then(({ theme, openOnServer, textSize }) => {
  $('theme').value = theme || '';
  $('textSize').value = textSize || '1';
  $('openOnServer').checked = openOnServer !== false;
});
$('theme').onchange = () => chrome.storage.local.set({ theme: $('theme').value });
$('textSize').onchange = () => chrome.storage.local.set({ textSize: $('textSize').value });
$('openOnServer').onchange = () => chrome.storage.local.set({ openOnServer: $('openOnServer').checked });
$('addUrl').onkeydown = (e) => { if (e.key === 'Enter') $('add').click(); };

// The access request runs first in the click: it needs the user gesture
$('add').onclick = () => {
  let url;
  try {
    url = Server.normalize($('addUrl').value);
  } catch (e) {
    show('error', e.message);
    return;
  }
  const origin = new URL(url).origin;
  // This click is not the popup's Allow: the background must not take the access back when it finds nothing
  chrome.storage.session.remove('addingSite').catch(() => {});
  const asked = chrome.permissions.request({ origins: [origin + '/*'] });
  (async () => {
    if (!(await asked)) {
      show('error', `BlackBox needs access to ${origin} to look for its server.`);
      return;
    }
    show('', `Looking for a BlackBox server on ${origin}…`);
    const found = await Server.discover(url, { fresh: true });
    if (found.status !== 'found') {
      show('error', `No BlackBox server found on ${origin}. If it has one at another path, set its Path override below; if not, click Remove.`);
      await render();
      const more = [...$('sites').children].find((b) => b.dataset.origin === origin)?.querySelector('details');
      if (more) more.open = true;
      return;
    }
    $('addUrl').value = '';
    show('ok', `Found ${found.endpoint}.` + (found.extensionAllowed ? '' : ' It does not accept this extension: ask its admin.'));
    await render();
  })().catch((e) => show('error', e.message));
};

async function render() {
  const origins = (await Server.allowedOrigins()).sort();
  const { sites = {}, found = {} } = await chrome.storage.local.get(['sites', 'found']);
  $('sitesEmpty').hidden = origins.length > 0;
  $('sites').replaceChildren(...origins.map((o) => siteBox(o, sites[o] || {}, found)));
  if (pick) {
    const box = [...$('sites').children].find((b) => b.dataset.origin === pick);
    if (box) {
      box.classList.add('pick');
      box.scrollIntoView({ block: 'center' });
    } else if (!$('addUrl').value && Server.webOrigin(pick) === pick) {
      $('addUrl').value = pick + '/';
    }
  }
}

function siteBox(origin, site, found) {
  const box = el('div', 'site');
  box.dataset.origin = origin;
  // One line: the site, the endpoint path(s) found on it (how, in the tooltip), and Remove
  const head = el('div', 'head');
  const title = el('h3', '', new URL(origin).host);
  title.title = origin;
  const hits = new Map();
  for (const [k, f] of Object.entries(found)) if (k.startsWith(origin + '|') && f.endpoint) hits.set(f.endpoint, f.source);
  if (hits.size) {
    const paths = el('span', 'found', [...hits.keys()].map((e) => new URL(e).pathname).join(', '));
    paths.title = [...hits].map(([e, s]) => `${e} (${source(s)})`).join('\n');
    title.append(' ', paths);
  }
  head.append(title);
  box.append(head);
  const plain = Server.plainHttpNote(origin);
  if (plain) box.append(el('div', 'error', plain));

  const overrideId = 'ov-' + origin;
  const pageId = 'pg-' + origin;
  const ov = input(overrideId, site.override || '', '/api/recordings');
  const pg = input(pageId, site.pageUrl || '', origin + '/view?id={id}');
  const more = document.createElement('details');
  more.className = 'more';
  more.open = !!(site.override || site.pageUrl);
  more.append(el('summary', '', 'Optional settings'));
  more.append(label(overrideId, 'Path override'), ov,
    el('p', 'hint', 'For a server whose BlackBox endpoint is not at <context>/api/blackbox and has no /.well-known/blackbox. A path on this site only.'),
    label(pageId, 'Recording page URL'), pg,
    el('p', 'hint', 'Opened by Open uploaded; {id} is replaced with the recording\'s id. Empty: the link the server sends.'));

  const status = el('div', '');
  const save = button('Save', () => run(status, async () => {
    const override = ov.value.trim();
    if (override && !Server.endpointFrom(origin, override)) throw new Error('The path override must be a path on this site, like /api/recordings.');
    const pageUrl = pg.value.trim();
    if (pageUrl && (!/^https?:\/\/[^/\s]+/.test(pageUrl) || !pageUrl.includes('{id}'))) {
      throw new Error('The Recording page URL must start with http:// or https:// and contain {id}.');
    }
    await Server.setSite(origin, { override, pageUrl });
    await clearFound(origin);
    status.className = 'ok';
    status.textContent = 'Saved.';
  }));
  const check = button('Check', () => run(status, async () => {
    status.className = '';
    status.textContent = 'Checking…';
    const f = await Server.discover(origin + '/', { fresh: true });
    if (f.status !== 'found') {
      status.className = 'error';
      status.textContent = 'No BlackBox server found from the site\'s root. Open the popup on one of its pages, or set the path override.';
      await render();
      return;
    }
    let who = '';
    try {
      const me = await Server.me(f.endpoint);
      who = ` Logged in as ${me.user.name}` + (me.canUpload ? '.' : ', not allowed to upload.');
    } catch (e) {
      who = e.status === 401 ? ' Not logged in.' : ' ' + e.message;
    }
    await render();
    const now = [...$('sites').children].find((b) => b.dataset.origin === origin)?.querySelector('[data-status]');
    if (now) {
      now.className = 'ok';
      now.textContent = `Found ${f.endpoint}.` + who + (f.extensionAllowed ? '' : ' It does not accept this extension.');
    }
  }), true);
  const remove = button('Remove', () => run(status, async () => {
    await chrome.permissions.remove({ origins: [origin + '/*'] });
    await Server.forgetSite(origin);
    await render();
  }), true);
  status.dataset.status = '';
  remove.title = `Takes back BlackBox's access to ${origin} and forgets its settings`;
  check.title = 'Looks for the server again and shows your login there';
  head.append(check, remove);
  const actions = el('div', 'actions');
  actions.append(save);
  more.append(actions);
  box.append(status, more);
  return box;
}

async function clearFound(origin) {
  const { found = {} } = await chrome.storage.local.get('found');
  for (const k of Object.keys(found)) if (k.startsWith(origin + '|')) delete found[k];
  await chrome.storage.local.set({ found });
}

function source(s) {
  return s === 'override' ? 'path override' : s === 'well-known' ? '/.well-known/blackbox' : 'Joget';
}

function run(status, fn) {
  Promise.resolve().then(fn).catch((e) => {
    status.className = 'error';
    status.textContent = e.message;
  });
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function input(id, value, placeholder) {
  const i = document.createElement('input');
  i.id = id;
  i.value = value;
  i.placeholder = placeholder;
  i.spellcheck = false;
  return i;
}

function label(forId, text, optional) {
  const l = el('label', '', text);
  l.htmlFor = forId;
  if (optional) l.append(el('span', 'optional', optional));
  return l;
}

function button(text, onClick, plain) {
  const b = el('button', plain ? 'plain' : '', text);
  b.onclick = onClick;
  return b;
}

function show(cls, text) {
  $('status').className = cls;
  $('status').textContent = text;
}

Server.migrate().catch(() => {}).then(render);
chrome.permissions.onAdded.addListener(() => render());
chrome.permissions.onRemoved.addListener(() => render());
