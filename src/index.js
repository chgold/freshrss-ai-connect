const express = require('express');
const fetch = require('node-fetch');

/**
 * FreshRSS sidecar over the Google Reader-compatible API. Verified gotchas from
 * greader.php source:
 *  - Auth is 2-step: POST /accounts/ClientLogin (form: Email=&Passwd=) returns a
 *    text body with an "Auth=<token>" line; then every request sends the header
 *    "Authorization: GoogleLogin auth=<token>" (literal, space not colon — NOT
 *    Bearer). The password is the dedicated API PASSWORD (Profile -> API
 *    management), NOT the login password.
 *  - Mutating POSTs need a write token: GET /reader/api/0/token returns a string
 *    sent as T=<token> in the form body. Both auth + write tokens are
 *    deterministic (no expiry) so we cache them.
 *  - List/count/tag endpoints require ?output=json (else 501).
 *  - Stream ids: reading-list=user/-/state/com.google/reading-list,
 *    starred=user/-/state/com.google/starred, feed/<id>, user/-/label/<name>.
 *    Unread-only via xt=user/-/state/com.google/read.
 *  - edit-tag: mark read a=.../read, unread r=.../read, star a=.../starred; item
 *    ids can be decimal or the tag:google.com... form. Repeated i= for many.
 *  - subscribe: subscription/edit ac=subscribe&s=feed/<url-encoded-url>; unsub
 *    uses feed/<numeric-id>.
 *
 * Env:
 *   FRESHRSS_BASE_URL   e.g. https://rss.example.com  (root, we add /api/greader.php)
 *   FRESHRSS_USER       FreshRSS username
 *   FRESHRSS_API_PASSWORD  the API password (NOT the login password)
 */
function root() {
  const u = process.env.FRESHRSS_BASE_URL;
  if (!u) throw new Error('FRESHRSS_BASE_URL not set');
  return `${u.replace(/\/$/, '')}/api/greader.php`;
}
function creds() {
  const user = process.env.FRESHRSS_USER, pass = process.env.FRESHRSS_API_PASSWORD;
  if (!user || !pass) throw new Error('FRESHRSS_USER and FRESHRSS_API_PASSWORD must be set');
  return { user, pass };
}

let authToken = null;
let writeToken = null;

