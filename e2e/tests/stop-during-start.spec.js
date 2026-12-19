const { test, expect, JOGET } = require('./fixtures');

// A Stop that arrives while the recorder is still starting (the server's recording-start has not answered yet)
// must still save the recording under its own id, with no download to Downloads/blackbox/null and no stuck window.
// Needs no Joget: the page and the server's answers are faked.
test('stop while the server capture is still starting', async ({ context, extensionId }) => {
  const origin = new URL(JOGET).origin;
  await context.route(origin + '/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Fake page</title><p>page</p>' }));
  const page = await context.newPage();
  await page.goto(`${JOGET}/web/fake`);

  const [worker] = context.serviceWorkers().filter((w) => w.url().includes(extensionId));
  await worker.evaluate((uploadUrl) => {
    const real = fetch;
    self.stopCalls = 0;
    self.startPending = false;
    self.fetch = (url, init) => {
      const u = String(url);
      if (u.includes('action=recording-start')) {
        self.startPending = true;
        return new Promise((resolve) => {
          self.releaseStart = () => resolve(new Response(JSON.stringify({ serverCapture: {} }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }));
        });
      }
      if (u.includes('action=recording-stop')) {
        self.stopCalls++;
        return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return real(url, init);
    };
    return chrome.storage.local.set({ uploadUrl, recordPageAudio: false, openOnServer: false });
  }, `${JOGET}/api/blackbox`);

  const tabId = await worker.evaluate((o) => chrome.tabs.query({ url: o + '/*' }).then((t) => t[0].id), origin);
  await worker.evaluate((tabId) => start(tabId, 'screen').then(() => 'ok'), tabId);
  let recorder;
  await expect.poll(() => (recorder = context.pages().find((p) => p.url().includes('recorder.html')))).toBeTruthy();
  await expect.poll(() => worker.evaluate(() => self.startPending)).toBe(true);
  await recorder.waitForTimeout(1500);

  await worker.evaluate(() => { self.stopResult = stop('user').catch((e) => ({ error: e.message })); return 'ok'; });
  await recorder.waitForTimeout(500);
  const closed = recorder.waitForEvent('close', { timeout: 20_000 });
  await worker.evaluate(() => self.releaseStart());
  const res = await worker.evaluate(() => self.stopResult);

  expect(res.error).toBeUndefined();
  expect(res.id).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(res.downloaded).toBeFalsy();
  await closed;

  const saved = await worker.evaluate((id) => idbGet(id).then((r) => r && { id: r.id, report: r.report, videoType: r.video.type }), res.id);
  expect(saved.id).toBe(res.id);
  expect(saved.videoType).toBe('video/webm'); // headless screen capture has no frames, so no size check
  expect(saved.report.recording.stopReason).toBe('user');
  expect(saved.report.recording.tab.url).toBe(`${JOGET}/web/fake`);
  expect(await worker.evaluate(() => chrome.downloads.search({}).then((d) => d.length))).toBe(0);
  await expect.poll(() => worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('');
  await expect.poll(() => worker.evaluate(() => self.stopCalls)).toBe(1);
  expect(await worker.evaluate(() => getState())).toBeNull();
});
