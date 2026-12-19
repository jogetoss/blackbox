const { execFileSync } = require('child_process');
const { test, expect, JOGET, loginJoget, openPopup } = require('./fixtures');

const CONTAINER = process.env.BB_CONTAINER || 'j8213';
const WFLOW = process.env.BB_WFLOW || '/opt/wflow';

function captureMeta(id) {
  return JSON.parse(execFileSync('docker', ['exec', CONTAINER, 'cat', `${WFLOW}/blackbox/pending/${id}/meta.json`], { encoding: 'utf8' }));
}

async function startRecording(context, extensionId) {
  const joget = await context.newPage();
  await loginJoget(joget);
  const [worker] = context.serviceWorkers().filter((w) => w.url().includes(extensionId));
  await worker.evaluate(() => chrome.storage.local.set({ recordPageAudio: false, openOnServer: false }));
  const tabId = await worker.evaluate((o) => chrome.tabs.query({ url: o + '/*' }).then((t) => t[0].id), new URL(JOGET).origin);
  await worker.evaluate((tabId) => start(tabId, 'screen').then(() => 'ok'), tabId);
  let capture;
  await expect.poll(async () => (capture = await worker.evaluate(() => getState().then((r) => r?.startedAt && r.serverCapture))),
    { timeout: 20_000 }).toBeTruthy();
  expect(capture.status, capture.message).toBe('on');
  let recorder;
  await expect.poll(() => (recorder = context.pages().find((p) => p.url().includes('recorder.html')))).toBeTruthy();
  return { joget, worker, capture, recorder };
}

test('Discard in the recorder keeps nothing: no recording, no crash-safety parts, the server capture stopped', async ({ context, extensionId }) => {
  test.setTimeout(90_000);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/recordings.html`);
  const kept = () => page.evaluate(async () => (await idbList()).length);
  const before = await kept();

  const { worker, capture, recorder } = await startRecording(context, extensionId);
  await expect(recorder.locator('#discard')).toBeVisible();
  // At least one crash-safety save (every 5 s), so there is something to clear
  await expect.poll(() => page.evaluate(async () => (await idbPartialKeys()).length), { timeout: 15_000 }).toBeGreaterThan(0);

  await recorder.locator('#discard').dispatchEvent('click'); // the recorder window is minimized while recording
  await expect(recorder.locator('#discard')).toHaveText('Discard? Click again');
  expect(await worker.evaluate(() => getState().then((r) => !!r?.startedAt)), 'one click does nothing').toBe(true);
  const closed = recorder.waitForEvent('close', { timeout: 20_000 });
  await recorder.locator('#discard').dispatchEvent('click'); // the recorder window is minimized while recording
  await closed;

  expect(await worker.evaluate(() => getState())).toBeNull();
  expect(await worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('');
  expect(await kept(), 'no recording kept').toBe(before);
  expect(await page.evaluate(async () => (await idbPartialKeys()).length), 'crash-safety parts cleared').toBe(0);
  await expect.poll(() => captureMeta(capture.id).stoppedAt || 0, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(['off', undefined], 'no app export').toContain(captureMeta(capture.id).appExport?.state);
  expect(context.pages().some((p) => p.url().includes('viewer.html')), 'no replay page opened').toBe(false);
});

test('popup: Discard shows only while recording and asks for a second click', async ({ context, extensionId }) => {
  test.setTimeout(90_000);
  const { joget, worker, recorder } = await startRecording(context, extensionId);
  const popup = await openPopup(context, extensionId, joget);
  await expect(popup.locator('#discard')).toBeVisible();
  await popup.click('#discard');
  await expect(popup.locator('#discard')).toHaveText('Discard? Click again');
  const closed = recorder.waitForEvent('close', { timeout: 20_000 });
  await popup.click('#discard');
  await expect(popup.locator('#status')).toHaveText('Discarded: nothing was kept.');
  await closed;
  expect(await worker.evaluate(() => getState())).toBeNull();
  await expect(popup.locator('#discard')).toBeHidden();
});
