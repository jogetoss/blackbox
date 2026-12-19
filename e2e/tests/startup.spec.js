const { test, expect, JOGET } = require('./fixtures');

// Startup: the recording starts only after the debugger is attached and the server answered recording-start.
// Needs no Joget: the page and the server's answers are faked in the service worker.

const origin = new URL(JOGET).origin;

async function setup(context, extensionId, { hang = false, startMs = 42 } = {}) {
  await context.route(origin + '/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Fake page</title><p>page</p>' }));
  const page = await context.newPage();
  await page.goto(`${JOGET}/web/fake`);
  const [worker] = context.serviceWorkers().filter((w) => w.url().includes(extensionId));
  await worker.evaluate(({ uploadUrl, hang, startMs }) => {
    const real = fetch;
    self.stopCalls = 0;
    self.startPending = false;
    const answer = () => new Response(JSON.stringify({ serverCapture: {}, startMs }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    self.fetch = (url, init) => {
      const u = String(url);
      if (u.includes('action=recording-start')) {
        self.startPending = true;
        if (!hang) return Promise.resolve(answer());
        return new Promise((resolve) => { self.releaseStart = () => resolve(answer()); });
      }
      if (u.includes('action=recording-stop')) {
        self.stopCalls++;
        return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return real(url, init);
    };
    return chrome.storage.local.set({ uploadUrl, recordPageAudio: false, openOnServer: false });
  }, { uploadUrl: `${JOGET}/api/blackbox`, hang, startMs });
  const tabId = await worker.evaluate((o) => chrome.tabs.query({ url: o + '/*' }).then((t) => t[0].id), origin);
  await worker.evaluate((tabId) => start(tabId, 'screen').then(() => 'ok'), tabId);
  let recorder;
  await expect.poll(() => (recorder = context.pages().find((p) => p.url().includes('recorder.html')))).toBeTruthy();
  return { worker, recorder, tabId };
}

// getTargets() counts Playwright's own connection too, so ask whether the extension can still send a command
const attachedTo = (worker, tabId) => worker.evaluate((tabId) => chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1' })
  .then(() => true, () => false), tabId);

async function stopAndLoad(worker) {
  const res = await worker.evaluate(() => stop('user'));
  expect(res.id).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(res.downloaded).toBeFalsy();
  return worker.evaluate((id) => idbGet(id).then((r) => ({ id: r.id, report: r.report })), res.id);
}

test('quick start: records with server data and saves the startup timings', async ({ context, extensionId }) => {
  const { worker } = await setup(context, extensionId);
  await expect.poll(() => worker.evaluate(() => getState().then((r) => r?.startedAt && r.serverCapture?.status))).toBe('on');
  const saved = await stopAndLoad(worker);
  const { startup, serverCapture } = saved.report.recording;
  expect(serverCapture.status).toBe('on');
  expect(startup.debuggerAttachMs).toBeGreaterThanOrEqual(0);
  expect(startup.serverStartMs).toBeGreaterThanOrEqual(0);
  expect(startup.serverHandledMs).toBe(42);
  expect(startup.serverSkippedAfterMs).toBeUndefined();
});

test('cancel while the server is starting: nothing is saved, the late capture is stopped', async ({ context, extensionId }) => {
  const { worker, recorder, tabId } = await setup(context, extensionId, { hang: true });
  await expect.poll(() => worker.evaluate(() => self.startPending)).toBe(true);
  await expect(recorder.locator('#status')).toHaveText('Starting: waiting for the server…');
  expect(await worker.evaluate(() => getState().then((r) => !!r.startedAt))).toBe(false);

  const closed = recorder.waitForEvent('close', { timeout: 10_000 });
  expect(await worker.evaluate(() => stop('user'))).toBeNull();
  await closed;
  expect(await worker.evaluate(() => getState())).toBeNull();
  expect(await attachedTo(worker, tabId)).toBe(false);

  await worker.evaluate(() => self.releaseStart());
  await expect.poll(() => worker.evaluate(() => self.stopCalls)).toBe(1);
  expect(await worker.evaluate(() => idbList().then((l) => l.length))).toBe(0);
  expect(await worker.evaluate(() => chrome.downloads.search({}).then((d) => d.length))).toBe(0);
  expect(await worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('');
});

test('slow server: Record without server data', async ({ context, extensionId }) => {
  const { worker, recorder } = await setup(context, extensionId, { hang: true });
  await expect(recorder.locator('#slow')).toBeVisible({ timeout: 15_000 });
  await recorder.click('#skipServer');
  await expect.poll(() => worker.evaluate(() => getState().then((r) => !!r?.startedAt))).toBe(true);
  expect(await worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('REC');

  await worker.evaluate(() => self.releaseStart());
  await expect.poll(() => worker.evaluate(() => self.stopCalls)).toBe(1);

  const saved = await stopAndLoad(worker);
  const { startup, serverCapture } = saved.report.recording;
  expect(serverCapture.status).toBe('off');
  expect(serverCapture.skipped).toBe(true);
  expect(serverCapture.message).toMatch(/^Skipped: the server did not answer in \d+ s/);
  expect(startup.serverSkippedAfterMs).toBeGreaterThanOrEqual(10_000);
  expect(startup.serverStartMs).toBeUndefined();
  expect(await worker.evaluate(() => self.stopCalls)).toBe(1);
});

test('slow server that answers before a choice: records with server data', async ({ context, extensionId }) => {
  const { worker, recorder } = await setup(context, extensionId, { hang: true });
  await expect(recorder.locator('#slow')).toBeVisible({ timeout: 15_000 });
  await worker.evaluate(() => self.releaseStart());
  await expect(recorder.locator('#slow')).toBeHidden();
  await expect.poll(() => worker.evaluate(() => getState().then((r) => r?.startedAt && r.serverCapture?.status))).toBe('on');

  const saved = await stopAndLoad(worker);
  const { startup, serverCapture } = saved.report.recording;
  expect(serverCapture.status).toBe('on');
  expect(startup.serverStartMs).toBeGreaterThanOrEqual(10_000);
  expect(startup.serverSkippedAfterMs).toBeUndefined();
});

test('debugger attach fails: no recording, the reason is shown', async ({ context, extensionId }) => {
  await context.route(origin + '/**', (route) => route.fulfill({ contentType: 'text/html', body: '<p>page</p>' }));
  const [worker] = context.serviceWorkers().filter((w) => w.url().includes(extensionId));
  await worker.evaluate(() => { chrome.debugger.attach = () => Promise.reject(new Error('Another debugger is already attached')); });
  const { recorder } = await setup(context, extensionId);
  await expect(recorder.locator('#error')).toHaveText('Could not attach to the tab: Another debugger is already attached');
  await expect(recorder.locator('#status')).toHaveText('Not recording.');
  expect(await worker.evaluate(() => getState())).toBeNull();
  expect(await worker.evaluate(() => self.startPending)).toBe(false);
  expect(await worker.evaluate(() => idbList().then((l) => l.length))).toBe(0);
});

test('debugger attach never answers: gives up after 10 s, no recording', async ({ context, extensionId }) => {
  await context.route(origin + '/**', (route) => route.fulfill({ contentType: 'text/html', body: '<p>page</p>' }));
  const [worker] = context.serviceWorkers().filter((w) => w.url().includes(extensionId));
  await worker.evaluate(() => { chrome.debugger.attach = () => new Promise(() => {}); });
  const { recorder } = await setup(context, extensionId);
  await expect(recorder.locator('#status')).toHaveText('Starting: connecting to the tab…');
  await expect(recorder.locator('#error')).toHaveText('Could not attach to the tab: no answer in 10 s', { timeout: 15_000 });
  expect(await worker.evaluate(() => getState())).toBeNull();
  expect(await worker.evaluate(() => self.startPending)).toBe(false);
});
