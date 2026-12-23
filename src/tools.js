'use strict';
/**
 * FreshRSS AI Connect — core (free) tools. READ ONLY: every tool has required_scope 'read'. Subscribing, renaming, marking read, starring, labelling, deleting and every
 * user / extension change: Pro (separate package, user confirmation needed there). Built against FreshRSS 1.31.0 (Google Reader compatible API) — Deep Research round 445;
 * every route was called live with the API password of a plain (non-admin) user: it sees only its own subscriptions, categories, labels and entries (an entry id of another
 * user answers an empty list; ids overlap between users, so a feed id is always checked against the account's own subscriptions first).
 * Not in the core: the login token and the write token (/token), OPML export (feed URLs may carry credentials), feed discovery / preview (SSRF), feed icons (file route), the
 * 1.x `authenticate` tool (it returned the login token to the caller).
 */
const { path, int, seg, v, bad, fail, cleanFeed, cleanEntry, decId } = require('./services/freshrssApi');

function req(p, k) { if (p[k] === undefined || p[k] === null || p[k] === '') throw bad(`${k} is required`); return p[k]; }
function intIn(p, k, def, min, max) {
  if (p[k] === undefined || p[k] === null || p[k] === '') return def;
  return v.int(p[k], k, min, max);
}
const STATUS = ['read', 'unread'];
const S = {
  limit: (def, max) => ({ type: 'integer', description: `items to return (default ${def}, max ${max})` }),
  status: { type: 'string', enum: STATUS, description: 'only entries with this status' },
  order: { type: 'string', enum: ['newest', 'oldest'], description: 'sort order (default newest first)' },
  after: { type: 'integer', description: 'only entries newer than this Unix time (seconds)' },
  before: { type: 'integer', description: 'only entries older than this Unix time (seconds)' },
  continuation: { type: 'string', description: 'paging: the "next" value of the previous answer' },
  full: { type: 'boolean', description: 'include the full article text as plain text (default false = a 300-character summary)' },
  feedId: { type: 'string', description: 'feed id as listFeeds returns it, e.g. feed/2 (or just 2)' },
  category: { type: 'string', description: 'category name (see listCategories)' },
  entryId: { type: 'string', description: 'entry id (digits, as the entry lists return it)' },
};
const READ = 'user/-/state/com.google/read';
const SCAN_CAP = 500;

