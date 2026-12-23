'use strict';
/**
 * FreshRSS AI Connect — Servio sidecar for FreshRSS (self-hosted RSS reader), over its Google Reader compatible API.
 *
 * 2.0.0 is a rewrite (Deep Research round 445, 2026-12-24). 1.x had no inbound auth (anyone who reached the port could subscribe / unsubscribe feeds, mark everything read,
 * rename feeds — and its `authenticate` tool returned the FreshRSS login token to the caller), listened on 0.0.0.0 and shipped 7 write tools in the free package. Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/freshrssApi.js — typed paths, final URL re-checked, read routes only, timeouts, size caps, login token kept in memory and never returned;
 *   - core = 17 READ tools (src/tools.js); FreshRSS's own per-user ownership decides what the API password may read. Write / admin tools: freshrss-ai-connect-pro.
 * Run: FRESHRSS_URL=… FRESHRSS_USER=… FRESHRSS_API_PASSWORD=… SERVIO_PUBLIC_URL=https://… SERVIO_USERS_FILE=… node src/index.js   (listens on 127.0.0.1:${PORT:-3350})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/freshrssApi');
const { tools } = require('./tools');

const PORT = 3350;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const list = tools(api);
  const servio = createServio({
    slug: 'freshrss-ai-connect',
    name: 'FreshRSS AI Connect',
    version: require('../package.json').version,
    description: 'FreshRSS RSS reader (feeds, categories, labels, entries, search, unread / starred, counters) as read-only Servio tools',
    tools: list,
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'FreshRSS AI Connect' });
}

module.exports = { createApp };
