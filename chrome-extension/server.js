const Server = {
  API_VERSION: 1,
  PROBE_TIMEOUT_MS: 5000,
  PROBE_MAX_BYTES: 4096,
  FOUND_TTL_MS: 10 * 60 * 1000,
  MISS_TTL_MS: 60 * 1000,

  notLoggedIn(endpoint) {
    return `Not logged in to ${new URL(endpoint).origin}. Log in there in this browser, then try again.`;
  },

  viewLink(pageUrl, id, serverUrl) {
    return pageUrl ? pageUrl.split('{id}').join(encodeURIComponent(id)) : serverUrl || '';
  },

  // Plain http to a host outside the local network: logins and recordings cross it unencrypted
  plainHttpNote(origin) {
    let u;
    try {
      u = new URL(origin);
    } catch (e) {
      return '';
    }
    const h = u.hostname.replace(/^\[|\]$/g, '');
    const local = !h.includes('.') && !h.includes(':') || /\.(local|localhost|internal|lan)$/.test(h) || h === '::1'
      || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || /^f[cd]/i.test(h) && h.includes(':');
    return u.protocol === 'http:' && !local ? `${u.host} uses plain http: your login and recordings cross the network unencrypted. Use its https:// address if it has one.` : '';
  },

  host(endpoint) {
    try {
      return new URL(endpoint).host;
    } catch (e) {
      return '';
    }
  },

  webOrigin(url) {
    try {
      const u = new URL(url);
      return /^https?:$/.test(u.protocol) && !u.hostname.includes('*') ? u.origin : null;
    } catch (e) {
      return null;
    }
  },

  // Joget serves its pages under <context>/web/, its APIs under <context>/api/ and plugin files under <context>/plugin/
  contextFromUrl(url) {
    if (!Server.webOrigin(url)) return null;
    const m = new URL(url).pathname.match(/^(.*?)\/(?:web|api|plugin)(?:\/|$)/);
    return m ? m[1] : null;
  },

  // A path on the site itself: never another origin, a protocol-relative "//host" or a full URL
  endpointFrom(origin, path) {
    if (!Server.webOrigin(origin) || new URL(origin).origin !== origin) return null;
    if (typeof path !== 'string' || !/^\/(?!\/)[^\s?#\\]*$/.test(path)) return null;
    let u;
    try {
      u = new URL(path, origin);
    } catch (e) {
      return null;
    }
    if (u.origin !== origin) return null;
    const p = u.pathname.replace(/\/+$/, '');
    return p ? u.origin + p : null;
  },

  // The paths tried after the site's override and /.well-known/blackbox
  jogetEndpoints(tabUrl) {
    const origin = Server.webOrigin(tabUrl);
    if (!origin) return [];
    const ctx = Server.contextFromUrl(tabUrl);
    const contexts = ctx !== null ? [ctx] : ['/jw', ''];
    return contexts.map((c) => Server.endpointFrom(origin, c + '/api/blackbox')).filter(Boolean);
  },

  looksLikeJoget(tabUrl) {
    return Server.contextFromUrl(tabUrl) !== null;
  },

  // Reads at most PROBE_MAX_BYTES, also from a reply without Content-Length
  async readSmallJson(res) {
    if (!/^application\/json\b/i.test(res.headers.get('content-type') || '')) return null;
    if (Number(res.headers.get('content-length')) > Server.PROBE_MAX_BYTES || !res.body) return null;
    const reader = res.body.getReader();
    const parts = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > Server.PROBE_MAX_BYTES) {
        reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
    try {
      return JSON.parse(new TextDecoder().decode(await new Blob(parts).arrayBuffer()));
    } catch (e) {
      return null;
    }
  },

  async probe(url, method) {
    const res = await fetch(url, {
      method, credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(Server.PROBE_TIMEOUT_MS),
    });
    if (!res.ok || new URL(res.url).origin !== new URL(url).origin) return null;
    const body = await Server.readSmallJson(res);
    return body && typeof body === 'object' && body.service === 'blackbox' && body.api === Server.API_VERSION ? body : null;
  },

  // POST: Chrome sends the extension's Origin on POSTs only, and the server needs it for extensionAllowed
  async hello(endpoint, probe = Server.probe) {
    try {
      const body = await probe(endpoint + '?action=hello', 'POST');
      return body ? { ok: true, extensionAllowed: body.extensionAllowed !== false } : { ok: false };
    } catch (e) {
      return { ok: false };
    }
  },

  async wellKnown(origin, probe = Server.probe) {
    try {
      const body = await probe(origin + '/.well-known/blackbox', 'GET');
      return body ? Server.endpointFrom(origin, body.endpoint) : null;
    } catch (e) {
      return null;
    }
  },

  async sites() {
    return (await chrome.storage.local.get('sites')).sites || {};
  },

  async site(origin) {
    return (await Server.sites())[origin] || {};
  },

  async setSite(origin, changes) {
    const sites = await Server.sites();
    const next = { ...sites[origin], ...changes };
    for (const k of Object.keys(next)) if (next[k] === '' || next[k] == null) delete next[k];
    if (Object.keys(next).length) sites[origin] = next;
    else delete sites[origin];
    await chrome.storage.local.set({ sites });
  },

  async forgetSite(origin) {
    const { sites = {}, found = {}, offers = {} } = await chrome.storage.local.get(['sites', 'found', 'offers']);
    delete sites[origin];
    for (const k of Object.keys(found)) if (k.startsWith(origin + '|')) delete found[k];
    for (const k of Object.keys(offers)) if (k.startsWith(origin + '/')) delete offers[k];
    await chrome.storage.local.set({ sites, found, offers });
  },

  foundKey(tabUrl) {
    const ctx = Server.contextFromUrl(tabUrl);
    return Server.webOrigin(tabUrl) + '|' + (ctx === null ? '*' : ctx);
  },

  async forget(tabUrl) {
    const { found = {} } = await chrome.storage.local.get('found');
    delete found[Server.foundKey(tabUrl)];
    await chrome.storage.local.set({ found });
  },

  // The BlackBox endpoint for a page: the site's path override, then /.well-known/blackbox, then the Joget rule.
  // Each must answer hello. Sends nothing to a site without host access.
  async discover(tabUrl, { fresh = false } = {}) {
    const origin = Server.webOrigin(tabUrl);
    if (!origin) return { status: 'not-web' };
    if (!(await Server.hasPermission(origin))) return { status: 'no-access', origin };
    const key = Server.foundKey(tabUrl);
    const { found = {} } = await chrome.storage.local.get('found');
    const hit = found[key];
    if (!fresh && hit && Date.now() - hit.at < (hit.endpoint ? Server.FOUND_TTL_MS : Server.MISS_TTL_MS)) {
      return hit.endpoint ? { status: 'found', origin, endpoint: hit.endpoint, source: hit.source, extensionAllowed: hit.extensionAllowed }
        : { status: 'none', origin };
    }
    const f = await Server.findEndpoint(tabUrl, await Server.site(origin));
    const result = f ? { status: 'found', origin, ...f } : { status: 'none', origin };
    const now = await chrome.storage.local.get('found');
    await chrome.storage.local.set({ found: { ...(now.found || {}), [key]: { at: Date.now(), endpoint: result.endpoint, source: result.source,
      extensionAllowed: result.extensionAllowed } } });
    return result;
  },

  // The candidates in order, each confirmed by hello; probe sends the requests
  async findEndpoint(tabUrl, site, probe = Server.probe) {
    const origin = Server.webOrigin(tabUrl);
    const tried = new Set();
    const candidates = [];
    if (site.override) candidates.push(['override', () => Server.endpointFrom(origin, site.override)]);
    candidates.push(['well-known', () => Server.wellKnown(origin, probe)]);
    for (const e of Server.jogetEndpoints(tabUrl)) candidates.push(['joget', () => e]);
    for (const [source, get] of candidates) {
      const endpoint = await get();
      if (!endpoint || tried.has(endpoint)) continue;
      tried.add(endpoint);
      const h = await Server.hello(endpoint, probe);
      if (h.ok) return { endpoint, source, extensionAllowed: h.extensionAllowed };
    }
    return null;
  },

  // Is there a BlackBox server on a site BlackBox has no access to? The probes run inside the tab, as same-origin
  // requests of the page. Chrome allows that only with access to the tab (activeTab, after a click on the toolbar
  // icon); without it executeScript throws before anything is sent.
  async peek(tabId, tabUrl) {
    const origin = Server.webOrigin(tabUrl);
    if (!origin || !Number.isInteger(tabId)) return { status: 'no-access' };
    const run = (func, args = []) => chrome.scripting.executeScript({ target: { tabId }, func, args }).then(([r]) => r?.result);
    try {
      if ((await run(() => location.origin)) !== origin) return { status: 'no-access' };
    } catch (e) {
      return { status: 'no-access' };
    }
    const inPage = (url, method) => run(Server.pageProbe, [url, method, Server.PROBE_MAX_BYTES, Server.PROBE_TIMEOUT_MS, Server.API_VERSION]);
    const f = await Server.findEndpoint(tabUrl, await Server.site(origin), inPage);
    return f ? { status: 'present', origin, endpoint: f.endpoint } : { status: 'absent', origin };
  },

  // Runs in the tab (serialized by executeScript, so it uses nothing outside itself): Server.probe's rules
  pageProbe: async (url, method, maxBytes, timeoutMs, api) => {
    try {
      const res = await fetch(url, { method, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok || new URL(res.url).origin !== location.origin || new URL(url).origin !== location.origin) return null;
      if (!/^application\/json\b/i.test(res.headers.get('content-type') || '') || !res.body) return null;
      if (Number(res.headers.get('content-length')) > maxBytes) return null;
      const reader = res.body.getReader();
      const parts = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          reader.cancel().catch(() => {});
          return null;
        }
        parts.push(value);
      }
      const body = JSON.parse(new TextDecoder().decode(await new Blob(parts).arrayBuffer()));
      return body && typeof body === 'object' && body.service === 'blackbox' && body.api === api ? body : null;
    } catch (e) {
      return null;
    }
  },

  async offer(endpoint) {
    return endpoint ? ((await chrome.storage.local.get('offers')).offers || {})[endpoint] || null : null;
  },

  async setOffer(endpoint, options) {
    const { offers = {} } = await chrome.storage.local.get('offers');
    offers[endpoint] = options || null;
    await chrome.storage.local.set({ offers });
  },

  // The server a recording was made with; an older recording (before detection) may carry only its capture URL
  recordingEndpoint(report) {
    const c = report?.recording?.serverCapture || report?.recording?.systemLog;
    return Server.validEndpoint(c?.endpoint || c?.uploadUrl);
  },

  validEndpoint(e) {
    if (typeof e !== 'string') return null;
    const origin = Server.webOrigin(e);
    return origin && Server.endpointFrom(origin, new URL(e).pathname) === e ? e : null;
  },

  // Where a local recording may be uploaded: its own server only. Imported recordings stay local.
  // A file in the linked folder can come from anywhere: its server is the one noted when the extension moved it there
  // (row.recordedOn, from IndexedDB meta "server:<id>"), never one named in its session.json.
  async uploadTarget(row, report) {
    if (!row || row.imported || row.kind === 'history' || row.kind === 'server') return null;
    if (row.kind === 'disk') {
      if (row.recordedOn) return Server.validEndpoint(row.recordedOn.endpoint);
    } else {
      const own = Server.recordingEndpoint(report);
      if (own) return own;
    }
    const { legacyUploadUrl, migratedAt } = await chrome.storage.local.get(['legacyUploadUrl', 'migratedAt']);
    const started = Date.parse(report?.recording?.startedAt);
    return legacyUploadUrl && started && migratedAt && started < migratedAt ? legacyUploadUrl : null;
  },

  // Once: the old single Upload URL becomes that site's override (only when the Joget rule would not find it)
  async migrate() {
    const old = await chrome.storage.local.get(['uploadUrl', 'viewUrl', 'quickOffer']);
    if (!('uploadUrl' in old) && !('viewUrl' in old) && !('quickOffer' in old)) return false;
    const changes = {};
    let origin = null;
    try {
      const u = new URL(Server.normalize(old.uploadUrl || ''));
      origin = u.origin;
      const endpoint = Server.endpointFrom(origin, u.pathname);
      if (endpoint) {
        changes.legacyUploadUrl = endpoint;
        changes.migratedAt = Date.now();
        const site = {};
        if (!/\/api\/blackbox$/.test(u.pathname)) site.override = u.pathname;
        if (old.viewUrl && /^https?:\/\//.test(old.viewUrl) && old.viewUrl.includes('{id}')) site.pageUrl = old.viewUrl;
        if (Object.keys(site).length) changes.sites = { ...(await Server.sites()), [origin]: { ...(await Server.site(origin)), ...site } };
        if (old.quickOffer) changes.offers = { ...((await chrome.storage.local.get('offers')).offers || {}), [endpoint]: old.quickOffer };
      }
    } catch (e) { }
    await chrome.storage.local.set(changes);
    await chrome.storage.local.remove(['uploadUrl', 'viewUrl', 'quickOffer']);
    return true;
  },

  normalize(url) {
    let u;
    try {
      u = new URL(url.trim());
    } catch (e) {
      throw new Error('Enter a URL like https://example.com/jw/web/console/home');
    }
    if (!/^https?:$/.test(u.protocol)) throw new Error('The address must start with http:// or https://');
    if (u.hostname.includes('*')) throw new Error('Enter the address of one site, without *.');
    return (u.origin + u.pathname).replace(/\/+$/, '');
  },

  origins(endpoint) {
    return [new URL(endpoint).origin + '/*'];
  },

  hasPermission(endpoint) {
    return chrome.permissions.contains({ origins: this.origins(endpoint) });
  },

  requestPermission(endpoint) {
    return chrome.permissions.request({ origins: this.origins(endpoint) });
  },

  async allowedOrigins() {
    const { origins = [] } = await chrome.permissions.getAll();
    return origins.map((o) => o.replace(/\/\*$/, '')).filter((o) => Server.webOrigin(o) === o);
  },

  resolve(endpoint, path) {
    try {
      if (!path) return '';
      const u = new URL(path, endpoint);
      return /^https?:$/.test(u.protocol) && u.host === new URL(endpoint).host ? u.href : '';
    } catch (e) {
      return '';
    }
  },

  request(endpoint, method, params, body, contentType, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, endpoint + '?' + new URLSearchParams(params));
      xhr.withCredentials = true;
      if (contentType) xhr.setRequestHeader('Content-Type', contentType);
      if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); };
      xhr.onload = () => {
        // XHR follows redirects: a reply from another address is not the server's answer
        if (xhr.responseURL && new URL(xhr.responseURL).origin + new URL(xhr.responseURL).pathname !== endpoint) {
          const err = new Error(`${new URL(endpoint).origin} redirected the request elsewhere, so its answer was not used. Check the site in Settings.`);
          err.status = 0;
          return reject(err);
        }
        let res = null;
        try { res = JSON.parse(xhr.responseText); } catch (e) { }
        if (xhr.status >= 200 && xhr.status < 300 && res) return resolve(res);
        let message = res?.error?.message;
        if (!message) {
          message = xhr.status === 404 || !res
            ? 'No BlackBox endpoint at ' + endpoint + '.'
            : 'Request failed (HTTP ' + xhr.status + ').';
        }
        const err = new Error(message);
        err.status = xhr.status;
        reject(err);
      };
      xhr.onerror = () => {
        const err = new Error('Could not reach ' + new URL(endpoint).origin + '.');
        err.status = 0;
        reject(err);
      };
      if (method === 'GET') {
        xhr.timeout = 15000;
        xhr.ontimeout = () => {
          const err = new Error('Could not reach ' + new URL(endpoint).origin + ' (no answer in 15 s).');
          err.status = 0;
          reject(err);
        };
      }
      xhr.send(body ?? null);
    });
  },

  me(endpoint) {
    return this.request(endpoint, 'GET', { action: 'me' });
  },

  list(endpoint) {
    return this.request(endpoint, 'GET', { action: 'list' });
  },

  recordingsPage(endpoint) {
    const u = new URL(endpoint);
    return /\/api\/blackbox$/.test(u.pathname) ? u.origin + u.pathname.replace(/\/api\/blackbox$/, '/blackbox/') : u.origin + '/';
  },
};

if (typeof module !== 'undefined') module.exports = Server;
