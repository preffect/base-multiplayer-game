#!/usr/bin/env node
// dev.sh's checks, with Node's built-ins only (no package to install):
//   node scripts/dev-check.mjs ws <host> <port> <path> <public-host>
//     A WebSocket upgrade to <host>:<port><path> with the Host and Origin a browser on <public-host> sends.
//     Exits 0 on 101 Switching Protocols.
//   node scripts/dev-check.mjs smoke <page-url> <socket-path>
//     Headless Chrome loads the page and must open the game socket (a WebSocket whose path starts with
//     <socket-path>) and get the handshake; prints the frames, and the page's errors. Chrome is found as
//     CHROME_BIN, google-chrome, chromium or Playwright's download. Template-owned.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const [mode, ...args] = process.argv.slice(2);

function wsUpgrade(host, port, path, publicHost) {
  return new Promise((resolve) => {
    const req = http.request({
      host,
      port: Number(port),
      path,
      headers: {
        Host: publicHost,
        Origin: `https://${publicHost}`,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
      timeout: 10_000,
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode === 101);
    });
    req.on('response', (res) => {
      console.error(`        the upgrade was answered ${res.statusCode}, not 101`);
      res.resume();
      resolve(false);
    });
    req.on('timeout', () => {
      console.error('        no answer to the upgrade in 10 s');
      req.destroy();
      resolve(false);
    });
    req.on('error', (error) => {
      console.error(`        ${error.message}`);
      resolve(false);
    });
    req.end();
  });
}

function findChrome() {
  const named = [process.env.CHROME_BIN, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  for (const name of named) {
    if (!name) continue;
    if (name.includes('/')) {
      if (existsSync(name)) return name;
      continue;
    }
    try {
      return execFileSync('which', [name], { encoding: 'utf8' }).trim();
    } catch {
      // not on PATH
    }
  }
  const cache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache)
      .filter((d) => d.startsWith('chromium'))
      .sort()
      .reverse()) {
      for (const sub of [
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-headless-shell-linux64/chrome-headless-shell',
      ]) {
        const path = join(cache, dir, sub);
        if (existsSync(path)) return path;
      }
    }
  }
  return null;
}

async function smoke(pageUrl, socketPath) {
  const chrome = findChrome();
  if (!chrome) {
    console.error(
      'dev-check: no Chrome found (CHROME_BIN, google-chrome, chromium, or npx playwright install chromium)',
    );
    return 1;
  }
  const profile = mkdtempSync(join(tmpdir(), 'dev-smoke-'));
  const browser = spawn(
    chrome,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
      '--mute-audio',
      '--enable-unsafe-swiftshader',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  browser.on('error', () => {});
  const cleanup = () => {
    // Chrome's own sandbox helper can leave a process this one may not signal (EACCES): Browser.close ended it already.
    try {
      browser.kill('SIGKILL');
    } catch {
      // gone, or not ours to signal
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    const started = Date.now();
    while (!existsSync(portFile) || readFileSync(portFile, 'utf8').split('\n').length < 2) {
      if (Date.now() - started > 20_000) throw new Error('Chrome did not start in 20 s');
      await new Promise((r) => setTimeout(r, 100));
    }
    const [port, path] = readFileSync(portFile, 'utf8').split('\n');
    const cdp = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise((resolve, reject) => {
      cdp.onopen = resolve;
      cdp.onerror = () => reject(new Error('could not reach Chrome DevTools'));
    });
    let nextId = 1;
    const pending = new Map();
    const listeners = [];
    cdp.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      } else if (msg.method) {
        for (const listener of listeners) listener(msg);
      }
    };
    const send = (method, params, sessionId) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        cdp.send(JSON.stringify({ id, method, params, sessionId }));
      });

    const { result: target } = await send('Target.createTarget', { url: 'about:blank' });
    const { result: attached } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const session = attached.sessionId;
    const sockets = new Map();
    const errors = [];
    let gameSocket = null;
    listeners.push((msg) => {
      if (msg.sessionId !== session) return;
      const p = msg.params;
      switch (msg.method) {
        case 'Network.webSocketCreated': {
          const entry = { url: p.url, status: null, sent: 0, received: 0, firstReceived: null };
          sockets.set(p.requestId, entry);
          if (new URL(p.url).pathname.startsWith(socketPath) && !gameSocket) gameSocket = entry;
          break;
        }
        case 'Network.webSocketHandshakeResponseReceived':
          if (sockets.has(p.requestId)) sockets.get(p.requestId).status = p.response.status;
          break;
        case 'Network.webSocketFrameReceived': {
          const entry = sockets.get(p.requestId);
          if (entry) {
            entry.received += 1;
            entry.firstReceived ??= String(p.response.payloadData).slice(0, 160);
          }
          break;
        }
        case 'Network.webSocketFrameSent':
          if (sockets.has(p.requestId)) sockets.get(p.requestId).sent += 1;
          break;
        case 'Runtime.exceptionThrown':
          errors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text);
          break;
        case 'Runtime.consoleAPICalled':
          if (p.type === 'error') errors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
          break;
        default:
      }
    });
    await send('Network.enable', {}, session);
    await send('Runtime.enable', {}, session);
    await send('Page.enable', {}, session);
    console.log(`dev-check smoke: loading ${pageUrl} in headless Chrome`);
    await send('Page.navigate', { url: pageUrl }, session);

    const deadline = Date.now() + 45_000;
    let handshakeAt = null;
    while (Date.now() < deadline) {
      if (gameSocket?.status === 101) {
        handshakeAt ??= Date.now();
        if (gameSocket.received > 0 || Date.now() - handshakeAt > 5_000) break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    const { result: title } = await send(
      'Runtime.evaluate',
      { expression: 'document.title', returnByValue: true },
      session,
    );
    console.log(`  page title: ${JSON.stringify(title?.result?.value ?? '')}`);
    for (const entry of sockets.values()) {
      console.log(
        `  socket ${entry.url}: handshake ${entry.status ?? 'none'}, ${entry.sent} sent, ${entry.received} received`,
      );
    }
    if (gameSocket?.firstReceived) console.log(`  first frame from the server: ${gameSocket.firstReceived}`);
    for (const error of errors.slice(0, 8)) console.log(`  page error: ${String(error).split('\n')[0].slice(0, 200)}`);
    await Promise.race([send('Browser.close', {}), new Promise((r) => setTimeout(r, 2_000))]);
    cdp.close();
    if (gameSocket?.status === 101) {
      console.log(`  ok    the page opened the game socket (${socketPath}) through its own origin`);
      return 0;
    }
    console.log(`  FAIL  the page opened no game socket on ${socketPath} within 45 s`);
    return 1;
  } finally {
    // Chrome writes its profile until it has exited: wait for that (or 3 s), then remove the profile.
    const exited = new Promise((r) => browser.once('exit', r));
    if (browser.exitCode === null) await Promise.race([exited, new Promise((r) => setTimeout(r, 3_000))]);
    cleanup();
  }
}

if (mode === 'ws') {
  const [host, port, path, publicHost] = args;
  process.exit((await wsUpgrade(host, port, path, publicHost)) ? 0 : 1);
} else if (mode === 'smoke') {
  const [pageUrl, socketPath] = args;
  process.exit(await smoke(pageUrl, socketPath));
} else {
  console.error('usage: dev-check.mjs ws <host> <port> <path> <public-host> | smoke <page-url> <socket-path>');
  process.exit(2);
}
