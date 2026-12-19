const { execFileSync } = require('child_process');
const { test, expect, JOGET, loginJoget, loginAs, api, openPopup } = require('./fixtures');

const CONTAINER = process.env.BB_CONTAINER || 'j8213';
const WFLOW = process.env.BB_WFLOW || '/opt/wflow';

function pendingExists(id) {
  return execFileSync('docker', ['exec', CONTAINER, 'sh', '-c', `test -d ${WFLOW}/blackbox/pending/${id} && echo yes || echo no`],
    { encoding: 'utf8' }).trim() === 'yes';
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

test('Discard in the recorder keeps nothing: no recording, no crash-safety parts, the server capture deleted', async ({ context, extensionId }) => {
  test.setTimeout(90_000);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/recordings.html`);
  const kept = () => page.evaluate(async () => (await idbList()).length);
  const before = await kept();

  const { worker, capture, recorder } = await startRecording(context, extensionId);
  await expect(recorder.locator('#discard')).toBeVisible();
  expect(pendingExists(capture.id), 'the server holds the capture while recording').toBe(true);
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
  await expect.poll(() => pendingExists(capture.id), { timeout: 10_000, message: 'the server capture is deleted' }).toBe(false);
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

test('recording-discard: only the owner, and the capture is gone', async ({ context }) => {
  const owner = await context.newPage();
  await loginJoget(owner);
  const id = require('crypto').randomUUID();
  const start = await api(owner, 'recording-start', { id }, 'POST');
  expect(start.serverCapture?.id, JSON.stringify(start)).toBe(id);
  expect(pendingExists(id)).toBe(true);

  // As another user (same browser, so the cookies are swapped and put back)
  const owners = await context.cookies();
  await context.clearCookies();
  const p = await context.newPage();
  const user = process.env.BB_INCOGNITO_USER || 'cat';
  await loginAs(p, user, user);
  expect((await api(p, 'recording-discard', { id }, 'POST')).error?.code, 'another user').toBe('404');
  expect(pendingExists(id)).toBe(true);
  await context.clearCookies();
  await context.addCookies(owners);

  expect(await api(owner, 'recording-discard', { id }, 'POST')).toEqual({ discarded: id });
  expect(pendingExists(id)).toBe(false);
  expect((await api(owner, 'recording-discard', { id }, 'POST')).error?.code, 'gone').toBe('404');
});
