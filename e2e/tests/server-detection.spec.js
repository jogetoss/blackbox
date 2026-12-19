const { test, expect, JOGET, loginJoget, openPopup, report } = require('./fixtures');
const Server = require('../../chrome-extension/server.js');
const Stub = require('../stub-server.js');
const Mask = require('../../chrome-extension/mask.js');

const JOGET_ENDPOINT = `${JOGET}/api/blackbox`;

test('context path from the tab URL', () => {
  expect(Server.contextFromUrl('http://j8214.local:4128/jw/web/userview/a')).toBe('/jw');
  expect(Server.contextFromUrl('https://acme.com/web/login')).toBe('');
  expect(Server.contextFromUrl('https://acme.com/joget/web/console/x')).toBe('/joget');
  expect(Server.contextFromUrl('https://acme.com/jw/plugin/x.js')).toBe('/jw');
  expect(Server.contextFromUrl('https://acme.com/')).toBeNull();
  expect(Server.contextFromUrl('https://acme.com/webinar/x')).toBeNull();
  expect(Server.contextFromUrl('https://acme.com/jwx/webby')).toBeNull();
  expect(Server.contextFromUrl('file:///web/x')).toBeNull();
  expect(Server.jogetEndpoints('https://acme.com/')).toEqual(['https://acme.com/jw/api/blackbox', 'https://acme.com/api/blackbox']);
  expect(Server.jogetEndpoints('http://[::1]:8080/jw/web/x')).toEqual(['http://[::1]:8080/jw/api/blackbox']);
});

test('an endpoint is a path on the site itself', () => {
  expect(Server.endpointFrom('https://a.com', '/api/recordings/')).toBe('https://a.com/api/recordings');
  expect(Server.endpointFrom('https://a.com:8443', '/jw/api/blackbox')).toBe('https://a.com:8443/jw/api/blackbox');
  for (const bad of ['//evil.com/x', 'https://evil.com/x', 'api/x', '/x?y=1', '/x#y', '/\\evil.com', '/', '', ' /x', null]) {
    expect(Server.endpointFrom('https://a.com', bad), String(bad)).toBeNull();
  }
  expect(Server.endpointFrom('https://a.com/x', '/y'), 'origin with a path').toBeNull();
  expect(Server.webOrigin('http://*/x'), 'no wildcard site').toBeNull();
  expect(() => Server.normalize('http://*/x')).toThrow('without *');
  expect(Server.plainHttpNote('http://acme.com')).toContain('plain http');
  expect(Server.plainHttpNote('http://j8214.local:4128')).toBe('');
  expect(Server.recordingEndpoint({ recording: { serverCapture: { endpoint: 'javascript:alert(1)' } } })).toBeNull();
  expect(Server.recordingEndpoint({ recording: { serverCapture: { status: 'on', uploadUrl: JOGET_ENDPOINT } } })).toBe(JOGET_ENDPOINT);
});

