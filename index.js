#!/usr/bin/env node

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { pipeline } = require('stream');
const { execFileSync } = require('child_process');

// --- Configuration ---
const CONFIG_PATH = path.join(__dirname, 'config.json');
const DEFAULT_CONFIG = { port: 4080, target: 'https://api.anthropic.com', layers: [] };
let config = DEFAULT_CONFIG;

function readConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    log(`No config.json found, using defaults`);
    return DEFAULT_CONFIG;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`config.json is not valid JSON: ${e.message}`);
  }
  const merged = { ...DEFAULT_CONFIG, ...parsed };
  if (!Array.isArray(merged.layers)) throw new Error('config.json: "layers" must be an array');
  return merged;
}

const SEQUENCE_PATH = path.join(os.homedir(), '.claude-switch-backup/sequence.json');
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const TOKEN_REFRESH_TIMEOUT_MS = 10_000;
const DEFAULT_RATE_LIMIT_MS = 60_000;

// Headers that describe a single connection and must not be forwarded (RFC 9110, 7.6.1)
const HOP_BY_HOP_HEADERS = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
];

// --- Stats ---
const stats = { totalProxied: 0, totalRetries: 0, started: new Date().toISOString() };

// --- Account State ---
let accounts = new Map();
let accountOrder = [];

// --- Layer chain ---
// Resolved on load: array of { name, hostname, port, isHttps, basePath }
// Final entry is always the target (api.anthropic.com)
let resolvedChain = [];

function resolveHop(name, rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`config.json: invalid URL for ${name || 'layer'}: ${rawUrl}`);
  }
  const isHttps = url.protocol === 'https:';
  return {
    name: name || url.hostname,
    hostname: url.hostname,
    port: url.port ? parseInt(url.port, 10) : (isHttps ? 443 : 80),
    isHttps,
    basePath: url.pathname.replace(/\/+$/, ''),
  };
}

function resolveChain({ layers, target }) {
  return [
    ...layers.filter((layer) => layer.enabled).map((layer) => resolveHop(layer.name, layer.url)),
    resolveHop('target', target),
  ];
}

// --- Logging ---
function log(msg) {
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`[${ts}] ${msg}`);
}

// --- Account Manager ---