async function login() {
  if (authToken) return authToken;
  const { user, pass } = creds();
  const body = `Email=${encodeURIComponent(user)}&Passwd=${encodeURIComponent(pass)}`;
  const res = await fetch(`${root()}/accounts/ClientLogin`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const text = await res.text();
  if (!res.ok) { const e = new Error(`ClientLogin failed (${res.status})`); e.statusCode = res.status === 401 ? 401 : 502; e.code = 'freshrss_auth'; throw e; }
  const m = text.match(/Auth=(.+)/);
  if (!m) { const e = new Error('ClientLogin returned no Auth token'); e.statusCode = 502; e.code = 'freshrss_auth'; throw e; }
  authToken = m[1].trim();
  return authToken;
}
async function authHeaders() {
  return { Authorization: `GoogleLogin auth=${await login()}` };
}
async function getWriteToken() {
  if (writeToken) return writeToken;
  const res = await fetch(`${root()}/reader/api/0/token`, { headers: await authHeaders() });
  const text = await res.text();
  if (!res.ok) { const e = new Error(`token failed (${res.status})`); e.statusCode = res.status; e.code = 'freshrss_error'; throw e; }
  writeToken = text.trim();
  return writeToken;
}

async function apiGet(path) {
  const res = await fetch(`${root()}/reader/api/0/${path}`, { headers: await authHeaders() });
  const text = await res.text();
  if (!res.ok) { const e = new Error(text.slice(0, 200) || `FreshRSS ${res.status}`); e.statusCode = res.status; e.code = 'freshrss_error'; throw e; }
  try { return JSON.parse(text); } catch (_e) { return { raw: text }; }
}
async function apiPost(path, params) {
  const T = await getWriteToken();
  const body = new URLSearchParams();
  body.set('T', T);
  for (const [k, vals] of Object.entries(params)) {
    for (const v of (Array.isArray(vals) ? vals : [vals])) if (v !== undefined && v !== null) body.append(k, v);
  }
  const res = await fetch(`${root()}/reader/api/0/${path}`, { method: 'POST', headers: { ...(await authHeaders()), 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  const text = await res.text();
  if (!res.ok) { const e = new Error(text.slice(0, 200) || `FreshRSS ${res.status}`); e.statusCode = res.status; e.code = 'freshrss_error'; throw e; }
  try { return JSON.parse(text); } catch (_e) { return { result: text.trim() }; }
}

const READ = 'user/-/state/com.google/read';
const STARRED = 'user/-/state/com.google/starred';
const READING_LIST = 'user/-/state/com.google/reading-list';

const tools = [
  {
    name: 'freshrss.authenticate',
    description: 'Log in (ClientLogin) and return the auth token (cached for the session).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: async () => ({ authenticated: true, token: await login() }),
  },
  {
    name: 'freshrss.listSubscriptions',
    description: 'List all feed subscriptions.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => apiGet('subscription/list?output=json'),
  },
  {
    name: 'freshrss.getUnreadCount',
    description: 'Get unread counts per feed/label and the global total.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => apiGet('unread-count?output=json'),
  },
  {
    name: 'freshrss.listTags',
    description: 'List tags/labels (categories + labels).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => apiGet('tag/list?output=json'),
  },
  {
    name: 'freshrss.getStreamContents',
    description: 'Get article contents for a stream. streamId defaults to the reading-list; set unreadOnly to exclude read items. n = max items.',
    input_schema: { type: 'object', properties: { streamId: { type: 'string', description: 'e.g. feed/338, user/-/label/Tech, or a special stream' }, n: { type: 'integer' }, unreadOnly: { type: 'boolean' }, continuation: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => {
      const stream = p.streamId || READING_LIST;
      const q = new URLSearchParams({ output: 'json', n: String(p.n || 20) });
      if (p.unreadOnly) q.set('xt', READ);
      if (p.continuation) q.set('c', p.continuation);
      return apiGet(`stream/contents/${stream}?${q}`);
    },
  },
  {
    name: 'freshrss.getStarred',
    description: 'Get starred article contents.',
    input_schema: { type: 'object', properties: { n: { type: 'integer' }, continuation: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => { const q = new URLSearchParams({ output: 'json', n: String(p.n || 20) }); if (p.continuation) q.set('c', p.continuation); return apiGet(`stream/contents/${STARRED}?${q}`); },
  },
  {
    name: 'freshrss.subscribeFeed',
    description: 'Subscribe to a feed by URL (optionally set a title and category).',
    input_schema: { type: 'object', required: ['feedUrl'], properties: { feedUrl: { type: 'string' }, title: { type: 'string' }, category: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => { const params = { ac: 'subscribe', s: `feed/${p.feedUrl}` }; if (p.title) params.t = p.title; if (p.category) params.a = `user/-/label/${p.category}`; return apiPost('subscription/edit', params); },
  },
  {
    name: 'freshrss.unsubscribeFeed',
    description: 'Unsubscribe from a feed by numeric feed id (e.g. "338" or "feed/338").',
    input_schema: { type: 'object', required: ['feedId'], properties: { feedId: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => apiPost('subscription/edit', { ac: 'unsubscribe', s: p.feedId.startsWith('feed/') ? p.feedId : `feed/${p.feedId}` }),
  },
  {
    name: 'freshrss.renameFeed',
    description: 'Rename a feed subscription.',
    input_schema: { type: 'object', required: ['feedId', 'title'], properties: { feedId: { type: 'string' }, title: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => apiPost('subscription/edit', { ac: 'edit', s: p.feedId.startsWith('feed/') ? p.feedId : `feed/${p.feedId}`, t: p.title }),
  },
  {
    name: 'freshrss.markRead',
    description: 'Mark one or more articles read (or unread with unread=true). itemIds: string or array.',
    input_schema: { type: 'object', required: ['itemIds'], properties: { itemIds: { type: 'array', description: 'article ids (decimal or tag form)' }, unread: { type: 'boolean' } } },
    required_scope: 'write',
    handler: (p) => { const i = Array.isArray(p.itemIds) ? p.itemIds : [p.itemIds]; return apiPost('edit-tag', p.unread ? { i, r: READ } : { i, a: READ }); },
  },
  {
    name: 'freshrss.starArticle',
    description: 'Star one or more articles (or unstar with unstar=true).',
    input_schema: { type: 'object', required: ['itemIds'], properties: { itemIds: { type: 'array' }, unstar: { type: 'boolean' } } },
    required_scope: 'write',
    handler: (p) => { const i = Array.isArray(p.itemIds) ? p.itemIds : [p.itemIds]; return apiPost('edit-tag', p.unstar ? { i, r: STARRED } : { i, a: STARRED }); },
  },
  {
    name: 'freshrss.markAllRead',
    description: 'Mark an entire stream as read (feed/label/reading-list).',
    input_schema: { type: 'object', required: ['streamId'], properties: { streamId: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => apiPost('mark-all-as-read', { s: p.streamId, ts: '0' }),
  },
  {
    name: 'freshrss.editTag',
    description: 'Add or remove a label on articles. label e.g. "MyLabel" (mapped to user/-/label/MyLabel).',
    input_schema: { type: 'object', required: ['itemIds', 'label'], properties: { itemIds: { type: 'array' }, label: { type: 'string' }, remove: { type: 'boolean' } } },
    required_scope: 'write',
    handler: (p) => { const i = Array.isArray(p.itemIds) ? p.itemIds : [p.itemIds]; const tag = `user/-/label/${p.label}`; return apiPost('edit-tag', p.remove ? { i, r: tag } : { i, a: tag }); },
  },
];

function loadPro() {
  try {
    const Pro = require('freshrss-ai-connect-pro');
    return typeof Pro === 'function' ? Pro({ apiGet, apiPost }) : (Array.isArray(Pro) ? Pro : []);
  } catch (_e) { return []; }
}

function buildManifest(all) {
  return {
    protocol: 'servio/1.0',
    plugin: { slug: 'freshrss-ai-connect', name: 'FreshRSS AI Connect', version: require('../package.json').version },
    tools: all.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, required_scope: t.required_scope })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const all = [...tools, ...loadPro()];
  const byName = Object.fromEntries(all.map((t) => [t.name, t]));
  app.get('/api/aiconnect-manifest', (req, res) => res.json(buildManifest(all)));
  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const t = byName[req.params.name];
    if (!t) return res.status(404).json({ success: false, code: 'not_found', error: 'Tool not found' });
    try { res.json({ success: true, data: await t.handler(req.body || {}) }); }
    catch (err) { res.status(err.statusCode || 500).json({ success: false, code: err.code || 'error', error: err.message }); }
  });
  app.get('/health', (req, res) => res.json({ ok: true, tools: all.length }));
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3184);
  createApp().listen(port, '0.0.0.0', () => console.log(`FreshRSS AI Connect on ${port}`));
}

module.exports = { createApp, apiGet, apiPost, tools };
