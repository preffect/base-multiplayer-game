// Tests for scripts/mcp-bridge.mjs, with Node's built-ins only: node --test scripts/mcp-bridge.test.mjs
// A stand-in game answers MCP over HTTP as the games' stateless /debug-mcp does; the bridge runs as Claude Code runs
// it, a child process spoken to over stdio. Template-owned; CI runs it (.forgejo/workflows/debug-mcp-tools.yml).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sameTools, toolDiff } from './lib/mcp-tool-lists.mjs';
import { Upstream, parseMessages } from './lib/mcp-upstream.mjs';
import { checkLoopbackUrl, parseArgs } from './mcp-bridge.mjs';

const BRIDGE = join(dirname(fileURLToPath(import.meta.url)), 'mcp-bridge.mjs');
const tool = (name, description = name) => ({ name, description, inputSchema: { type: 'object', properties: {} } });

/** A stand-in game: answers tools/list with `tools` and tools/call with the tool's name, as SSE like the SDK. */
function startGame(port, tools, { session = false } = {}) {
  const sessions = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const message = JSON.parse(body);
      const reply = (status, payload, headers = {}) => {
        res.writeHead(status, { 'content-type': 'text/event-stream', ...headers });
        res.end(payload ? `event: message\ndata: ${JSON.stringify(payload)}\n\n` : '');
      };
      if (session && message.method === 'initialize') {
        const id = `s${sessions.size + 1}`;
        sessions.add(id);
        return reply(
          200,
          { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18' } },
          {
            'mcp-session-id': id,
          },
        );
      }
      if (message.id === undefined) return reply(202);
      if (session && !sessions.has(req.headers['mcp-session-id'])) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Bad Request: No valid session ID' },
            id: null,
          }),
        );
      }
      if (message.method === 'tools/list') return reply(200, { jsonrpc: '2.0', id: message.id, result: { tools } });
      if (message.method === 'tools/call') {
        if (!tools.some((t) => t.name === message.params.name)) {
          return reply(200, { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Tool not found' } });
        }
        const result = { content: [{ type: 'text', text: `called ${message.params.name} on ${port}` }] };
        return reply(200, { jsonrpc: '2.0', id: message.id, result });
      }
      return reply(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'nope' } });
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

const stop = (server) => new Promise((resolve) => server.close(resolve));

async function freePort() {
  const server = await startGame(0, []);
  const { port } = server.address();
  await stop(server);
  return port;
}

/** The bridge as Claude Code runs it: requests in, responses and notifications out, one JSON object per line. */
function startBridge(port, root) {
  const child = spawn(process.execPath, [BRIDGE, '--url', `http://127.0.0.1:${port}/debug-mcp`, '--root', root], {
    env: { ...process.env, MCP_BRIDGE_POLL_DOWN_S: '0.2', MCP_BRIDGE_POLL_UP_S: '0.2', MCP_BRIDGE_RESTART_WAIT_S: '3' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const waiting = new Map();
  const notifications = [];
  let nextId = 1;
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id !== undefined && waiting.has(message.id)) waiting.get(message.id)(message);
    else notifications.push(message);
  });
  const request = (method, params = {}) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve) => waiting.set(id, resolve));
  };
  return { child, request, notifications, stderr: () => stderr };
}

