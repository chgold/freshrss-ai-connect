'use strict';
// node --test test/   — unit tests against a fake FreshRSS (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/freshrss.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { path, int, seg, v, safeUrl, text, decId, cleanFeed, cleanEntry } = require('../src/services/freshrssApi');
const { testUsers, listen, token, call } = require('./helpers');

const SUBS = [
  { id: 'feed/2', title: 'Tech', url: 'https://user:SECRETPW@example.org/feed.xml?token=SECRETTOKEN', htmlUrl: 'https://example.org/', categories: [{ id: 'user/-/label/News', label: 'News' }], 'frss:priority': 'main' },
  { id: 'feed/3', title: 'Releases', url: 'https://example.net/rss', htmlUrl: 'https://example.net/', categories: [{ id: 'user/-/label/Releases', label: 'Releases' }] },
];
const ITEMS = Array.from({ length: 5 }, (_, i) => ({
  id: `tag:google.com,2005:reader/item/${(1000 + i).toString(16).padStart(16, '0')}`, published: 1797000000 + i, title: `Entry ${i + 1}`, author: 'A', canonical: [{ href: `https://example.org/e/${i + 1}?apikey=KEY` }],
  categories: ['user/-/state/com.google/reading-list', i % 2 ? 'user/-/label/Releases' : 'user/-/label/News', ...(i === 1 ? ['user/-/state/com.google/read'] : []), ...(i === 2 ? ['user/-/state/com.google/starred'] : [])],
  origin: { streamId: i % 2 ? 'feed/3' : 'feed/2', title: i % 2 ? 'Releases' : 'Tech', htmlUrl: 'https://example.org/' }, summary: { content: i === 0 ? '<p>Hello <b>world</b></p><script>alert(1)</script>' : `body ${i + 1}` },
}));
const seen = [];
function upstream() {
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
      const u = new URL(req.url, 'http://x'); const p = u.pathname.replace('/api/greader.php', ''); const send = (st, body) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
      if (p === '/accounts/ClientLogin') { const f = new URLSearchParams(raw); return f.get('Email') === 'ai-reader' && f.get('Passwd') === 'api_pw' ? send(200, 'SID=x\nLSID=null\nAuth=ai-reader/AUTHTOKEN123\n') : send(401, 'Error=BadAuthentication'); }
      if (req.headers.authorization !== 'GoogleLogin auth=ai-reader/AUTHTOKEN123') return send(401, 'Unauthorized');
      if (p === '/reader/api/0/user-info') return send(200, { userId: 'ai-reader', userName: 'ai-reader', userProfileId: 'ai-reader', userEmail: '' });
      if (p === '/reader/api/0/subscription/list') return send(200, { subscriptions: SUBS });
      if (p === '/reader/api/0/tag/list') return send(200, { tags: [{ id: 'user/-/state/com.google/starred' }, { id: 'user/-/label/News', type: 'folder' }, { id: 'user/-/label/Releases', type: 'folder' }, { id: 'user/-/label/Reading', }] });
      if (p === '/reader/api/0/unread-count') return send(200, { max: 4, unreadcounts: [{ id: 'feed/2', count: 2 }, { id: 'user/-/label/News', count: 2 }, { id: 'feed/3', count: 1 }, { id: 'user/-/state/com.google/reading-list', count: 3 }] });
      if (p.startsWith('/reader/api/0/stream/contents/')) {
        const sid = decodeURIComponent(p.slice('/reader/api/0/stream/contents/'.length)); let l = ITEMS;
        if (sid.startsWith('feed/')) l = l.filter((x) => x.origin.streamId === sid); if (sid === 'user/-/state/com.google/starred') l = l.filter((x) => x.categories.includes('user/-/state/com.google/starred'));
        if (sid.startsWith('user/-/label/')) l = l.filter((x) => x.categories.includes(sid));
        if (u.searchParams.get('xt') === 'user/-/state/com.google/read') l = l.filter((x) => !x.categories.includes('user/-/state/com.google/read'));
        if (u.searchParams.get('it') === 'user/-/state/com.google/read') l = l.filter((x) => x.categories.includes('user/-/state/com.google/read'));
        const n = Number(u.searchParams.get('n') || 20); const out = l.slice(0, n); return send(200, { id: sid, items: out, ...(l.length > n ? { continuation: '123' } : {}) });
      }
      if (p === '/reader/api/0/stream/items/ids') return send(200, { itemRefs: ITEMS.map((x) => ({ id: String(BigInt('0x' + x.id.slice(-16))) })) });
      if (p === '/reader/api/0/stream/items/contents') { const ids = new URLSearchParams(raw).getAll('i'); return send(200, { items: ITEMS.filter((x) => ids.includes(String(BigInt('0x' + x.id.slice(-16))))) }); }
      return send(400, 'Bad Request!');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
async function setup() {
  const up = await upstream();
  const app = createApp({ upstreamEnv: { FRESHRSS_URL: up.url, FRESHRSS_USER: 'ai-reader', FRESHRSS_API_PASSWORD: 'api_pw' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const j = async (r) => (await r.json()).data;
const ID = (i) => String(1000 + i);

test('manifest: 17 read-only tools named freshrss.*, no authenticate / subscribe / mark / star / delete tool', async () => {
  const t = await setup();
  try {
    const m = await (await fetch(`${t.s.base}/api/ai-connect/manifest`)).json();
    assert.equal(m.tools.length, 17);
    assert.ok(m.tools.every((x) => x.required_scope === 'read' && x.name.startsWith('freshrss.')));
    assert.ok(!m.tools.some((x) => /authenticate|login|token|subscribe|editTag|mark|star(?!red)|rename|delete|create|export|discover/i.test(x.name)));
  } finally { t.close(); }
});

test('inbound auth: no token 401; unknown parameter 422; only login + read routes (items/contents is the only other POST); /token and edit routes never called', async () => {
  const t = await setup();
  try {
    assert.equal((await call(t.s.base, 'freshrss.listFeeds', null)).status, 401);
    assert.equal((await call(t.s.base, 'freshrss.listFeeds', t.tok, { auth: 'evil' })).status, 422);
    assert.equal((await call(t.s.base, 'freshrss.listFeeds', t.tok, {})).status, 200);
    await call(t.s.base, 'freshrss.getEntry', t.tok, { entry_id: ID(0) });
    const posts = seen.filter((x) => x.method === 'POST').map((x) => x.url.replace('/api/greader.php', ''));
    assert.ok(posts.every((x) => x === '/accounts/ClientLogin' || x === '/reader/api/0/stream/items/contents'), posts.join());
    assert.ok(seen.every((x) => !/\/token|edit-tag|mark-all|subscription\/(edit|quickadd|export)|rename-tag|disable-tag/.test(x.url)));
  } finally { t.close(); }
});

test('input hardening: ids, limits, text, enums refused with 422 before any upstream call', async () => {
  const t = await setup(); await call(t.s.base, 'freshrss.listFeeds', t.tok, {}); const n = seen.length;
  try {
    for (const [tool, body] of [['freshrss.getEntry', { entry_id: '../user' }], ['freshrss.getEntry', { entry_id: '0' }], ['freshrss.getEntry', { entry_id: -3 }], ['freshrss.getEntry', { entry_id: '1 OR 1=1' }], ['freshrss.getFeed', { feed_id: 'x' }],
      ['freshrss.getFeed', { feed_id: 'feed/1/../../x' }], ['freshrss.getFeedEntries', { feed_id: '1;2' }], ['freshrss.listEntries', { limit: 0 }], ['freshrss.listEntries', { limit: 5000 }], ['freshrss.listEntries', { status: 'removed' }],
      ['freshrss.listEntries', { order: 'x' }], ['freshrss.listEntries', { after: 'x' }], ['freshrss.listEntries', { continuation: 'a b' }], ['freshrss.getCategoryEntries', { category: 'a/b' }], ['freshrss.getCategoryEntries', { category: '' }],
      ['freshrss.searchEntries', { query: '' }], ['freshrss.searchEntries', { query: 'a\u0000b' }], ['freshrss.searchEntries', { query: 'x'.repeat(201) }], ['freshrss.listEntryIds', { limit: 5000 }], ['freshrss.getTopFeeds', { limit: 0 }]]) {
      const r = await call(t.s.base, tool, t.tok, body); assert.equal(r.status, 422, `${tool} ${JSON.stringify(body)}`);
    }
    assert.equal(seen.length, n, 'nothing was sent upstream');
    assert.equal(v.entryId('tag:google.com,2005:reader/item/00000000000003e8'), '1000'); assert.equal(path('reader', 'stream', int(3), seg('A b')), '/reader/stream/3/A%20b');
  } finally { t.close(); }
});

test('entries: filters, paging, search, starred, unread, feed / category ids are checked against the own subscriptions', async () => {
  const t = await setup();
  try {
    const l = await j(await call(t.s.base, 'freshrss.listEntries', t.tok, { limit: 2 })); assert.equal(l.count, 2); assert.equal(l.has_more, true); assert.equal(l.next, '123'); assert.ok(l.entries[0].summary);
    const un = await j(await call(t.s.base, 'freshrss.listUnreadEntries', t.tok, {})); assert.equal(un.count, 4); assert.ok(un.entries.every((e) => e.read === false));
    const fv = await j(await call(t.s.base, 'freshrss.listFavorites', t.tok, {})); assert.deepEqual(fv.entries.map((e) => e.id), [ID(2)]); assert.equal(fv.entries[0].starred, true);
    const fe = await j(await call(t.s.base, 'freshrss.getFeedEntries', t.tok, { feed_id: 'feed/3' })); assert.ok(fe.entries.every((e) => e.feed_id === 'feed/3'));
    const ce = await j(await call(t.s.base, 'freshrss.getCategoryEntries', t.tok, { category: 'News' })); assert.ok(ce.entries.every((e) => e.labels.includes('News')));
    const sr = await j(await call(t.s.base, 'freshrss.searchEntries', t.tok, { query: 'ENTRY 3' })); assert.equal(sr.total, 1); assert.equal(sr.entries[0].id, ID(2));
    assert.equal((await call(t.s.base, 'freshrss.getFeed', t.tok, { feed_id: 99 })).status, 404);
    assert.equal((await call(t.s.base, 'freshrss.getFeedEntries', t.tok, { feed_id: 'feed/99' })).status, 404);
    assert.equal((await call(t.s.base, 'freshrss.getCategoryEntries', t.tok, { category: 'Private' })).status, 404);
    assert.equal((await call(t.s.base, 'freshrss.getEntry', t.tok, { entry_id: '424242' })).status, 404);
    const e = await j(await call(t.s.base, 'freshrss.getEntry', t.tok, { entry_id: ID(0) })); assert.equal(e.entry.content_text, 'Hello world');
    const ids = await j(await call(t.s.base, 'freshrss.listEntryIds', t.tok, {})); assert.equal(ids.count, 5);
    assert.equal((await j(await call(t.s.base, 'freshrss.countEntries', t.tok, {}))).total, 5);
  } finally { t.close(); }
});

test('feeds, categories, labels, counters', async () => {
  const t = await setup();
  try {
    assert.equal((await j(await call(t.s.base, 'freshrss.listFeeds', t.tok, {}))).count, 2);
    assert.deepEqual((await j(await call(t.s.base, 'freshrss.listCategories', t.tok, {}))).categories.map((c) => c.name), ['News', 'Releases']);
    assert.deepEqual((await j(await call(t.s.base, 'freshrss.listLabels', t.tok, {}))).labels.map((c) => c.name), ['Reading']);
    const u = await j(await call(t.s.base, 'freshrss.getUnreadCounts', t.tok, {})); assert.equal(u.total_unread, 3); assert.equal(u.by_feed.length, 2);
    assert.equal((await j(await call(t.s.base, 'freshrss.getTopFeeds', t.tok, {}))).feeds[0].feed_id, 'feed/2');
    assert.equal((await j(await call(t.s.base, 'freshrss.getCurrentUser', t.tok, {}))).user.name, 'ai-reader');
    assert.deepEqual((await j(await call(t.s.base, 'freshrss.getEntryLabels', t.tok, { entry_id: ID(1) }))).labels, ['Releases']);
  } finally { t.close(); }
});

test('no secrets: login token, feed url credentials and secret query values are never returned', async () => {
  const t = await setup();
  try {
    for (const [tool, body] of [['freshrss.listFeeds', {}], ['freshrss.getFeed', { feed_id: 2 }], ['freshrss.getEntry', { entry_id: ID(0) }], ['freshrss.listEntries', {}], ['freshrss.getCurrentUser', {}], ['freshrss.getUnreadCounts', {}], ['freshrss.searchEntries', { query: 'entry' }]]) {
      const txt = JSON.stringify(await (await call(t.s.base, tool, t.tok, body)).json());
      assert.ok(!/SECRETPW|SECRETTOKEN|AUTHTOKEN|api_pw|=KEY/.test(txt), `${tool}: ${txt.slice(0, 200)}`);
    }
    assert.equal(safeUrl('https://u:p@h.org/a?token=T&x=1'), 'https://h.org/a?token=***&x=1'); assert.equal(text('<p>a</p><script>x</script><b>b</b>'), 'a\n b'); assert.equal(decId('tag:google.com,2005:reader/item/00000000000003e8'), '1000');
    assert.ok(!JSON.stringify(cleanFeed(SUBS[0])).includes('SECRET') && !('content' in cleanEntry(ITEMS[0])));
  } finally { t.close(); }
});

test('a rejected login (wrong API password) answers 502 upstream_auth_error without leaking; unreachable 502', async () => {
  const up = await upstream(); const app = createApp({ upstreamEnv: { FRESHRSS_URL: up.url, FRESHRSS_USER: 'ai-reader', FRESHRSS_API_PASSWORD: 'wrong' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app);
  try { const tok = await token(s.base, { user: 'reader', scope: 'read' }); const r = await call(s.base, 'freshrss.listFeeds', tok); assert.equal(r.status, 502); assert.ok(!/wrong/.test(JSON.stringify(await r.json()))); } finally { s.srv.close(); up.srv.close(); }
  const app2 = createApp({ upstreamEnv: { FRESHRSS_URL: 'http://127.0.0.1:9', FRESHRSS_USER: 'x', FRESHRSS_API_PASSWORD: 'x' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s2 = await listen(app2);
  try { const tok = await token(s2.base, { user: 'reader', scope: 'read' }); assert.equal((await call(s2.base, 'freshrss.listFeeds', tok)).status, 502); } finally { s2.srv.close(); }
});