function readSequence() {
  let raw;
  try {
    raw = fs.readFileSync(SEQUENCE_PATH, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    throw new Error(`No accounts found at ${SEQUENCE_PATH}. Add one with "ccs add".`);
  }

  try {
    const data = JSON.parse(raw);
    return data.sequence.map((num) => {
      const { email, uuid } = data.accounts[String(num)];
      return { num, email, uuid };
    });
  } catch (e) {
    throw new Error(`Cannot read accounts from ${SEQUENCE_PATH}: ${e.message}`);
  }
}

// Reads all state from disk before replacing any of it, so a failed reload
// leaves the running proxy untouched.
function loadState() {
  const nextConfig = readConfig();
  const nextChain = resolveChain(nextConfig);
  const sequence = readSequence();

  const nextAccounts = new Map();
  for (const { num, email, uuid } of sequence) {
    // Keep the existing object: it holds the rate limit and any refresh in progress
    const known = accounts.get(num);
    nextAccounts.set(num, known?.email === email ? known : {
      num,
      email,
      uuid,
      accessToken: null,
      refreshToken: null,
      expiresAt: 0,
      rateLimitedUntil: null,
      refreshing: null,
    });
  }

  config = nextConfig;
  resolvedChain = nextChain;
  accounts = nextAccounts;
  accountOrder = sequence.map(({ num }) => num);
  loadAccountTokens();
}

function keychainService(num, email) {
  return `Claude Code-Account-${num}-${email}`;
}

function runSecurity(args) {
  try {
    return execFileSync('security', args, { encoding: 'utf8', timeout: 5000 });
  } catch (e) {
    // The original message repeats the arguments, which can include tokens
    throw new Error(`"security ${args[0]}" failed (${e.status ?? e.code})`);
  }
}

function readKeychainCredentials(num, email) {
  return JSON.parse(runSecurity(['find-generic-password', '-s', keychainService(num, email), '-w']));
}

function writeKeychainCredentials(num, email, credentials) {
  const user = process.env.USER || os.userInfo().username;
  runSecurity([
    'add-generic-password', '-U', '-s', keychainService(num, email), '-a', user, '-w', JSON.stringify(credentials),
  ]);
}

function loadAccountTokens() {
  for (const [num, acct] of accounts) {
    try {
      const oauth = readKeychainCredentials(num, acct.email).claudeAiOauth;
      acct.accessToken = oauth.accessToken;
      acct.refreshToken = oauth.refreshToken;
      acct.expiresAt = oauth.expiresAt;
      log(`Loaded account ${num}: ${acct.email} (expires ${new Date(acct.expiresAt).toISOString()})`);
    } catch (e) {
      log(`WARNING: Failed to load credentials for account ${num} (${acct.email}): ${e.message}`);
    }
  }
}

function refreshToken(acct) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: acct.refreshToken,
      client_id: CLIENT_ID,
    });

    const url = new URL(OAUTH_TOKEN_URL);
    const options = {
      hostname: url.hostname,
      port: 443,
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: TOKEN_REFRESH_TIMEOUT_MS,
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('error', reject);
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`Token refresh failed: ${res.statusCode} ${data}`));
        }
        try {
          const parsed = JSON.parse(data);
          acct.accessToken = parsed.access_token;
          acct.expiresAt = Date.now() + (parsed.expires_in || 3600) * 1000;
          if (parsed.refresh_token) {
            acct.refreshToken = parsed.refresh_token;
          }

          // Write back to keychain
          try {
            const fullCreds = readKeychainCredentials(acct.num, acct.email);
            fullCreds.claudeAiOauth.accessToken = acct.accessToken;
            fullCreds.claudeAiOauth.expiresAt = acct.expiresAt;
            if (parsed.refresh_token) {
              fullCreds.claudeAiOauth.refreshToken = acct.refreshToken;
            }
            writeKeychainCredentials(acct.num, acct.email, fullCreds);
          } catch (e) {
            log(`WARNING: Failed to write back credentials for account ${acct.num}: ${e.message}`);
          }

          log(`Refreshed token for account ${acct.num} (${acct.email}), expires ${new Date(acct.expiresAt).toISOString()}`);
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });

    req.on('timeout', () => req.destroy(new Error('Token refresh timed out')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function ensureValidToken(acct) {
  if (!acct.accessToken) return false;
  if (acct.expiresAt > Date.now() + TOKEN_REFRESH_BUFFER_MS) return true;

  if (acct.refreshToken) {
    try {
      // Refresh tokens are single-use, so concurrent requests share one refresh
      acct.refreshing ??= refreshToken(acct).finally(() => (acct.refreshing = null));
      await acct.refreshing;
      return true;
    } catch (e) {
      log(`Token refresh failed for account ${acct.num}: ${e.message}`);
    }
  }
  return acct.expiresAt > Date.now();
}

function isRateLimited(acct) {
  return !!acct.rateLimitedUntil && Date.now() < acct.rateLimitedUntil;
}

function isAvailable(acct) {
  if (!acct.accessToken || isRateLimited(acct)) return false;
  return acct.expiresAt > Date.now() || !!acct.refreshToken;
}

async function selectAccount(excludeNums = []) {
  for (const num of accountOrder) {
    if (excludeNums.includes(num)) continue;
    const acct = accounts.get(num);
    if (!acct) continue;

    if (!isAvailable(acct)) continue;
    if (await ensureValidToken(acct)) return acct;
  }
  return null;
}

function markRateLimited(acct, resetTime) {
  acct.rateLimitedUntil = resetTime;
  const secsLeft = Math.ceil((resetTime - Date.now()) / 1000);
  log(`Account ${acct.num} (${acct.email}) rate-limited for ${secsLeft}s (until ${new Date(resetTime).toISOString()})`);
}

// --- Rate Limit Header Parsing ---

function parseResetTime(headers) {
  const retryAfter = headers['retry-after'];
  if (retryAfter) {
    // Either a number of seconds or an HTTP date
    const secs = parseFloat(retryAfter);
    return isNaN(secs) ? Date.parse(retryAfter) : Date.now() + secs * 1000;
  }

  const xReset = headers['x-ratelimit-reset'];
  if (xReset) {
    const epoch = Number(xReset);
    if (isNaN(epoch)) return Date.parse(xReset);
    return epoch < 2e10 ? epoch * 1000 : epoch;
  }

  return NaN;
}

function parseRateLimitReset(headers) {
  // Falls back when the header is missing, malformed or outside the range of a Date
  const reset = new Date(parseResetTime(headers)).getTime();
  return isNaN(reset) ? Date.now() + DEFAULT_RATE_LIMIT_MS : reset;
}

// --- Body Collector ---

function collectBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// --- Upstream Request (supports layer chain) ---

function withoutHopByHopHeaders(headers) {
  const listed = (headers['connection'] || '').toLowerCase().split(',').map((name) => name.trim());
  const dropped = new Set([...HOP_BY_HOP_HEADERS, ...listed]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !dropped.has(name)));
}

function buildUpstreamHeaders(incomingHeaders, body, acct) {
  const headers = withoutHopByHopHeaders(incomingHeaders);
  delete headers['host']; // Node derives it from the hop we connect to
  delete headers['expect']; // Already answered by our own server
  delete headers['x-api-key']; // The account token replaces every client credential
  headers['authorization'] = `Bearer ${acct.accessToken}`;
  if (body.length > 0) headers['content-length'] = String(body.length);
  return headers;
}

function makeUpstreamRequest(hop, method, url, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: hop.hostname,
      port: hop.port,
      path: hop.basePath + url,
      method,
      headers,
      signal,
    };

    const transport = hop.isHttps ? https : http;
    const req = transport.request(options, resolve);
    req.on('error', reject);
    req.end(body);
  });
}

