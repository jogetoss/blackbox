// A BlackBox backend that is not Joget (like a Laravel app): /.well-known/blackbox points to its endpoint, which
// answers hello, me, create and video. /bad/* paths answer hello in ways the extension must refuse.
const http = require('http');

function start({ endpoint = '/custom/recordings', wellKnown = true, alt = '/alt/recordings' } = {}) {
  const requests = [];
  const ok = (s, body, type = 'application/json') => { s.writeHead(200, { 'Content-Type': type }); s.end(typeof body === 'string' ? body : JSON.stringify(body)); };
  const hello = { service: 'blackbox', api: 1 };
  const bad = {
    '/bad/html500': (s) => { s.writeHead(500, { 'Content-Type': 'text/html' }); s.end('<html>error</html>'); },
    '/bad/html404': (s) => { s.writeHead(404, { 'Content-Type': 'text/html' }); s.end('<html>not found</html>'); },
    '/bad/redirect': (s) => { s.writeHead(302, { Location: endpoint + '?action=hello' }); s.end(); },
    '/bad/service': (s) => ok(s, { service: 'other', api: 1 }),
    '/bad/api': (s) => ok(s, { service: 'blackbox', api: 99 }),
    '/bad/big': (s) => ok(s, { ...hello, pad: 'x'.repeat(5000) }),
    '/bad/plain': (s) => ok(s, hello, 'text/plain'),
    '/bad/slow': (s) => setTimeout(() => ok(s, hello), 7000),
  };
  const server = http.createServer((q, s) => {
    const u = new URL(q.url, 'http://stub');
    const action = u.searchParams.get('action');
    let body = '';
    q.on('data', (c) => { body += c; });
    q.on('end', () => {
      requests.push({ method: q.method, path: u.pathname, action, origin: q.headers.origin || null, cookie: q.headers.cookie || null,
        bytes: body.length });
      if (u.pathname === '/.well-known/blackbox') {
        if (wellKnown === false) { s.writeHead(404); return s.end(); }
        return ok(s, { ...hello, endpoint: wellKnown === true ? endpoint : wellKnown });
      }
      if (bad[u.pathname]) return bad[u.pathname](s);
      if (u.pathname === endpoint || u.pathname === alt) {
        if (action === 'hello') return ok(s, { ...hello, ...(q.headers.origin ? { extensionAllowed: true } : {}) });
        if (action === 'me') return ok(s, { user: { username: 'stub', name: 'Stub User' }, canUpload: true, maxSizeMb: 100, options: {} });
        if (action === 'create' && q.method === 'POST') return ok(s, { id: 'stub-1', url: '/view/stub-1' });
        if (action === 'video' && q.method === 'POST') return ok(s, {});
        s.writeHead(404, { 'Content-Type': 'application/json' });
        return s.end(JSON.stringify({ error: { message: 'Unknown action.' } }));
      }
      if (u.pathname.startsWith('/page') || u.pathname.startsWith('/jw/web/')) return ok(s, '<html><title>stub app</title><body>stub app</body></html>', 'text/html');
      s.writeHead(404, { 'Content-Type': 'text/html' });
      s.end('<html>not found</html>');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    resolve({ port, origin: `http://127.0.0.1:${port}`, other: `http://localhost:${port}`, requests,
      close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) });
  }));
}

module.exports = { start };
