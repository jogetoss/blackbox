const { test, expect, JOGET, loginJoget, api, report } = require('./fixtures');

async function uploadDirect(page, title) {
  return page.evaluate(async ({ base, title, body }) => {
    const t = await (await fetch(`${base}/web/json/directory/user/csrfToken`)).json();
    const r = await fetch(`${base}/api/blackbox?` + new URLSearchParams({ action: 'create', title }), {
      method: 'POST', headers: { [t.tokenName]: t.tokenValue, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return r.json();
  }, { base: JOGET, title, body: report(Date.now(), 'e2e server list page') });
}

test('Recordings lists only this browser\'s recordings; upload history links to the server', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await loginJoget(page);
  const title = 'e2e server only ' + Date.now();
  const meta = await uploadDirect(page, title);
  expect(meta.id).toBeTruthy();
  try {
    const list = await api(page, 'list');
    const row = list.recordings.find((r) => r.id === meta.id);
    expect(row.url).toMatch(/\/blackbox\/view\?id=/);

    await page.goto(`chrome-extension://${extensionId}/recordings.html`);
    await expect(page.locator('a.rec-title', { hasText: title })).toHaveCount(0);

    await page.evaluate(({ id, url }) => idbAddHistory('local-' + id, { recording: { startedAt: new Date().toISOString(), tab: { title: 'local copy' } } },
      { id, url, at: new Date().toISOString() }), { id: meta.id, url: new URL(row.url, JOGET).href });
    await page.reload();
    const link = page.locator('a.rec-title', { hasText: 'local copy' });
    await expect(link).toHaveCount(1);
    expect(await link.getAttribute('href')).toBe(new URL(row.url, JOGET).href);
    await page.evaluate((id) => idbHistoryDelete('local-' + id), meta.id);
  } finally {
    await api(page, 'delete', { id: meta.id }, 'POST');
  }
});