// --- Proxy Logic ---

function sendError(res, status, type, message, { headers = {}, ...extra } = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ type: 'error', error: { type, message }, ...extra }));
}

function sendNoAccountAvailable(res, attempted) {
  const list = accountOrder.map((num) => accounts.get(num));
  const resets = list.filter(isRateLimited).map((acct) => acct.rateLimitedUntil);

  if (!attempted && resets.length === 0) {
    return sendError(res, 503, 'api_error', 'ModelHop: no account has usable credentials. Check the proxy log.');
  }

  const waitMs = resets.length > 0 ? Math.min(...resets) - Date.now() : 0;
  sendError(res, 429, 'rate_limit_error', 'ModelHop: all accounts are rate-limited', {
    headers: { 'Retry-After': String(Math.max(1, Math.ceil(waitMs / 1000))) },
    accounts: list.map((acct) => ({
      num: acct.num,
      email: acct.email,
      rateLimitedUntil: isRateLimited(acct) ? new Date(acct.rateLimitedUntil).toISOString() : null,
    })),
  });
}

async function proxyRequest(body, method, url, incomingHeaders, clientRes) {
  // Stop upstream work as soon as nobody is waiting for it
  const clientGone = new AbortController();
  clientRes.once('close', () => {
    if (!clientRes.writableFinished) clientGone.abort();
  });

  const triedNums = [];
  while (!clientGone.signal.aborted) {
    const acct = await selectAccount(triedNums);
    if (clientGone.signal.aborted) return;
    if (!acct) return sendNoAccountAvailable(clientRes, triedNums.length > 0);
    if (triedNums.length > 0) stats.totalRetries++;

    // Each layer is a proxy that forwards to the next; we send to the first hop
    let proxyRes;
    try {
      const headers = buildUpstreamHeaders(incomingHeaders, body, acct);
      proxyRes = await makeUpstreamRequest(resolvedChain[0], method, url, headers, body, clientGone.signal);
    } catch (err) {
      if (clientGone.signal.aborted) return;
      log(`Upstream error on account ${acct.num}: ${err.message}`);
      return sendError(clientRes, 502, 'api_error', `ModelHop: upstream request failed: ${err.message}`);
    }

    if (proxyRes.statusCode === 429) {
      proxyRes.on('error', () => {}); // The body is discarded, so a broken one is harmless
      proxyRes.resume();
      markRateLimited(acct, parseRateLimitReset(proxyRes.headers));
      triedNums.push(acct.num);
      continue;
    }

    // Forward response (streaming/SSE works via pipeline, which also closes
    // each side when the other one breaks)
    clientRes.writeHead(proxyRes.statusCode, withoutHopByHopHeaders(proxyRes.headers));
    pipeline(proxyRes, clientRes, (err) => {
      if (err) log(`Response interrupted on account ${acct.num}: ${err.message}`);
    });
    return;
  }
}

