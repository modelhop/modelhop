const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const HOUR = 60 * 60 * 1000;

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(condition, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Sends a request and resolves with { status, headers, body, aborted }. */
function send(port, { method = 'POST', path: url = '/v1/messages', headers = {}, body = '{}' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: url, headers, agent: false }, (res) => {
      let data = '';
      const finish = (aborted) => resolve({ status: res.statusCode, headers: res.headers, body: data, aborted });
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => finish(false));
      res.on('error', () => finish(true));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : body);
  });
}

/**
 * Runs index.js as a real process with a temporary home directory, a fake
 * Keychain, and local stand-ins for the API and the OAuth server.
 */
async function startProxy(t, options = {}) {
  const {
    accounts = [{ num: 1 }, { num: 2 }],
    upstream = (req, res) => res.end('ok'),
    oauth = (req, res) => res.writeHead(500).end(),
    config = {},
    rawConfig,
    sequence = true,
    waitForListen = true,
  } = options;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modelhop-test-'));
  const keychain = path.join(dir, 'keychain');
  const bin = path.join(dir, 'bin');
  const sequencePath = path.join(dir, '.claude-switch-backup', 'sequence.json');
  for (const d of [keychain, bin, path.dirname(sequencePath)]) fs.mkdirSync(d);
  fs.copyFileSync(path.join(ROOT, 'index.js'), path.join(dir, 'index.js'));
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'security'), path.join(bin, 'security'));

  const requests = [];
  const upstreamServer = await listen((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const seen = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(seen);
      upstream(req, res, seen);
    });
  });
  const oauthServer = await listen(oauth);

  const port = await freePort();
  const upstreamPort = upstreamServer.address().port;
  const configPath = path.join(dir, 'config.json');
  const writeConfig = (value) => fs.writeFileSync(configPath, JSON.stringify(value));
  const baseConfig = { port, target: `http://127.0.0.1:${upstreamPort}`, layers: [] };
  if (rawConfig === undefined) {
    writeConfig({ ...baseConfig, ...(typeof config === 'function' ? config(upstreamPort) : config) });
  } else {
    fs.writeFileSync(configPath, rawConfig);
  }

  const emailOf = (a) => a.email || `account${a.num}@example.com`;
  const keychainFile = (a) => path.join(keychain, encodeURIComponent(`Claude Code-Account-${a.num}-${emailOf(a)}`));
  const writeSequence = (list) => fs.writeFileSync(sequencePath, JSON.stringify({
    sequence: list.map((a) => a.num),
    accounts: Object.fromEntries(list.map((a) => [a.num, { email: emailOf(a), uuid: `uuid-${a.num}` }])),
  }));
  if (sequence) writeSequence(accounts);
  for (const a of accounts) {
    if (a.noCredentials) continue;
    fs.writeFileSync(keychainFile(a), JSON.stringify({
      claudeAiOauth: {
        accessToken: `token-${a.num}`,
        refreshToken: a.refreshToken === undefined ? `refresh-${a.num}` : a.refreshToken,
        expiresAt: Date.now() + (a.expiresInMs ?? HOUR),
      },
    }));
  }

  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'fixtures', 'redirect-oauth.js'), 'index.js'], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      PORT: String(port),
      FAKE_KEYCHAIN: keychain,
      FAKE_OAUTH_PORT: String(oauthServer.address().port),
    },
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));

  t.after(async () => {
    child.kill('SIGKILL');
    await exited;
    for (const server of [upstreamServer, oauthServer]) {
      server.closeAllConnections();
      server.close();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const proxy = {
    port,
    dir,
    child,
    exited,
    requests,
    baseConfig,
    configPath,
    sequencePath,
    writeConfig,
    writeSequence,
    output: () => output,
    isRunning: () => child.exitCode === null && child.signalCode === null,
    send: (request) => send(port, request),
    status: async () => JSON.parse((await send(port, { method: 'GET', path: '/' })).body),
    storedCredentials: (num) => JSON.parse(fs.readFileSync(keychainFile(accounts.find((a) => a.num === num)), 'utf8')).claudeAiOauth,
    reload: async () => {
      const seen = output.length;
      child.kill('SIGHUP');
      // The reload is synchronous, so the next response comes from the new state
      await waitFor(() => output.slice(seen).includes('SIGHUP received') || !proxy.isRunning(), 'reload');
    },
  };
  if (waitForListen) {
    await waitFor(() => output.includes('Proxy listening') || !proxy.isRunning(), 'startup');
  }
  return proxy;
}

module.exports = { startProxy, waitFor, freePort };