async function until(check, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const roots = [];
function scratchRoot() {
  const root = mkdtempSync(join(tmpdir(), 'mcp-bridge-test-'));
  roots.push(root);
  return root;
}
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const names = (reply) => reply.result.tools.map((t) => t.name).sort();

test('serves the committed snapshot with the game down, then calls the game once it starts and after a restart', async () => {
  const root = scratchRoot();
  writeFileSync(join(root, 'debug-mcp-tools.json'), JSON.stringify({ tools: [tool('debug_a')] }));
  const port = await freePort();
  const bridge = startBridge(port, root);
  try {
    const init = await bridge.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.capabilities.tools.listChanged, true);
    assert.deepEqual(names(await bridge.request('tools/list')), ['debug_a']);

    const down = await bridge.request('tools/call', { name: 'debug_a', arguments: {} });
    assert.equal(down.result.isError, true);
    assert.match(down.result.content[0].text, /isn't running.*\.\/dev\.sh/s);

    let game = await startGame(port, [tool('debug_a')]);
    const up = await bridge.request('tools/call', { name: 'debug_a', arguments: {} });
    assert.equal(up.result.content[0].text, `called debug_a on ${port}`);

    // A restart with a new tool: a call during the restart waits for it, and the new list is announced.
    await stop(game);
    const during = bridge.request('tools/call', { name: 'debug_a', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 600));
    game = await startGame(port, [tool('debug_a'), tool('debug_b')]);
    assert.equal((await during).result.content[0].text, `called debug_a on ${port}`);
    await until(() => bridge.notifications.some((n) => n.method === 'notifications/tools/list_changed'));
    assert.deepEqual(names(await bridge.request('tools/list')), ['debug_a', 'debug_b']);

    // The game's own errors pass through as they are.
    const missing = await bridge.request('tools/call', { name: 'debug_zzz', arguments: {} });
    assert.equal(missing.error.message, 'Tool not found');
    assert.equal(bridge.child.exitCode, null, bridge.stderr());
    await stop(game);
  } finally {
    bridge.child.kill();
  }
});

test('with no list known, serves a status tool that says to start the game, and caches the list once it has one', async () => {
  const root = scratchRoot();
  const port = await freePort();
  const first = startBridge(port, root);
  let game;
  try {
    await first.request('initialize', { protocolVersion: '2025-06-18' });
    assert.deepEqual(names(await first.request('tools/list')), ['debug_mcp_status']);
    const status = await first.request('tools/call', { name: 'debug_mcp_status', arguments: {} });
    assert.equal(status.result.isError, true);
    assert.match(status.result.content[0].text, /\.\/dev\.sh/);
    game = await startGame(port, [tool('debug_x')]);
    await until(() => first.notifications.some((n) => n.method === 'notifications/tools/list_changed'));
    assert.deepEqual(names(await first.request('tools/list')), ['debug_x']);
  } finally {
    first.child.kill();
  }
  await stop(game);
  // A later session with the game down serves the list the game last served.
  const second = startBridge(port, root);
  try {
    await second.request('initialize', { protocolVersion: '2025-06-18' });
    assert.deepEqual(names(await second.request('tools/list')), ['debug_x']);
  } finally {
    second.child.kill();
  }
});

test('does the initialize handshake for a game that wants a session', async () => {
  const root = scratchRoot();
  const port = await freePort();
  const game = await startGame(port, [tool('debug_s')], { session: true });
  const bridge = startBridge(port, root);
  try {
    await bridge.request('initialize', { protocolVersion: '2025-06-18' });
    assert.deepEqual(names(await bridge.request('tools/list')), ['debug_s']);
    const call = await bridge.request('tools/call', { name: 'debug_s', arguments: {} });
    assert.equal(call.result.content[0].text, `called debug_s on ${port}`);
  } finally {
    bridge.child.kill();
    await stop(game);
  }
});

test('helpers', () => {
  assert.deepEqual(parseMessages('event: message\ndata: {"id":1}\n\ndata: {"id":2}\n\n', 'text/event-stream'), [
    { id: 1 },
    { id: 2 },
  ]);
  assert.deepEqual(parseMessages('{"id":3}', 'application/json'), [{ id: 3 }]);
  assert.ok(sameTools([tool('b'), tool('a')], [tool('a'), tool('b')]));
  assert.deepEqual(toolDiff([tool('a'), tool('b')], [tool('b', 'new'), tool('c')]), {
    added: ['c'],
    removed: ['a'],
    changed: ['b'],
  });
  const root = scratchRoot();
  writeFileSync(join(root, 'dev.conf'), 'GAME_NAME=x\nGAME_SERVER_PORT=4410\n');
  assert.equal(parseArgs([], root).url, 'http://127.0.0.1:4410/debug-mcp');
  assert.equal(parseArgs(['--url', 'http://localhost:1/x'], root).url, 'http://localhost:1/x');
  // The CLI modes take .mcp.json's URL for the bridge, as Claude Code starts it.
  const args = [
    '${CLAUDE_PROJECT_DIR:-.}/scripts/mcp-bridge.mjs',
    '--name',
    'g-debug',
    '--url',
    'http://127.0.0.1:4300/debug-mcp',
  ];
  writeFileSync(
    join(root, '.mcp.json'),
    JSON.stringify({ mcpServers: { other: { type: 'http' }, g: { command: 'node', args } } }),
  );
  assert.equal(parseArgs(['--check'], root).url, 'http://127.0.0.1:4300/debug-mcp');
  assert.equal(parseArgs(['--check'], root).name, 'g-debug');
  assert.equal(parseArgs([], root).url, 'http://127.0.0.1:4410/debug-mcp');
});

test('refuses a --url that is not plain http on loopback', () => {
  for (const url of ['http://127.0.0.1:4400/debug-mcp', 'http://localhost:4400/debug-mcp', 'http://[::1]:4400/x']) {
    assert.doesNotThrow(() => checkLoopbackUrl(url), url);
  }
  for (const url of [
    'https://127.0.0.1:4400/debug-mcp',
    'http://192.168.1.5:4400/debug-mcp',
    'http://localhost.example.com/debug-mcp',
    'http://127.0.0.1.nip.io/debug-mcp',
    'file:///etc/passwd',
    'not a url',
  ]) {
    assert.throws(() => checkLoopbackUrl(url), /--url/, url);
  }
  assert.throws(() => parseArgs(['--url', 'http://example.com/debug-mcp'], scratchRoot()), /only calls this machine/);
});

test('never follows a redirect: the call fails and the redirect target gets nothing', async () => {
  let reached = 0;
  const target = http.createServer((_req, res) => {
    reached++;
    res.end();
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  const redirecting = http.createServer((_req, res) => {
    res.writeHead(307, { location: `http://127.0.0.1:${target.address().port}/debug-mcp` });
    res.end();
  });
  await new Promise((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
  try {
    const upstream = new Upstream(`http://127.0.0.1:${redirecting.address().port}/debug-mcp`);
    await assert.rejects(upstream.listTools({ timeout: 2000 }), /redirect/);
    assert.equal(reached, 0);
  } finally {
    redirecting.closeAllConnections?.();
    target.closeAllConnections?.();
    await stop(redirecting);
    await stop(target);
  }
});