function tools(api) {
  const T = [];
  const add = (name, description, properties, required, handler) => T.push({
    name: `freshrss.${name}`,
    description,
    required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
  });
  const R = (...x) => path('reader', 'api', '0', ...x);
  const feeds = async () => (await api.getJson(R('subscription', 'list'))).subscriptions || [];
  const tagList = async () => (await api.getJson(R('tag', 'list'))).tags || [];
  const streamId = (parts) => parts.map((x) => (typeof x === 'string' ? x : x.int !== undefined ? String(x.int) : x.seg)).join('/');
  const feedIdOf = (val) => { const s = typeof val === 'number' ? String(val) : String(val); const m = /^(?:feed\/)?(\d{1,10})$/.exec(s); if (!m) throw bad('feed_id must look like feed/2 or 2'); return v.id(m[1], 'feed_id'); };
  async function feedStream(val) { const id = feedIdOf(val); const l = await feeds(); if (!l.some((f) => f.id === `feed/${id}`)) throw fail('Not found, or not visible to the service account', 'not_found', 404); return { id, parts: ['feed', int(id)] }; }
  async function categoryStream(name) {
    const n = v.label(name, 'category'); const t = await tagList();
    if (!t.some((x) => x.type === 'folder' && x.id === `user/-/label/${n}`)) throw fail('Not found, or not visible to the service account', 'not_found', 404);
    return { name: n, parts: ['user', '-', 'label', seg(n)] };
  }
  /** The upstream stream + filters for the entry lists. */
  async function select(p, { status, starred } = {}) {
    let parts = ['user', '-', 'state', 'com.google', starred || p.starred === true ? 'starred' : 'reading-list'];
    if (p.feed_id !== undefined) parts = (await feedStream(p.feed_id)).parts; else if (p.category !== undefined) parts = (await categoryStream(p.category)).parts;
    const st = status || p.status; const q = {};
    if (st !== undefined) { v.oneOf(st, 'status', STATUS); if (st === 'unread') q.xt = READ; else q.it = READ; }
    if (p.after !== undefined) q.ot = intIn(p, 'after', 0, 0, 4102444800); if (p.before !== undefined) q.nt = intIn(p, 'before', 0, 0, 4102444800);
    if (p.order !== undefined) q.r = v.oneOf(p.order, 'order', ['newest', 'oldest']) === 'oldest' ? 'o' : 'd';
    if (p.continuation !== undefined) { if (!/^\d{1,20}$/.test(String(p.continuation))) throw bad('continuation must be the "next" value of a previous answer'); q.c = String(p.continuation); }
    return { parts, q };
  }
  async function entries(p, opts) {
    const { parts, q } = await select(p, opts); const limit = intIn(p, 'limit', 25, 1, 100);
    const r = await api.getJson(R('stream', 'contents', ...parts), { ...q, n: limit });
    const items = (r.items || []).map((it) => cleanEntry(it, { content: !!p.full, max: 4000 }));
    return { count: items.length, entries: items, next: r.continuation || null, has_more: !!r.continuation && items.length >= limit };
  }
  const LIST = { limit: S.limit(25, 100), order: S.order, after: S.after, before: S.before, continuation: S.continuation, full: S.full };

  add('listFeeds', 'List the feeds (subscriptions) of the service account: id, title, site, category, priority. Feed credentials are never returned.', {}, [], async () => { const l = (await feeds()).map(cleanFeed); return { count: l.length, feeds: l }; });
  add('getFeed', 'Get one feed by id (as listFeeds returns it, e.g. feed/2). A feed id that is not the service account\'s answers not found.', { feed_id: S.feedId }, ['feed_id'], async (p) => {
    const id = feedIdOf(req(p, 'feed_id')); const f = (await feeds()).find((x) => x.id === `feed/${id}`);
    if (!f) throw fail('Not found, or not visible to the service account', 'not_found', 404);
    return { feed: cleanFeed(f) };
  });
  add('listCategories', 'List the categories (folders) of the service account with the number of unread entries and of feeds in each.', {}, [], async () => {
    const t = (await tagList()).filter((x) => x.type === 'folder'); const u = await api.getJson(R('unread-count')); const f = await feeds();
    const cnt = new Map((u.unreadcounts || []).map((x) => [x.id, x.count]));
    const l = t.map((x) => ({ name: x.id.slice('user/-/label/'.length), unread: cnt.get(x.id) || 0, feeds: f.filter((s) => (s.categories || []).some((c) => c.id === x.id)).length }));
    return { count: l.length, categories: l };
  });
  add('listLabels', 'List the labels (tags) of the service account (user-defined, not categories).', {}, [], async () => {
    const l = (await tagList()).filter((x) => x.type !== 'folder' && x.id.startsWith('user/-/label/')).map((x) => ({ name: x.id.slice('user/-/label/'.length) })); return { count: l.length, labels: l };
  });
  add('listEntries', 'List entries across all feeds (newest first by default), optionally filtered by status, starred, feed, category, dates; paged with the "next" value.', {
    ...LIST, status: S.status, starred: { type: 'boolean', description: 'only starred entries' }, feed_id: S.feedId, category: S.category,
  }, [], async (p) => entries(p));
  add('getFeedEntries', 'List the entries of one feed (newest first by default), with filters for status and dates; paged.', { feed_id: S.feedId, ...LIST, status: S.status }, ['feed_id'], async (p) => { req(p, 'feed_id'); return entries(p); });
  add('getCategoryEntries', 'List the entries of one category (newest first by default), with filters for status and dates; paged.', { category: S.category, ...LIST, status: S.status }, ['category'], async (p) => { req(p, 'category'); return entries(p); });
  add('listUnreadEntries', 'List the unread entries (newest first by default), optionally of one feed or category; paged.', { ...LIST, feed_id: S.feedId, category: S.category }, [], async (p) => entries(p, { status: 'unread' }));
  add('listFavorites', 'List the starred (favourite) entries, newest first by default; paged.', { ...LIST, status: S.status }, [], async (p) => entries(p, { starred: true }));
  add('getEntry', 'Get one entry by id with its full text (plain text, up to 20000 characters), author, labels and attachments. An id that is not the service account\'s answers not found.', { entry_id: S.entryId }, ['entry_id'], async (p) => {
    const id = v.entryId(req(p, 'entry_id')); const r = await api.itemsByIds([id]); const it = (r.items || []).find((x) => decId(x.id) === id);
    if (!it) throw fail('Not found, or not visible to the service account', 'not_found', 404);
    return { entry: cleanEntry(it, { content: true, max: 20000 }) };
  });
  add('getEntryLabels', 'Get the labels, category and read / starred state of one entry.', { entry_id: S.entryId }, ['entry_id'], async (p) => {
    const id = v.entryId(req(p, 'entry_id')); const r = await api.itemsByIds([id]); const it = (r.items || []).find((x) => decId(x.id) === id);
    if (!it) throw fail('Not found, or not visible to the service account', 'not_found', 404);
    const e = cleanEntry(it); return { entry_id: e.id, feed_id: e.feed_id, read: e.read, starred: e.starred, labels: e.labels, categories: (it.categories || []).filter((c) => c.startsWith('user/-/label/')).map((c) => c.slice(13)) };
  });
  add('searchEntries', 'Search the titles and text of the most recent entries (case-insensitive; scans up to 500 entries, because the FreshRSS API has no server-side search). Optional feed, category and status.', {
    query: { type: 'string', description: 'word or phrase (max 200 characters)' }, feed_id: S.feedId, category: S.category, status: S.status, limit: S.limit(25, 100),
  }, ['query'], async (p) => {
    const q = v.text(req(p, 'query'), 'query').toLowerCase(); const limit = intIn(p, 'limit', 25, 1, 100); const { parts, q: base } = await select({ ...p, continuation: undefined });
    const hits = []; let scanned = 0; let c; let capped = false;
    for (let i = 0; i < 5 && scanned < SCAN_CAP; i++) {
      const r = await api.getJson(R('stream', 'contents', ...parts), { ...base, n: 100, ...(c ? { c } : {}) }); const items = r.items || []; scanned += items.length;
      for (const it of items) { const e = cleanEntry(it, { content: true, max: 4000 }); if (`${e.title || ''}\n${e.content_text}`.toLowerCase().includes(q)) hits.push({ ...e, content_text: undefined, summary: e.content_text.slice(0, 300) }); }
      if (!r.continuation || !items.length) break; c = r.continuation; if (i === 4 || scanned >= SCAN_CAP) capped = true;
    }
    return { total: hits.length, count: Math.min(limit, hits.length), entries: hits.slice(0, limit), scanned, scan_capped: capped };
  });
  add('listEntryIds', 'List only the ids of entries (fast, for large lists): optionally unread / read, starred, one feed or category; up to 1000.', { status: S.status, starred: { type: 'boolean', description: 'only starred entries' }, feed_id: S.feedId, category: S.category, limit: S.limit(100, 1000), order: S.order, continuation: S.continuation }, [], async (p) => {
    const { parts, q } = await select(p); const limit = intIn(p, 'limit', 100, 1, 1000); const s = streamId(parts);
    const r = await api.getJson(R('stream', 'items', 'ids'), { ...q, s, n: limit });
    const ids = (r.itemRefs || []).map((x) => String(x.id)); return { count: ids.length, ids, next: r.continuation || null };
  });
  add('countEntries', 'Count entries (unread, read, starred, per feed or category) without fetching them; counts up to 5000.', { status: S.status, starred: { type: 'boolean', description: 'only starred entries' }, feed_id: S.feedId, category: S.category }, [], async (p) => {
    const { parts, q } = await select(p); const s = streamId(parts); let total = 0; let c; let capped = false;
    for (let i = 0; i < 5; i++) { const r = await api.getJson(R('stream', 'items', 'ids'), { ...q, s, n: 1000, ...(c ? { c } : {}) }); total += (r.itemRefs || []).length; if (!r.continuation || !(r.itemRefs || []).length) break; c = r.continuation; if (i === 4) capped = true; }
    return { total, capped };
  });
  add('getUnreadCounts', 'Unread entry counts: in total, per category and per feed.', {}, [], async () => {
    const u = await api.getJson(R('unread-count')); const l = u.unreadcounts || []; const total = l.find((x) => x.id === 'user/-/state/com.google/reading-list');
    return { total_unread: total ? total.count : 0, by_category: l.filter((x) => x.id.startsWith('user/-/label/')).map((x) => ({ category: x.id.slice(13), unread: x.count })), by_feed: l.filter((x) => x.id.startsWith('feed/')).map((x) => ({ feed_id: x.id, unread: x.count })) };
  });
  add('getTopFeeds', 'Rank the feeds by number of unread entries (busiest first).', { limit: S.limit(10, 100) }, [], async (p) => {
    const limit = intIn(p, 'limit', 10, 1, 100); const u = (await api.getJson(R('unread-count'))).unreadcounts || []; const f = await feeds(); const cnt = new Map(u.map((x) => [x.id, x.count]));
    const l = f.map((s) => ({ feed_id: s.id, title: s.title, unread: cnt.get(s.id) || 0 })).sort((a, b) => b.unread - a.unread || a.feed_id.localeCompare(b.feed_id)).slice(0, limit); return { feeds: l };
  });
  add('getCurrentUser', 'Get the service account (user name). No password, token or API password.', {}, [], async () => { const u = await api.getJson(R('user-info')); return { user: { id: u.userId, name: u.userName } }; });
  return T;
}
module.exports = { tools };
