#!/usr/bin/env node

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

// --- Configuration ---
const CONFIG_PATH = path.join(__dirname, 'config.json');
let config = { port: 4080, target: 'https://api.anthropic.com', layers: [] };

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    config = { ...config, ...parsed };
  } catch (e) {
    log(`No config.json found, using defaults`);
  }
}

const SEQUENCE_PATH = path.join(os.homedir(), '.claude-switch-backup/sequence.json');
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_RATE_LIMIT_MS = 60_000;

// --- Stats ---
const stats = { totalProxied: 0, totalRetries: 0, started: new Date().toISOString() };

// --- Account State ---
const accounts = new Map();
let accountOrder = [];

// --- Layer chain ---
// Resolved at startup: array of { protocol, hostname, port, isHttps }
// Final entry is always the target (api.anthropic.com)
let resolvedChain = [];

function resolveChain() {
  resolvedChain = [];

  // Add layers in order
  for (const layer of config.layers) {
    if (!layer.enabled) continue;
    const url = new URL(layer.url);
    resolvedChain.push({
      name: layer.name || url.hostname,
      hostname: url.hostname,
      port: url.port ? parseInt(url.port) : (url.protocol === 'https:' ? 443 : 80),
      isHttps: url.protocol === 'https:',
    });
  }

  // Final target
  const target = new URL(config.target);
  resolvedChain.push({
    name: 'target',
    hostname: target.hostname,
    port: target.port ? parseInt(target.port) : (target.protocol === 'https:' ? 443 : 80),
    isHttps: target.protocol === 'https:',
  });
}

// --- Logging ---
function log(msg) {
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`[${ts}] ${msg}`);
}

// --- Account Manager ---

function loadSequence() {
  const raw = fs.readFileSync(SEQUENCE_PATH, 'utf8');
  const data = JSON.parse(raw);
  accountOrder = data.sequence;

  for (const num of data.sequence) {
    const info = data.accounts[String(num)];
    accounts.set(num, {
      num,
      email: info.email,
      uuid: info.uuid,
      accessToken: null,
      refreshToken: null,
      expiresAt: 0,
      rateLimitedUntil: null,
    });
  }
}

function fetchKeychainCredentials(num, email) {
  const service = `Claude Code-Account-${num}-${email}`;
  const raw = execSync(`security find-generic-password -s "${service}" -w`, {
    encoding: 'utf8',
    timeout: 5000,
  });
  return JSON.parse(raw);
}

function loadAccountTokens() {
  for (const [num, acct] of accounts) {
    try {
      const creds = fetchKeychainCredentials(num, acct.email);
      const oauth = creds.claudeAiOauth;
      acct.accessToken = oauth.accessToken;
      acct.refreshToken = oauth.refreshToken;
      acct.expiresAt = oauth.expiresAt;
      log(`Loaded account ${num}: ${acct.email} (expires ${new Date(acct.expiresAt).toISOString()})`);
    } catch (e) {
      log(`WARNING: Failed to load credentials for account ${num} (${acct.email}): ${e.message}`);
    }
  }
}

