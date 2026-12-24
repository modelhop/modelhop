const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { test: nodeTest } = require('node:test');
const { startProxy, waitFor } = require('./harness');

const test = (name, fn) => nodeTest(name, { timeout: 10_000 }, fn);
const tokenOf = (seen) => seen.headers.authorization.replace('Bearer ', '');
const MINUTE = 60_000;

// --- Forwarding ---

test('forwards method, path and body with the first account token', async (t) => {
  const proxy = await startProxy(t);
  const res = await proxy.send({ path: '/v1/messages?beta=true', body: '{"a":"é"}', headers: { authorization: 'Bearer original' } });
  assert.equal(res.status, 200);
  assert.equal(res.body, 'ok');
  const [seen] = proxy.requests;
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/v1/messages?beta=true');
  assert.equal(seen.body, '{"a":"é"}');
  assert.equal(tokenOf(seen), 'token-1');
});

test('streams response chunks as they arrive', async (t) => {
  let finish;
  const proxy = await startProxy(t, {
    upstream: (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n');
      finish = () => res.end('data: 2\n\n');
    },
  });
  const body = await new Promise((resolve, reject) => {
    http.get({ port: proxy.port, host: '127.0.0.1', path: '/stream', agent: false }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        if (!data) finish(); // The second chunk is only sent once the first got through
        data += chunk;
      });
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
  assert.equal(body, 'data: 1\n\ndata: 2\n\n');
});

test('does not forward the client API key next to the account token', async (t) => {
  const proxy = await startProxy(t);
  await proxy.send({ headers: { 'x-api-key': 'client-key' } });
  assert.equal(proxy.requests[0].headers['x-api-key'], undefined);
});

test('sends the upstream host and port in the Host header', async (t) => {
  const proxy = await startProxy(t);
  await proxy.send();
  assert.equal(`http://${proxy.requests[0].headers.host}`, proxy.baseConfig.target);
});

test('keeps the base path of a configured URL', async (t) => {
  const proxy = await startProxy(t, { config: (port) => ({ target: `http://127.0.0.1:${port}/gateway/` }) });
  await proxy.send({ path: '/v1/messages' });
  assert.equal(proxy.requests[0].url, '/gateway/v1/messages');
});

test('sends requests to the first enabled layer', async (t) => {
  const proxy = await startProxy(t, {
    config: (port) => ({
      target: 'http://127.0.0.1:1',
      layers: [
        { name: 'off', url: 'http://127.0.0.1:2', enabled: false },
        { name: 'on', url: `http://127.0.0.1:${port}`, enabled: true },
      ],
    }),
  });
  assert.equal((await proxy.send()).status, 200);
  assert.deepEqual((await proxy.status()).chain.map((c) => c.split(' ')[0]), ['on', 'target']);
});

test('returns 502 when the upstream is unreachable', async (t) => {
  const proxy = await startProxy(t, { config: { target: 'http://127.0.0.1:1' } });
  assert.equal((await proxy.send()).status, 502);
});

// --- Interrupted connections ---

test('survives a client that disconnects while uploading', async (t) => {
  const proxy = await startProxy(t);
  const socket = net.connect(proxy.port, '127.0.0.1');
  socket.write('POST /v1/messages HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\npartial');
  await new Promise((resolve) => setTimeout(resolve, 100));
  socket.destroy();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(proxy.isRunning(), proxy.output());
  assert.equal((await proxy.send()).status, 200);
});

test('closes the client connection when the upstream dies mid-response', async (t) => {
  const proxy = await startProxy(t, {
    upstream: (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n', () => res.destroy());
    },
  });
  const res = await proxy.send();
  assert.equal(res.aborted, true);
  assert.ok(proxy.isRunning());
});

test('cancels the upstream request when the client disconnects', async (t) => {
  let upstreamClosed = false;
  const proxy = await startProxy(t, {
    upstream: (req, res) => {
      res.on('close', () => (upstreamClosed = true));
      res.writeHead(200);
      res.write('partial');
    },
  });
  const req = http.request({ port: proxy.port, host: '127.0.0.1', method: 'POST', path: '/x', agent: false }, (res) => {
    res.on('error', () => {});
    res.once('data', () => req.destroy());
  });
  req.on('error', () => {});
  req.end('{}');
  await waitFor(() => upstreamClosed, 'upstream cancellation', 2000);
});

// --- Rate limits ---

const limitFirstAccount = (headers) => (req, res) => {
  if (req.headers.authorization === 'Bearer token-1') return res.writeHead(429, headers).end('{}');
  res.end('ok');
};

test('retries a 429 with the next account and replays the body', async (t) => {
  const proxy = await startProxy(t, { upstream: limitFirstAccount({ 'retry-after': '60' }) });
  const res = await proxy.send({ body: '{"n":1}' });
  assert.equal(res.status, 200);
  assert.deepEqual(proxy.requests.map((r) => [tokenOf(r), r.body]), [['token-1', '{"n":1}'], ['token-2', '{"n":1}']]);
  const status = await proxy.status();
  assert.equal(status.totalRetries, 1);
  assert.deepEqual(status.accounts.map((a) => a.available), [false, true]);
});

test('returns to the first account once its limit has expired', async (t) => {
  let calls = 0;
  const proxy = await startProxy(t, {
    upstream: (req, res) => (++calls === 1 ? res.writeHead(429, { 'retry-after': '1' }).end() : res.end('ok')),
  });
  await proxy.send();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await proxy.send();
  assert.deepEqual(proxy.requests.map(tokenOf), ['token-1', 'token-2', 'token-1']);
});

test('understands a Retry-After date', async (t) => {
  const until = new Date(Math.ceil(Date.now() / 1000) * 1000 + 30 * MINUTE);
  const proxy = await startProxy(t, { upstream: limitFirstAccount({ 'retry-after': until.toUTCString() }) });
  await proxy.send();
  assert.equal((await proxy.status()).accounts[0].rateLimitedUntil, until.toISOString());
});

test('understands an x-ratelimit-reset epoch', async (t) => {
  const seconds = Math.ceil(Date.now() / 1000) + 600;
  const proxy = await startProxy(t, { upstream: limitFirstAccount({ 'x-ratelimit-reset': String(seconds) }) });
  await proxy.send();
  assert.equal((await proxy.status()).accounts[0].rateLimitedUntil, new Date(seconds * 1000).toISOString());
});

for (const [value, minMs, maxMs] of [['1.5', 0, 1500], ['30s', 25_000, 30_000], ['99999999999999', 55_000, 60_000]]) {
  test(`survives the unusual Retry-After value ${value}`, async (t) => {
    const before = Date.now();
    const proxy = await startProxy(t, { upstream: limitFirstAccount({ 'retry-after': value }) });
    assert.equal((await proxy.send()).status, 200);
    const until = /rate-limited for .* \(until (.*)\)/.exec(proxy.output());
    const waitMs = Date.parse(until[1]) - Date.now();
    assert.ok(Date.parse(until[1]) > before + minMs && waitMs <= maxMs, `waits ${waitMs}ms`);
    assert.equal((await proxy.status()).status, 'ok');
  });
}

test('tells the client when to retry once every account is limited', async (t) => {
  const waits = { 'Bearer token-1': '300', 'Bearer token-2': '120' };
  const proxy = await startProxy(t, {
    upstream: (req, res) => res.writeHead(429, { 'retry-after': waits[req.headers.authorization] }).end('{}'),
  });
  const res = await proxy.send();
  assert.equal(res.status, 429);
  const retryAfter = Number(res.headers['retry-after']);
  assert.ok(retryAfter > 110 && retryAfter <= 120, `retry-after: ${res.headers['retry-after']}`);
  const body = JSON.parse(res.body);
  assert.equal(body.type, 'error');
  assert.equal(body.error.type, 'rate_limit_error');
  assert.equal((await proxy.status()).totalRetries, 1, 'only the second attempt is a retry');
});

test('does not report a rate limit when no account has credentials', async (t) => {
  const proxy = await startProxy(t, { accounts: [{ num: 1, noCredentials: true }] });
  const res = await proxy.send();
  assert.equal(res.status, 503);
  assert.match(JSON.parse(res.body).error.message, /credentials/i);
});

// --- Token refresh ---

const refreshOk = (req, res) => {
  req.resume();
  setTimeout(() => res.end(JSON.stringify({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 })), 100);
};

test('refreshes an expired token once for concurrent requests and stores it', async (t) => {
  let refreshes = 0;
  const proxy = await startProxy(t, {
    accounts: [{ num: 1, expiresInMs: -MINUTE }],
    oauth: (req, res) => {
      refreshes++;
      refreshOk(req, res);
    },
  });
  const responses = await Promise.all([proxy.send(), proxy.send(), proxy.send()]);
  assert.deepEqual(responses.map((r) => r.status), [200, 200, 200]);
  assert.deepEqual(proxy.requests.map(tokenOf), ['fresh', 'fresh', 'fresh']);
  assert.equal(proxy.storedCredentials(1).accessToken, 'fresh');
  assert.equal(proxy.storedCredentials(1).refreshToken, 'rotated');
  assert.equal(refreshes, 1);
});

test('keeps tokens out of the log when the keychain cannot be written', async (t) => {
  const proxy = await startProxy(t, { accounts: [{ num: 1, expiresInMs: -MINUTE }], oauth: refreshOk });
  fs.writeFileSync(path.join(proxy.dir, 'keychain', 'READONLY'), '');
  assert.equal((await proxy.send()).status, 200);
  assert.match(proxy.output(), /Failed to write back credentials/);
  assert.doesNotMatch(proxy.output(), /rotated/);
});

test('keeps using a token that is still valid when an early refresh fails', async (t) => {
  const proxy = await startProxy(t, { accounts: [{ num: 1, expiresInMs: 2 * MINUTE }] });
  assert.equal((await proxy.send()).status, 200);
  assert.equal(tokenOf(proxy.requests[0]), 'token-1');
});

test('skips an account whose expired token cannot be refreshed', async (t) => {
  const proxy = await startProxy(t, { accounts: [{ num: 1, expiresInMs: -MINUTE }, { num: 2 }] });
  assert.equal((await proxy.send()).status, 200);
  assert.deepEqual(proxy.requests.map(tokenOf), ['token-2']);
});

test('reports an expired account without a refresh token as unavailable', async (t) => {
  const proxy = await startProxy(t, { accounts: [{ num: 1, expiresInMs: -MINUTE, refreshToken: null }] });
  assert.equal((await proxy.status()).accounts[0].available, false);
});

test('never passes account data to a shell', async (t) => {
  const proxy = await startProxy(t, { accounts: [{ num: 1, email: '$(touch injected)@example.com' }] });
  assert.equal(fs.existsSync(path.join(proxy.dir, 'injected')), false);
  assert.equal((await proxy.send()).status, 200);
});

// --- Reload, startup and shutdown ---

test('reload picks up accounts and layers but keeps known rate limits', async (t) => {
  const proxy = await startProxy(t, { upstream: limitFirstAccount({ 'retry-after': '600' }) });
  await proxy.send();
  proxy.writeSequence([{ num: 2 }, { num: 1 }]);
  proxy.writeConfig({ ...proxy.baseConfig, layers: [{ name: 'new', url: proxy.baseConfig.target, enabled: true }] });
  await proxy.reload();
  const status = await proxy.status();
  assert.deepEqual(status.accounts.map((a) => a.num), [2, 1]);
  assert.ok(status.accounts[1].rateLimitedUntil);
  assert.equal(status.layers.length, 1);
});

test('reload drops settings removed from config.json', async (t) => {
  const proxy = await startProxy(t, { config: (port) => ({ layers: [{ name: 'x', url: `http://127.0.0.1:${port}`, enabled: true }] }) });
  const { layers, ...withoutLayers } = proxy.baseConfig;
  proxy.writeConfig(withoutLayers);
  await proxy.reload();
  assert.deepEqual((await proxy.status()).layers, []);
});

for (const [name, breakIt] of [
  ['sequence.json is missing', (p) => fs.rmSync(p.sequencePath)],
  ['config.json is malformed', (p) => fs.writeFileSync(p.configPath, '{')],
  ['a layer URL is invalid', (p) => p.writeConfig({ ...p.baseConfig, layers: [{ name: 'x', url: 'nope', enabled: true }] })],
]) {
  test(`a reload fails safely when ${name}`, async (t) => {
    const proxy = await startProxy(t);
    breakIt(proxy);
    await proxy.reload();
    await waitFor(() => /Reload failed/.test(proxy.output()), 'reload failure message', 1000);
    assert.equal((await proxy.send()).status, 200);
  });
}

test('refuses to start with a malformed config.json', async (t) => {
  const proxy = await startProxy(t, { rawConfig: '{ "port": 4080, }' });
  assert.equal(proxy.isRunning(), false);
  assert.match(proxy.output(), /config\.json/);
  assert.doesNotMatch(proxy.output(), /No config\.json found/);
});

test('explains a missing sequence.json without a stack trace', async (t) => {
  const proxy = await startProxy(t, { sequence: false });
  assert.equal((await proxy.exited).code, 1);
  assert.match(proxy.output(), /ccs add/);
  assert.doesNotMatch(proxy.output(), /\n\s+at /);
});

test('explains a port that is already in use', async (t) => {
  const first = await startProxy(t);
  const second = await startProxy(t, { waitForListen: false });
  // Rerun the second proxy on the port held by the first one
  const { spawnSync } = require('node:child_process');
  const result = spawnSync(process.execPath, ['index.js'], {
    cwd: second.dir,
    env: { ...process.env, HOME: second.dir, PORT: String(first.port), PATH: `${second.dir}/bin:${process.env.PATH}`, FAKE_KEYCHAIN: `${second.dir}/keychain` },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /already in use/);
  assert.doesNotMatch(result.stdout + result.stderr, /\n\s+at /);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`${signal} lets the active response finish, then exits`, async (t) => {
    let finish;
    const proxy = await startProxy(t, {
      upstream: (req, res) => {
        res.write('start-');
        finish = () => res.end('end');
      },
    });
    const pending = proxy.send();
    await waitFor(() => finish, 'upstream request');
    proxy.child.kill(signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
    finish();
    assert.equal((await pending).body, 'start-end');
    assert.equal((await proxy.exited).code, 0);
  });
}

test('shutdown does not wait for idle, silent or busy keep-alive connections', async (t) => {
  let finish;
  const proxy = await startProxy(t, {
    upstream: (req, res) => {
      if (req.url !== '/slow') return res.end('ok');
      res.write('start-');
      finish = () => res.end('end');
    },
  });
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const get = (url) => new Promise((resolve, reject) => {
    http.get({ port: proxy.port, host: '127.0.0.1', path: url, agent }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk)).on('end', () => resolve(data));
    }).on('error', reject);
  });
  const silent = net.connect(proxy.port, '127.0.0.1').on('error', () => {});
  t.after(() => silent.destroy());
  const slow = get('/slow');
  await get('/idle');
  await waitFor(() => finish, 'upstream request');
  proxy.child.kill('SIGTERM');
  await waitFor(() => proxy.output().includes('SIGTERM received'), 'signal');
  finish();
  assert.equal(await slow, 'start-end');
  await waitFor(() => !proxy.isRunning(), 'exit', 1500);
});
