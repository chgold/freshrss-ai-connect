'use strict';
/**
 * FreshRSS upstream client — the Google Reader compatible API of FreshRSS (/api/greader.php) with ONE operator credential: the API password of a dedicated plain (non-admin)
 * user (FreshRSS > Profile > API management). The client logs in (ClientLogin) and keeps the short token in memory only; FreshRSS decides what that user may read: only its
 * own subscriptions, categories, labels and entries.
 *
 * ENV (operator only — never taken from a tool call):
 *   FRESHRSS_URL           base URL of FreshRSS, e.g. http://127.0.0.1:8080 (FRESHRSS_BASE_URL accepted for 1.x configs)
 *   FRESHRSS_USER          user name of the service account (a plain user, not an admin)
 *   FRESHRSS_API_PASSWORD  its API password (not the login password)
 *
 * Only three upstream calls exist: ClientLogin (POST, login), GET of read-only API routes, and POST stream/items/contents (a read: it fetches items by id). Every path is built
 * from typed segments by path(); the final URL is re-parsed and refused unless its path is byte-identical to the one built. Redirects are never followed; answers are capped in
 * bytes. The login token and the write token (/token) are never returned or logged; feed URLs are returned without credentials and with secret-looking query values masked.
 * Never called: /subscription/export (feed URLs may carry credentials), /subscription/quickadd and edit (write), /token, edit-tag, mark-all-as-read, rename / disable-tag.
 */
const fetch = require('node-fetch');

const TIMEOUT_MS = 20000;
const MAX_BYTES = 4 * 1024 * 1024;
const PREFIX = '/api/greader.php';

function fail(message, code, statusCode) { return Object.assign(new Error(message), { code, statusCode }); }
const bad = (m) => fail(m, 'validation_error', 422);

const v = {
  id(val, k = 'id') {
    const n = typeof val === 'string' && /^\d{1,10}$/.test(val) ? Number(val) : val;
    if (!Number.isInteger(n) || n < 1 || n > 2147483647) throw bad(`${k} must be a positive integer`);
    return n;
  },
  /** An entry id: decimal digits (what the tools return) or the long Google form tag:google.com,2005:reader/item/<16 hex>. Returned as the decimal string. */
  entryId(val, k = 'entry_id') {
    if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) return String(val);
    if (typeof val === 'string') {
      if (/^[1-9]\d{0,18}$/.test(val)) return val;
      const m = /^tag:google\.com,2005:reader\/item\/([0-9a-f]{16})$/.exec(val);
      if (m) return BigInt('0x' + m[1]).toString();
    }
    throw bad(`${k} must be an entry id (digits)`);
  },
  text(val, k, max = 200) {
    if (typeof val !== 'string' || val.length < 1 || val.length > max) throw bad(`${k} must be a string of 1 to ${max} characters`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`); // eslint-disable-line no-control-regex
    return val;
  },
  label(val, k = 'category') { const t = v.text(val, k, 100); if (/[\/\\]/.test(t)) throw bad(`${k} must not contain / or \\`); return t; },
  oneOf(val, k, list) { if (!list.includes(val)) throw bad(`${k} must be one of: ${list.join(', ')}`); return val; },
  int(val, k, min, max) { const n = typeof val === 'string' && /^-?\d{1,12}$/.test(val) ? Number(val) : val; if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`); return n; },
};

/** Typed path: strings are constants of ours, {int} positive integers, {seg} one URL-encoded segment (a category name). */
function path(...parts) {
  const out = [];
  for (const p of parts) {
    if (typeof p === 'string') { out.push(p); continue; }
    if (p && Number.isInteger(p.int)) { out.push(String(p.int)); continue; }
    if (p && typeof p.seg === 'string' && p.seg) { out.push(encodeURIComponent(p.seg)); continue; }
    throw fail('invalid path part', 'internal_error', 500);
  }
  return '/' + out.join('/');
}
const int = (n) => ({ int: n });
const seg = (s) => ({ seg: s });