function writeKeychainCredentials(num, email, credsJson) {
  const service = `Claude Code-Account-${num}-${email}`;
  const escaped = credsJson.replace(/'/g, "'\\''");
  execSync(`security add-generic-password -U -s "${service}" -a "${process.env.USER}" -w '${escaped}'`, {
    timeout: 5000,
  });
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
    };

    const req = https.request(options, (res) => {
      let data = '';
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
            const fullCreds = JSON.parse(fetchKeychainRaw(acct.num, acct.email));
            fullCreds.claudeAiOauth.accessToken = acct.accessToken;
            fullCreds.claudeAiOauth.expiresAt = acct.expiresAt;
            if (parsed.refresh_token) {
              fullCreds.claudeAiOauth.refreshToken = acct.refreshToken;
            }
            writeKeychainCredentials(acct.num, acct.email, JSON.stringify(fullCreds));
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

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function fetchKeychainRaw(num, email) {
  const service = `Claude Code-Account-${num}-${email}`;
  return execSync(`security find-generic-password -s "${service}" -w`, {
    encoding: 'utf8',
    timeout: 5000,
  });
}

async function ensureValidToken(acct) {
  if (!acct.accessToken) return false;
  if (acct.expiresAt > Date.now() + TOKEN_REFRESH_BUFFER_MS) return true;

  if (!acct.refreshToken) return false;
  try {
    await refreshToken(acct);
    return true;
  } catch (e) {
    log(`Token refresh failed for account ${acct.num}: ${e.message}`);
    return false;
  }
}

function isAvailable(acct) {
  if (!acct.accessToken) return false;
  if (acct.rateLimitedUntil && Date.now() < acct.rateLimitedUntil) return false;
  return true;
}

async function selectAccount(excludeNums = []) {
  for (const num of accountOrder) {
    if (excludeNums.includes(num)) continue;
    const acct = accounts.get(num);
    if (!acct) continue;

    if (acct.rateLimitedUntil && Date.now() >= acct.rateLimitedUntil) {
      acct.rateLimitedUntil = null;
    }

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

function parseRateLimitReset(headers) {
  const retryAfter = headers['retry-after'];
  if (retryAfter) {
    const secs = parseInt(retryAfter, 10);
    if (!isNaN(secs)) return Date.now() + secs * 1000;
  }

  const xReset = headers['x-ratelimit-reset'];
  if (xReset) {
    const epoch = Number(xReset);
    if (!isNaN(epoch)) {
      return epoch < 2e10 ? epoch * 1000 : epoch;
    }
    const date = new Date(xReset);
    if (!isNaN(date.getTime())) return date.getTime();
  }

  return Date.now() + DEFAULT_RATE_LIMIT_MS;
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

function makeUpstreamRequest(hop, method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    // Set host to the final target so upstream APIs see the right Host header
    // But for intermediate layers, set host to the layer's hostname
    const finalTarget = resolvedChain[resolvedChain.length - 1];
    if (hop === finalTarget) {
      reqHeaders['host'] = finalTarget.hostname;
    } else {
      reqHeaders['host'] = hop.hostname;
    }

    const options = {
      hostname: hop.hostname,
      port: hop.port,
      path: url,
      method,
      headers: reqHeaders,
    };

    const transport = hop.isHttps ? https : http;
    const req = transport.request(options, (res) => resolve(res));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// --- Proxy Logic ---

function proxyRequest(body, method, url, incomingHeaders, clientRes, triedNums = []) {
  selectAccount(triedNums).then(async (acct) => {
    if (!acct) {
      clientRes.writeHead(429, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify({
        error: 'All accounts rate-limited',
        accounts: accountOrder.map((num) => {
          const a = accounts.get(num);
          return {
            num,
            email: a?.email,
            rateLimitedUntil: a?.rateLimitedUntil ? new Date(a.rateLimitedUntil).toISOString() : null,
          };
        }),
      }));
      return;
    }

    // Build headers — replace auth with current account's token
    const headers = { ...incomingHeaders };
    delete headers['host'];
    headers['authorization'] = `Bearer ${acct.accessToken}`;

    // Send through the layer chain
    // Each layer is a proxy that forwards to the next; we send to the first hop
    const firstHop = resolvedChain[0];

    try {
      const proxyRes = await makeUpstreamRequest(firstHop, method, url, headers, body);

      if (proxyRes.statusCode === 429) {
        proxyRes.resume();

        const resetTime = parseRateLimitReset(proxyRes.headers);
        markRateLimited(acct, resetTime);
        stats.totalRetries++;

        const nextTriedNums = [...triedNums, acct.num];
        log(`429 on account ${acct.num} (${acct.email}), trying next...`);

        proxyRequest(body, method, url, incomingHeaders, clientRes, nextTriedNums);
        return;
      }

      // Forward response (streaming/SSE works via pipe)
      clientRes.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(clientRes);
    } catch (err) {
      log(`Upstream error on account ${acct.num}: ${err.message}`);
      clientRes.writeHead(502, { 'Content-Type': 'application/json' });
      clientRes.end(JSON.stringify({ error: 'Upstream request failed', detail: err.message }));
    }
  });
}

// --- Status Endpoint ---

function statusEndpoint(res) {
  const accountStatus = accountOrder.map((num) => {
    const acct = accounts.get(num);
    if (!acct) return { num, error: 'not found' };

    const rateLimitedUntil = acct.rateLimitedUntil && Date.now() < acct.rateLimitedUntil
      ? new Date(acct.rateLimitedUntil).toISOString()
      : null;

    return {
      num,
      email: acct.email,
      available: isAvailable(acct) && !rateLimitedUntil,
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
  const body = await collectBody(req);

  log(`→ ${req.method} ${req.url} (${body.length} bytes)`);
  proxyRequest(body, req.method, req.url, req.headers, res);
}

// --- Startup ---

function main() {
  loadConfig();

  const port = process.env.PORT || config.port;

  log('Loading accounts from sequence.json...');
  loadSequence();
  loadAccountTokens();

  resolveChain();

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

  const server = http.createServer(handleRequest);
  server.listen(port, '127.0.0.1', () => {
    log(`Proxy listening on http://127.0.0.1:${port}`);
    log(`Status: curl http://127.0.0.1:${port}/`);
  });

  // Reload on SIGHUP
  process.on('SIGHUP', () => {
    log('SIGHUP received, reloading...');
    loadConfig();
    loadSequence();
    loadAccountTokens();
    resolveChain();
  });
}

main();