test.describe('with a stub backend', () => {
  let stub;
  test.beforeEach(async () => { stub = await Stub.start(); });
  test.afterEach(async () => { await stub.close(); });

  const page = async (context, extensionId) => {
    const p = await context.newPage();
    await p.goto(`chrome-extension://${extensionId}/recordings.html`);
    return p;
  };

  test('hello refuses replies that are not a BlackBox endpoint', async ({ context, extensionId }) => {
    test.setTimeout(60_000);
    const p = await page(context, extensionId);
    const hello = (path) => p.evaluate((u) => Server.hello(u), stub.origin + path);
    expect(await hello('/custom/recordings')).toEqual({ ok: true, extensionAllowed: true });
    for (const path of ['/bad/html500', '/bad/html404', '/bad/redirect', '/bad/service', '/bad/api', '/bad/big', '/bad/plain', '/bad/slow']) {
      expect(await hello(path), path).toEqual({ ok: false });
    }
    const sent = stub.requests.filter((r) => r.action === 'hello');
    expect(sent.every((r) => r.method === 'POST' && r.cookie === null), 'POST, no cookies').toBe(true);
    expect(sent[0].origin).toBe(`chrome-extension://${extensionId}`);
  });

  test('discovery: path override, then /.well-known/blackbox, then the Joget rule', async ({ context, extensionId }) => {
    const p = await page(context, extensionId);
    const discover = (url) => p.evaluate((u) => Server.discover(u, { fresh: true }), url);

    let f = await discover(stub.origin + '/page');
    expect(f).toMatchObject({ status: 'found', endpoint: stub.origin + '/custom/recordings', source: 'well-known' });

    await p.evaluate((o) => Server.setSite(o, { override: '/alt/recordings' }), stub.origin);
    f = await discover(stub.origin + '/page');
    expect(f).toMatchObject({ status: 'found', endpoint: stub.origin + '/alt/recordings', source: 'override' });

    expect(await discover(JOGET + '/web/login')).toMatchObject({ status: 'found', endpoint: JOGET_ENDPOINT, source: 'joget' });
    expect(await discover(stub.other + '/page'), 'no access: nothing sent').toEqual({ status: 'no-access', origin: stub.other });
    expect(stub.requests.some((r) => r.path === '/page' && r.origin)).toBe(false);
    expect(await discover('chrome://extensions')).toEqual({ status: 'not-web' });
  });

  test('a file in the linked folder uploads only where the extension noted it; a redirect is refused', async ({ context, extensionId }) => {
    const p = await page(context, extensionId);
    const own = stub.origin + '/custom/recordings';
    const r = await p.evaluate(async ({ own, joget }) => {
      const named = { recording: { startedAt: new Date().toISOString(), serverCapture: { status: 'on', endpoint: own + '-named-in-file' } } };
      await chrome.storage.local.set({ legacyUploadUrl: joget, migratedAt: Date.now() + 60000 });
      const out = [
        await Server.uploadTarget({ kind: 'disk', id: 'a' }, named),
        await Server.uploadTarget({ kind: 'disk', id: 'b', recordedOn: { endpoint: null } }, named),
        await Server.uploadTarget({ kind: 'disk', id: 'c', recordedOn: { endpoint: own } }, named),
      ];
      await chrome.storage.local.remove(['legacyUploadUrl', 'migratedAt']);
      out.push(await Server.uploadTarget({ kind: 'disk', id: 'd' }, named));
      let redirected;
      try {
        await Server.me(own.replace('/custom/recordings', '/bad/redirect'));
      } catch (e) {
        redirected = e.message;
      }
      return { out, redirected };
    }, { own, joget: JOGET_ENDPOINT });
    // No note: only the pre-detection Upload URL (as before detection), never the file's own endpoint
    expect(r.out).toEqual([JOGET_ENDPOINT, null, own, null]);
    expect(r.redirected).toContain('redirected the request elsewhere');
  });

  test('a well-known endpoint on another site is ignored', async ({ context, extensionId }) => {
    await stub.close();
    stub = await Stub.start({ wellKnown: 'https://evil.example/collect' });
    const p = await page(context, extensionId);
    const f = await p.evaluate((u) => Server.discover(u, { fresh: true }), stub.origin + '/page');
    expect(f).toEqual({ status: 'none', origin: stub.origin });
  });

  test('a recording uploads only to its own server; imported and serverless ones stay local', async ({ context, extensionId }) => {
    const p = await page(context, extensionId);
    const now = Date.now();
    const own = report(now, 'e2e stub own', { serverCapture: { status: 'off', endpoint: stub.origin + '/custom/recordings' } });
    const none = report(now, 'e2e no server', { serverCapture: { status: 'off', message: 'No BlackBox server found' } });
    const imported = report(now, 'e2e imported', { serverCapture: { status: 'on', uploadUrl: stub.origin + '/custom/recordings' } });
    await p.evaluate(async ({ own, none, imported }) => {
      await idbAddRecording({ id: 'e2e-own', savedAt: new Date().toISOString(), video: null, report: own, uploaded: null });
      await idbAddRecording({ id: 'e2e-none', savedAt: new Date().toISOString(), video: null, report: none, uploaded: null });
      await idbAddRecording({ id: 'e2e-imp', savedAt: new Date().toISOString(), video: null, report: imported, uploaded: null, imported: true });
    }, { own, none, imported });
    try {
      const rows = await p.evaluate(async () => Object.fromEntries((await Store.allRows()).filter((r) => r.id.startsWith('e2e-'))
        .map((r) => [r.id, r.server])));
      expect(rows).toEqual({ 'e2e-own': stub.origin + '/custom/recordings', 'e2e-none': null, 'e2e-imp': null });
      expect(await p.evaluate((e) => buildReport({ startedAt: Date.now() - 1000, tab: {}, serverCapture: { status: 'off', endpoint: e } },
        [], [], [], Date.now(), 'user').recording.serverCapture.endpoint, stub.origin + '/custom/recordings'), 'session.json keeps the server')
        .toBe(stub.origin + '/custom/recordings');

      await p.reload();
      const tr = (title) => p.locator('#libraryRows tr', { has: p.locator('a.rec-title', { hasText: title }) });
      await expect(tr('e2e no server').locator('.badge', { hasText: 'No server' })).toBeVisible();
      await expect(tr('e2e imported').locator('.badge', { hasText: 'No server' })).toBeVisible();

      const v = await context.newPage();
      await v.goto(`chrome-extension://${extensionId}/viewer.html?id=e2e-none`);
      await expect(v.locator('#recStatus .badge', { hasText: 'No server' })).toBeVisible();
      await expect(v.locator('#recStatus button', { hasText: 'Upload' })).toHaveCount(0);

      await v.goto(`chrome-extension://${extensionId}/viewer.html?id=e2e-own`);
      expect(await v.evaluate(async () => Actions.uploadNow((await Store.allRows()).find((r) => r.id === 'e2e-own')))).toBe(true);
      const creates = stub.requests.filter((r) => r.action === 'create');
      expect(creates).toHaveLength(1);
      expect(creates[0].path).toBe('/custom/recordings');
      expect(await v.evaluate(async () => (await idbGet('e2e-own')).uploaded.url)).toBe(stub.origin + '/view/stub-1');

      expect(await v.evaluate(async () => Actions.uploadNow((await Store.allRows()).find((r) => r.id === 'e2e-imp')))).toBe(false);
      await expect(v.locator('#upStatus')).toContainText('No server');
      expect(stub.requests.filter((r) => r.action === 'create')).toHaveLength(1);
    } finally {
      await p.evaluate(async () => { for (const id of ['e2e-own', 'e2e-none', 'e2e-imp']) await idbDelete(id); });
    }
  });

  test('server capture follows the tab and keeps the server when capture is off', async ({ context, extensionId }) => {
    const joget = await context.newPage();
    await loginJoget(joget);
    const app = await context.newPage();
    await app.goto(stub.origin + '/page');
    const [worker] = context.serviceWorkers().filter((w) => w.url().includes(extensionId));
    const tabOn = (o) => worker.evaluate((o) => chrome.tabs.query({ url: o + '/*' }).then((t) => t[0].id), o);

    const off = await worker.evaluate((id) => startServerCapture(id), await tabOn(stub.origin));
    expect(off).toMatchObject({ status: 'off', endpoint: stub.origin + '/custom/recordings' });
    expect(stub.requests.some((r) => r.action === 'recording-start')).toBe(true);

    const on = await worker.evaluate((id) => startServerCapture(id), await tabOn(new URL(JOGET).origin));
    try {
      expect(on).toMatchObject({ status: 'on', endpoint: JOGET_ENDPOINT, uploadUrl: JOGET_ENDPOINT });
    } finally {
      await worker.evaluate((c) => stopServerCapture(c), on);
    }
  });

  test('masking uses the recording server\'s offer; an unknown server masks', async ({ context, extensionId }) => {
    const p = await page(context, extensionId);
    const offers = await p.evaluate(async ({ a, b }) => {
      await Server.setOffer(a, { credentials: true });
      return [await Server.offer(a), await Server.offer(b), await Server.offer(undefined)];
    }, { a: stub.origin + '/custom/recordings', b: JOGET_ENDPOINT });
    const result = offers.map((o) => Mask.on(o, { credentials: true }));
    expect(result).toEqual([false, true, true]);
  });

  // The popup acts on the tab the toolbar was clicked on. Automation can't click it, so the popup is given a real tab
  // (opened in the test) as its active tab. Access to 127.0.0.1 in the test manifest stands in for activeTab: the
  // popup is told it has no host access there, and executeScript still runs, as activeTab allows.
  // Without access Chrome hides a tab's URL, so the tab is opened by the extension to know its id
  const openTab = async (context, extensionId, url) => {
    const [worker] = context.serviceWorkers().filter((w) => w.url().includes(extensionId));
    const tabId = await worker.evaluate((url) => chrome.tabs.create({ url, active: false }).then((t) => t.id), url);
    await expect.poll(() => worker.evaluate((id) => chrome.tabs.get(id).then((t) => t.status), tabId)).toBe('complete');
    return tabId;
  };

  const popupFor = async (context, extensionId, url, { activeTab = false } = {}) => {
    const tabId = await openTab(context, extensionId, url);
    const popup = await context.newPage();
    await popup.addInitScript(({ url, tabId, activeTab }) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (q) => (q.active ? [{ id: tabId, url }] : query(q));
      if (activeTab) chrome.permissions.contains = async () => false;
    }, { url, tabId, activeTab });
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    return popup;
  };

  test('in-tab check: refused without access to the tab, nothing sent; with it, same-origin and without cookies', async ({ context, extensionId }) => {
    const p = await page(context, extensionId);
    const peekAt = async (url) => {
      const tabId = await openTab(context, extensionId, url);
      const before = stub.requests.length;
      const r = await p.evaluate(({ tabId, url }) => Server.peek(tabId, url), { tabId, url });
      return { r, sent: stub.requests.slice(before).filter((q) => q.path !== new URL(url).pathname) };
    };
    const none = await peekAt(stub.other + '/jw/web/userview/x');
    expect(none.r).toEqual({ status: 'no-access' });
    expect(none.sent).toHaveLength(0);

    const yes = await peekAt(stub.origin + '/page');
    expect(yes.r).toEqual({ status: 'present', origin: stub.origin, endpoint: stub.origin + '/custom/recordings' });
    expect(yes.sent.map((q) => [q.method, q.path, q.action])).toEqual([['GET', '/.well-known/blackbox', null], ['POST', '/custom/recordings', 'hello']]);
    expect(yes.sent.every((q) => q.cookie === null && (q.origin === null || q.origin === stub.origin)), 'from the page, no cookies').toBe(true);
  });

  test('popup: offers Allow where the in-tab check finds a server; falls back without access to the tab', async ({ context, extensionId }) => {
    let popup = await popupFor(context, extensionId, stub.origin + '/page', { activeTab: true });
    await expect(popup.locator('#addSite')).toContainText(`${new URL(stub.origin).host} runs BlackBox`);
    await expect(popup.locator('#addSiteLink')).toHaveText('Allow');
    await popup.close();

    const sent = stub.requests.length;
    popup = await popupFor(context, extensionId, stub.other + '/jw/web/userview/x');
    await expect(popup.locator('#addSite')).toContainText(`${stub.other}/jw may run BlackBox.`);
    await expect(popup.locator('#addSiteLink')).toHaveText('Check and add');
    expect(stub.requests.slice(sent).filter((q) => q.action || q.path.includes('well-known')), 'nothing sent without access').toHaveLength(0);
    await popup.close();

    popup = await popupFor(context, extensionId, stub.origin + '/page');
    await expect(popup.locator('#serverInfo')).toHaveText('Server: ' + new URL(stub.origin).host);
  });

  test('after Allow the background finds the server (the dialog closes the popup)', async ({ context, extensionId }) => {
    const [worker] = context.serviceWorkers().filter((w) => w.url().includes(extensionId));
    const r = await worker.evaluate(async ({ origin, tabUrl }) => {
      await chrome.storage.local.set({ found: {} });
      await chrome.storage.session.set({ addingSite: { origin, tabUrl, at: Date.now() } });
      await siteAdded(origin);
      const { found } = await chrome.storage.local.get('found');
      return { found: Object.values(found).map((f) => f.endpoint), left: (await chrome.storage.session.get('addingSite')).addingSite };
    }, { origin: stub.origin, tabUrl: stub.origin + '/page' });
    expect(r.found).toEqual([stub.origin + '/custom/recordings']);
    expect(r.left, 'used up').toBeUndefined();
  });

  test('the toolbar icon rule for Joget-looking pages is set', async ({ context, extensionId }) => {
    const [worker] = context.serviceWorkers().filter((w) => w.url().includes(extensionId));
    const rules = await worker.evaluate(async () => {
      highlightJogetPages();
      await new Promise((r) => setTimeout(r, 500));
      return new Promise((ok) => chrome.declarativeContent.onPageChanged.getRules(undefined, ok));
    });
    expect(rules).toHaveLength(1);
    const re = new RegExp(rules[0].conditions[0].pageUrl.urlMatches);
    for (const u of ['http://j8214.local:4128/jw/web/login', 'https://acme.com/web/console/home', 'https://a.com/jw/plugin/x.js']) expect(re.test(u), u).toBe(true);
    for (const u of ['https://mail.google.com/mail/u/0/', 'https://acme.com/webinar/x', 'https://a.com/x/y/web/z']) expect(re.test(u), u).toBe(false);
  });

  test('popup: the in-tab check finds nothing, so no offer', async ({ context, extensionId }) => {
    await stub.close();
    stub = await Stub.start({ wellKnown: false });
    const popup = await popupFor(context, extensionId, stub.origin + '/page', { activeTab: true });
    await expect(popup.locator('#serverNote')).toContainText(`No BlackBox server found on ${stub.origin}`);
    await expect(popup.locator('#addSite')).toBeHidden();
  });

  test('the old Upload URL becomes a site setting only when needed', async ({ context, extensionId }) => {
    const p = await page(context, extensionId);
    const custom = await p.evaluate(async (u) => {
      await chrome.storage.local.set({ uploadUrl: u + '/custom/recordings', viewUrl: u + '/view?id={id}', quickOffer: { apps: true } });
      await Server.migrate();
      return chrome.storage.local.get(['uploadUrl', 'viewUrl', 'quickOffer', 'sites', 'legacyUploadUrl', 'offers']);
    }, stub.origin);
    expect(custom.uploadUrl).toBeUndefined();
    expect(custom.viewUrl).toBeUndefined();
    expect(custom.quickOffer).toBeUndefined();
    expect(custom.sites[stub.origin]).toEqual({ override: '/custom/recordings', pageUrl: stub.origin + '/view?id={id}' });
    expect(custom.legacyUploadUrl).toBe(stub.origin + '/custom/recordings');
    expect(custom.offers[stub.origin + '/custom/recordings']).toEqual({ apps: true });

    const joget = await p.evaluate(async (u) => {
      await chrome.storage.local.set({ uploadUrl: u, sites: {} });
      await Server.migrate();
      return chrome.storage.local.get(['sites', 'legacyUploadUrl']);
    }, JOGET_ENDPOINT);
    expect(joget.sites).toEqual({});
    expect(joget.legacyUploadUrl).toBe(JOGET_ENDPOINT);
    expect(await p.evaluate(() => Server.migrate()), 'runs once').toBe(false);
  });
});