// --- Status Endpoint ---

function statusEndpoint(res) {
  const accountStatus = accountOrder.map((num) => {
    const acct = accounts.get(num);
    if (!acct) return { num, error: 'not found' };

    const rateLimitedUntil = isRateLimited(acct) ? new Date(acct.rateLimitedUntil).toISOString() : null;

    return {
      num,
      email: acct.email,
      available: isAvailable(acct),
      rateLimitedUntil,
      tokenExpiresAt: acct.expiresAt ? new Date(acct.expiresAt).toISOString() : null,
      hasToken: !!acct.accessToken,
    };
  });

  const layerStatus = config.layers.map((l) => ({
    name: l.name,
    url: l.url,
    enabled: l.enabled,
  }));

  const chainNames = resolvedChain.map((h) => `${h.name} (${h.hostname}:${h.port})`);

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'ok',
    uptime: process.uptime(),
    started: stats.started,
    totalProxied: stats.totalProxied,
    totalRetries: stats.totalRetries,
    chain: chainNames,
    layers: layerStatus,
    accounts: accountStatus,
  }, null, 2));
}

// --- Request Handler ---

async function handleRequest(req, res) {
  if (req.method === 'GET' && req.url === '/') {
    return statusEndpoint(res);
  }

  stats.totalProxied++;
  try {
    const body = await collectBody(req);
    log(`→ ${req.method} ${req.url} (${body.length} bytes)`);
    await proxyRequest(body, req.method, req.url, req.headers, res);
  } catch (err) {
    log(`Request failed: ${err.message}`);
    if (res.headersSent || res.destroyed) return res.destroy();
    sendError(res, 500, 'api_error', `ModelHop: ${err.message}`);
  }
}

// --- Startup ---

function main() {
  log('Loading accounts from sequence.json...');
  try {
    loadState();
  } catch (e) {
    log(`ERROR: ${e.message}`);
    process.exit(1);
  }

  const port = process.env.PORT || config.port;

  log(`Loaded ${accounts.size} accounts in order: [${accountOrder.join(', ')}]`);
  for (const [num, acct] of accounts) {
    log(`  ${num}. ${acct.email} - token: ${acct.accessToken ? 'yes' : 'NO'}, expires: ${acct.expiresAt ? new Date(acct.expiresAt).toISOString() : 'N/A'}`);
  }

  if (config.layers.length > 0) {
    const enabled = config.layers.filter((l) => l.enabled);
    log(`Layers: ${enabled.length} enabled`);
    for (const l of enabled) {
      log(`  → ${l.name}: ${l.url}`);
    }
  }

  const chainNames = resolvedChain.map((h) => h.name);
  log(`Chain: ModelHop → ${chainNames.join(' → ')}`);

  let stopping = false;
  const sockets = new Set();
  const busySockets = new Set();
  const server = http.createServer((req, res) => {
    const { socket } = req;
    busySockets.add(socket);
    res.once('close', () => {
      busySockets.delete(socket);
      if (stopping) socket.end();
    });
    handleRequest(req, res);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('error', (err) => {
    log(err.code === 'EADDRINUSE' ? `ERROR: Port ${port} is already in use` : `ERROR: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    log(`Proxy listening on http://127.0.0.1:${port}`);
    log(`Status: curl http://127.0.0.1:${port}/`);
  });

  // Reload on SIGHUP
  process.on('SIGHUP', () => {
    log('SIGHUP received, reloading...');
    try {
      loadState();
      log(`Reloaded ${accounts.size} accounts, chain: ModelHop → ${resolvedChain.map((h) => h.name).join(' → ')}`);
    } catch (e) {
      log(`ERROR: Reload failed, keeping the previous state: ${e.message}`);
    }
  });

  // Finish active responses on the first signal, exit at once on the second
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (stopping) process.exit(1);
      stopping = true;
      log(`${signal} received, finishing active requests...`);
      server.close(() => process.exit(0));
      for (const socket of sockets) {
        if (!busySockets.has(socket)) socket.destroy();
      }
    });
  }
}

main();