function config(env = process.env) {
  const base = String(env.FRESHRSS_URL || env.FRESHRSS_BASE_URL || '').replace(/\/+$/, '').replace(/\/api\/greader\.php$/, '');
  return { base, user: env.FRESHRSS_USER || '', pass: env.FRESHRSS_API_PASSWORD || '' };
}
function qs(params) {
  const q = new URLSearchParams();
  for (const [k, val] of Object.entries(params || {})) {
    if (val === undefined || val === null || val === '') continue;
    if (Array.isArray(val)) { for (const x of val) q.append(k, String(x)); continue; }
    q.set(k, String(val));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

function safeUrl(u) {
  if (typeof u !== 'string' || !u) return u || null;
  try {
    const x = new URL(u); x.username = ''; x.password = '';
    for (const k of [...x.searchParams.keys()]) if (/token|key|secret|pass|auth|sig|session|code|apikey|api_key|hash/i.test(k)) x.searchParams.set(k, '***');
    return x.toString();
  } catch (_e) { return null; }
}
function text(html, max) {
  if (typeof html !== 'string') return '';
  const t = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  return max && t.length > max ? t.slice(0, max) + ' ...[truncated]' : t;
}
const decId = (longId) => { const m = /reader\/item\/([0-9a-f]{16})$/.exec(String(longId || '')); return m ? BigInt('0x' + m[1]).toString() : String(longId || ''); };

const cleanFeed = (s) => ({
  id: s.id, title: s.title, feed_url: safeUrl(s.url), site_url: safeUrl(s.htmlUrl),
  categories: (s.categories || []).map((c) => ({ id: c.id, name: c.label })), priority: s['frss:priority'] || null,
});
const cleanEntry = (it, { content = false, max = 20000 } = {}) => {
  const cats = Array.isArray(it.categories) ? it.categories : [];
  const o = {
    id: decId(it.id), feed_id: it.origin ? it.origin.streamId : null, feed_title: it.origin ? it.origin.title : null, title: it.title || null, author: it.author || null,
    url: safeUrl((it.canonical && it.canonical[0] && it.canonical[0].href) || (it.alternate && it.alternate[0] && it.alternate[0].href) || ''),
    published: it.published ? new Date(it.published * 1000).toISOString() : null, read: cats.includes('user/-/state/com.google/read'), starred: cats.includes('user/-/state/com.google/starred'),
    labels: cats.filter((c) => c.startsWith('user/-/label/')).map((c) => c.slice('user/-/label/'.length)),
    enclosures: Array.isArray(it.enclosure) ? it.enclosure.map((e) => ({ url: safeUrl(e.href), type: e.type || null, length: e.length || null })) : [],
  };
  const html = it.summary && it.summary.content; if (content) o.content_text = text(html, max); else o.summary = text(html, 300);
  return o;
};

function createClient(env = process.env) {
  let tokenCache = null;
  function target(apiPath, query) {
    const c = config(env);
    if (!c.base) throw fail('FRESHRSS_URL is not configured', 'config_error', 500);
    if (typeof apiPath !== 'string' || !apiPath.startsWith('/') || apiPath.startsWith('//')) throw fail('invalid upstream path', 'internal_error', 500);
    const baseUrl = new URL(c.base);
    const expected = baseUrl.pathname.replace(/\/+$/, '') + PREFIX + apiPath;
    const url = `${c.base}${PREFIX}${apiPath}${qs(query)}`;
    const parsed = new URL(url);
    if (parsed.pathname !== expected || parsed.origin !== baseUrl.origin) throw bad('refused: the request path would leave the intended API endpoint');
    return { c, url };
  }
  async function send(method, apiPath, { query, form, maxBytes = MAX_BYTES, headers = {} } = {}) {
    const { c, url } = target(apiPath, query);
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(url, { method, redirect: 'manual', signal: ctl.signal, headers: { ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...headers }, body: form ? new URLSearchParams(form).toString() : undefined });
    } catch (e) { clearTimeout(timer); throw fail(`FreshRSS is not reachable: ${e.name === 'AbortError' ? 'timeout' : e.message}`, 'upstream_unreachable', 502); }
    if ([301, 302, 303, 307, 308].includes(res.status)) { clearTimeout(timer); throw fail(`FreshRSS answered a redirect (${res.status})`, 'freshrss_error', 502); }
    try {
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => { if (over) return; if (n + d.length > maxBytes) { over = true; res.body.destroy(); reject(fail(`FreshRSS answer is larger than ${maxBytes} bytes`, 'too_large', 413)); return; } n += d.length; chunks.push(d); });
        res.body.on('end', resolve); res.body.on('close', resolve); res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      return { res, buf: Buffer.concat(chunks), c };
    } catch (e) { if (e.code === 'too_large') throw e; throw fail(`FreshRSS answer could not be read: ${e.message}`, 'freshrss_error', 502); } finally { clearTimeout(timer); }
  }
  async function login(force) {
    if (tokenCache && !force) return tokenCache;
    const c = config(env);
    if (!c.user || !c.pass) throw fail('FRESHRSS_USER / FRESHRSS_API_PASSWORD are not configured', 'config_error', 500);
    const { res, buf } = await send('POST', path('accounts', 'ClientLogin'), { form: { Email: c.user, Passwd: c.pass }, maxBytes: 4096 });
    const m = /^Auth=(\S+)$/m.exec(buf.toString('utf8'));
    if (!res.ok || !m) throw fail('FreshRSS refused the login (check FRESHRSS_USER / FRESHRSS_API_PASSWORD and that the API is enabled)', 'upstream_auth_error', 502);
    tokenCache = m[1]; return tokenCache;
  }
  function upstreamError(res) {
    if (res.status === 401) return fail('FreshRSS refused the service account (401)', 'upstream_auth_error', 502);
    if (res.status === 403) return fail('The service account is not allowed to do this (403)', 'forbidden', 403);
    if (res.status === 404) return fail('Not found, or not visible to the service account', 'not_found', 404);
    if (res.status === 400) return fail('FreshRSS refused the request (400)', 'freshrss_error', 422);
    return fail(`FreshRSS answered HTTP ${res.status}`, 'freshrss_error', 502);
  }
  async function authed(method, apiPath, opts) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const tok = await login(attempt > 0);
      const r = await send(method, apiPath, { ...opts, headers: { Authorization: `GoogleLogin auth=${tok}`, Accept: 'application/json' } });
      if (r.res.status === 401 && attempt === 0) { tokenCache = null; continue; }
      if (!r.res.ok) throw upstreamError(r.res);
      return r;
    }
    throw fail('FreshRSS refused the service account (401)', 'upstream_auth_error', 502);
  }
  /** GET a read route; output=json is always asked. */
  async function getJson(apiPath, query) {
    const { buf } = await authed('GET', apiPath, { query: { output: 'json', ...(query || {}) }, maxBytes: 3 * 1024 * 1024 });
    try { return JSON.parse(buf.toString('utf8')); } catch (_e) { throw fail('FreshRSS answered a non-JSON body', 'freshrss_error', 502); }
  }
  /** Fetch entries by id (a POST, but read-only). ids = decimal strings. */
  async function itemsByIds(ids) {
    if (!ids.length) return { items: [] };
    const { buf } = await authed('POST', path('reader', 'api', '0', 'stream', 'items', 'contents'), { form: { output: 'json', i: ids }, maxBytes: 3 * 1024 * 1024 });
    try { return JSON.parse(buf.toString('utf8')); } catch (_e) { throw fail('FreshRSS answered a non-JSON body', 'freshrss_error', 502); }
  }
  return { getJson, itemsByIds, login: () => login(false), cfg: () => config(env) };
}

module.exports = { createClient, path, int, seg, v, fail, bad, qs, config, safeUrl, text, decId, cleanFeed, cleanEntry };
