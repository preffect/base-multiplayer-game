#!/usr/bin/env node
// The game's debug MCP for Claude Code, as a stdio server that is always connected. Template-owned, Node's built-ins
// only (no package to install), so it starts in a fresh checkout before `pnpm install`.
//
// Claude Code connects to its MCP servers once, when a session starts. Pointed straight at the game's HTTP endpoint,
// a session that started before the game, or across a restart of it, has no debug tools or broken ones. This bridge
// is what .mcp.json starts instead: Claude Code spawns it, so it is connected whether the game runs or not.
//   - tools/list answers at once: from the game when it answers, else from the last list the game served
//     (.dev/debug-mcp-tools.json), else from the committed snapshot (debug-mcp-tools.json), whichever is newer.
//   - tools/call goes to the game fresh every time, over loopback (the game's /debug-mcp only answers loopback). While
//     the game restarts, the call waits for it; when the game isn't running, the call fails with a tool error that
//     says to start it with ./dev.sh. The bridge itself never exits until Claude Code closes its stdin.
//   - When the game's tool list changes (it came up, or restarted with new tools), the bridge sends
//     notifications/tools/list_changed so Claude Code fetches the list again.
// The HTTP endpoint is unchanged; ./debug-tools.sh and anything else keep calling it directly.
//
//   node scripts/mcp-bridge.mjs [--url <debug MCP url>] [--name <server name>]   the stdio server (.mcp.json)
//   node scripts/mcp-bridge.mjs --snapshot     write debug-mcp-tools.json from the running game
//   node scripts/mcp-bridge.mjs --check [--wait <s>]   the running game's tools must match debug-mcp-tools.json
//   node scripts/mcp-bridge.mjs --list         print the tool names the bridge would serve now, and where from
//
// --url defaults to http://127.0.0.1:<GAME_SERVER_PORT from dev.conf>/debug-mcp. MCP_BRIDGE_CALL_TIMEOUT_S (default
// 300) bounds one call; MCP_BRIDGE_RESTART_WAIT_S (default 20) is how long a call waits for a game that is restarting.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_FILE = 'debug-mcp-tools.json';
export const CACHE_FILE = join('.dev', 'debug-mcp-tools.json');
const BRIDGE_VERSION = '1.0.0';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const STATUS_TOOL = 'debug_mcp_status';
const START_HINT = 'run ./dev.sh to start it (./dev.sh status says what runs, ./dev.sh logs why it stopped)';

const seconds = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value * 1000 : fallback * 1000;
};

/** The game server's port from dev.conf (GAME_SERVER_PORT=NNNN), for the default URL. */
function devConfPort(root) {
  try {
    const match = readFileSync(join(root, 'dev.conf'), 'utf8').match(/^GAME_SERVER_PORT=["']?(\d+)/m);
    return match ? match[1] : undefined;
  } catch {
    return undefined;
  }
}

export function parseArgs(argv, root = ROOT) {
  const options = { mode: 'serve', name: 'game-debug', url: undefined, wait: 0, root };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') options.url = argv[++i];
    else if (arg === '--name') options.name = argv[++i];
    else if (arg === '--wait') options.wait = Number(argv[++i]) * 1000;
    else if (arg === '--root') options.root = argv[++i];
    else if (arg === '--snapshot') options.mode = 'snapshot';
    else if (arg === '--check') options.mode = 'check';
    else if (arg === '--list') options.mode = 'list';
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!options.url) {
    const port = devConfPort(options.root);
    if (!port) throw new Error('no --url, and dev.conf has no GAME_SERVER_PORT');
    options.url = `http://127.0.0.1:${port}/debug-mcp`;
  }
  return options;
}

/** AbortSignal.any, which Node only has from 20.3. */
function anySignal(signals) {
  if (AbortSignal.any) return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/** A failure to reach the game at all (refused, reset, timed out): it isn't running, or is restarting. */
export class GameDownError extends Error {}

/** The tools sorted by name, so two lists compare by content. */
export function normalizeTools(tools) {
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function sameTools(a, b) {
  return JSON.stringify(normalizeTools(a ?? [])) === JSON.stringify(normalizeTools(b ?? []));
}

/** Added, removed and changed tool names between two lists, for --check. */
export function toolDiff(want, got) {
  const byName = (tools) => new Map(tools.map((tool) => [tool.name, JSON.stringify(tool)]));
  const w = byName(want);
  const g = byName(got);
  return {
    added: [...g.keys()].filter((name) => !w.has(name)).sort(),
    removed: [...w.keys()].filter((name) => !g.has(name)).sort(),
    changed: [...g.keys()].filter((name) => w.has(name) && w.get(name) !== g.get(name)).sort(),
  };
}

/** The JSON-RPC messages in a response body: plain JSON, or the data lines of server-sent events. */
export function parseMessages(body, contentType = '') {
  if (!contentType.includes('text/event-stream')) {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  const messages = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data) messages.push(JSON.parse(data));
  }
  return messages;
}

/**
 * The game's debug MCP over streamable HTTP. Stateless servers (every game's /debug-mcp) answer a bare request; a
 * server that wants a session gets the initialize handshake first, and again whenever it forgets the session.
 */
export class Upstream {
  constructor(url) {
    this.url = url;
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    this.nextId = 1;
  }

  async post(message, { timeout, signal }) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion;
    const signals = [AbortSignal.timeout(timeout), ...(signal ? [signal] : [])];
    let response;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        signal: anySignal(signals),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new GameDownError(error?.cause?.code ?? error?.name ?? String(error));
    }
    let body;
    try {
      body = await response.text();
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new GameDownError(`the answer was cut off (${error?.cause?.code ?? error?.name ?? error})`);
    }
    return { response, body };
  }

  async initialize(options) {
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    const { response, body } = await this.post(
      {
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'initialize',
        params: {
          protocolVersion: PROTOCOL_VERSIONS[1],
          capabilities: {},
          clientInfo: { name: 'mcp-bridge', version: BRIDGE_VERSION },
        },
      },
      options,
    );
    if (!response.ok) throw new Error(`initialize: HTTP ${response.status} ${body.slice(0, 200)}`);
    const reply = parseMessages(body, response.headers.get('content-type') ?? '').find((m) => 'id' in m);
    this.sessionId = response.headers.get('mcp-session-id') ?? undefined;
    this.protocolVersion = reply?.result?.protocolVersion;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, options);
  }

  /** Sends one request and answers its JSON-RPC response ({result} or {error}). */
  async request(method, params, options, retried = false) {
    const id = this.nextId++;
    const { response, body } = await this.post({ jsonrpc: '2.0', id, method, params }, options);
    const wantsSession =
      (response.status === 400 && /session|initiali[sz]/i.test(body)) || (response.status === 404 && this.sessionId);
    if (wantsSession && !retried) {
      await this.initialize(options);
      return this.request(method, params, options, true);
    }
    if (!response.ok) {
      const detail = body.trim().slice(0, 300);
      throw new Error(`HTTP ${response.status} from ${this.url}${detail ? `: ${detail}` : ''}`);
    }
    const reply = parseMessages(body, response.headers.get('content-type') ?? '').find((m) => m.id === id);
    if (!reply) throw new Error(`no answer to ${method} in the response from ${this.url}`);
    return reply;
  }

  async listTools(options) {
    const tools = [];
    let cursor;
    do {
      const reply = await this.request('tools/list', cursor ? { cursor } : {}, options);
      if (reply.error) throw new Error(`tools/list: ${reply.error.message}`);
      tools.push(...(reply.result?.tools ?? []));
      cursor = reply.result?.nextCursor;
    } while (cursor);
    return tools;
  }
}

function readToolsFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed.tools)) return undefined;
    return { tools: parsed.tools, time: statSync(path).mtimeMs };
  } catch {
    return undefined;
  }
}

function writeJsonAtomically(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
}

export function snapshotBody(tools) {
  return {
    about:
      "The game's debug MCP tools, which scripts/mcp-bridge.mjs serves while the game isn't running. Regenerate with " +
      'the game running (./dev.sh): node scripts/mcp-bridge.mjs --snapshot. CI fails when it drifts from the game.',
    tools: normalizeTools(tools),
  };
}

/** The list to serve without the game: the newer of the last list it served and the committed snapshot. */
export function offlineTools(root) {
  const cache = readToolsFile(join(root, CACHE_FILE));
  const snapshot = readToolsFile(join(root, SNAPSHOT_FILE));
  if (cache && (!snapshot || cache.time >= snapshot.time)) return { tools: cache.tools, source: CACHE_FILE };
  if (snapshot) return { tools: snapshot.tools, source: SNAPSHOT_FILE };
  return undefined;
}

const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError && { isError }) });

export class Bridge {
  constructor({ url, name, root, write, log = (line) => process.stderr.write(`mcp-bridge: ${line}\n`) }) {
    this.upstream = new Upstream(url);
    this.name = name;
    this.root = root;
    this.write = write;
    this.log = log;
    this.tools = undefined;
    this.source = undefined;
    this.listServed = false;
    this.gameUp = false;
    this.lastContact = 0;
    this.inFlight = new Map();
    this.callTimeout = seconds('MCP_BRIDGE_CALL_TIMEOUT_S', 300);
    this.restartWait = seconds('MCP_BRIDGE_RESTART_WAIT_S', 20);
    this.pollDown = seconds('MCP_BRIDGE_POLL_DOWN_S', 3);
    this.pollUp = seconds('MCP_BRIDGE_POLL_UP_S', 30);
    this.timer = undefined;
  }

  /** The tools to serve: the game's, or a single status tool when no list is known yet. */
  servedTools() {
    if (this.tools && this.tools.length > 0) return this.tools;
    return [
      {
        name: STATUS_TOOL,
        description:
          `Whether the game's debug MCP (${this.upstream.url}) answers. The game's own debug tools appear here ` +
          `once it has run: ${START_HINT}.`,
        inputSchema: { type: 'object', properties: {} },
      },
    ];
  }

  /** Takes a list from the game: remembers it, caches it, and tells Claude Code when it differs from what it has. */
  adopt(tools) {
    const before = this.servedTools();
    this.tools = tools;
    this.source = 'game';
    const changed = !sameTools(before, this.servedTools());
    try {
      writeJsonAtomically(join(this.root, CACHE_FILE), { tools: normalizeTools(tools) });
    } catch (error) {
      this.log(`couldn't cache the tool list: ${error.message}`);
    }
    if (changed && this.listServed) {
      this.log('the game serves a different tool list; telling Claude Code');
      this.write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
  }

  markUp() {
    if (!this.gameUp) this.log(`the game answers at ${this.upstream.url}`);
    this.gameUp = true;
    this.lastContact = Date.now();
  }

  markDown(reason) {
    if (this.gameUp) this.log(`the game stopped answering (${reason})`);
    this.gameUp = false;
  }

  /** Asks the game for its tools; adopts them when it answers. */
  async refresh(timeout = 2000) {
    try {
      const tools = await this.upstream.listTools({ timeout });
      this.markUp();
      this.adopt(tools);
      return true;
    } catch (error) {
      this.markDown(error.message);
      return false;
    }
  }

  /** Polls the game: often while it's down, to notice it start; rarely while up, to notice new tools. */
  schedulePoll() {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      async () => {
        await this.refresh();
        this.schedulePoll();
      },
      this.gameUp ? this.pollUp : this.pollDown,
    );
    this.timer.unref?.();
  }

  async start() {
    if (!(await this.refresh(1500))) {
      const offline = offlineTools(this.root);
      if (offline) {
        this.tools = offline.tools;
        this.source = offline.source;
      }
      this.log(`the game isn't answering at ${this.upstream.url}; serving ${this.source ?? 'the status tool'}`);
    }
    this.schedulePoll();
  }

  /** Whether the game looks like it is restarting rather than stopped: it answered lately, or dev.sh runs it. */
  mayBeRestarting() {
    return Date.now() - this.lastContact < 60_000 || existsSync(join(this.root, '.dev', 'server.pid'));
  }

  downMessage(reason) {
    return (
      `The game isn't running: its debug MCP at ${this.upstream.url} doesn't answer (${reason}). ${START_HINT}, ` +
      'then call the tool again. The tools stay connected; no restart of Claude Code is needed.'
    );
  }

  async status() {
    const up = await this.refresh();
    const where = this.source === 'game' ? 'from the running game' : `from ${this.source ?? 'nowhere yet'}`;
    if (up) return textResult(`The game answers at ${this.upstream.url}; ${this.tools.length} tools, ${where}.`);
    return textResult(this.downMessage('no answer'), true);
  }

  async call(id, params) {
    if (params?.name === STATUS_TOOL && !this.tools?.some((tool) => tool.name === STATUS_TOOL)) return this.status();
    const controller = new AbortController();
    this.inFlight.set(id, controller);
    const deadline = Date.now() + (this.mayBeRestarting() ? this.restartWait : 0);
    try {
      for (;;) {
        try {
          const reply = await this.upstream.request('tools/call', params, {
            timeout: this.callTimeout,
            signal: controller.signal,
          });
          this.markUp();
          if (!this.gameUp || this.source !== 'game') void this.refresh();
          return reply.error ? { error: reply.error } : reply.result;
        } catch (error) {
          if (controller.signal.aborted) return { error: { code: -32800, message: 'Request cancelled' } };
          if (!(error instanceof GameDownError))
            return textResult(`The game's debug MCP failed: ${error.message}`, true);
          this.markDown(error.message);
          if (Date.now() >= deadline) return textResult(this.downMessage(error.message), true);
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
    } finally {
      this.inFlight.delete(id);
    }
  }

  /** Answers one message from Claude Code: a result, an {error}, or nothing for a notification. */
  async handle(message) {
    const { id, method, params } = message;
    if (method === 'notifications/cancelled') {
      this.inFlight.get(params?.requestId)?.abort();
      return undefined;
    }
    if (id === undefined || id === null) return undefined;
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: this.name, version: BRIDGE_VERSION },
          instructions:
            `${this.name}: the game's debug tools, always connected. Each call goes to the running game; if the ` +
            `game isn't running, the call says so: ${START_HINT}. Never conclude a tool is missing because the ` +
            'game is down.',
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        this.listServed = true;
        return { tools: this.servedTools() };
      case 'tools/call':
        return this.call(id, params);
      default:
        return { error: { code: -32601, message: `Method not found: ${method}` } };
    }
  }
}

function serve(options) {
  const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const bridge = new Bridge({ ...options, write });
  // A message from Claude Code waits for the first contact with the game, so the first tools/list is the best known.
  const ready = bridge.start().catch((error) => bridge.log(`start: ${error.message}`));
  process.on('uncaughtException', (error) => bridge.log(`uncaught: ${error.stack ?? error}`));
  process.on('unhandledRejection', (error) => bridge.log(`unhandled: ${error?.stack ?? error}`));
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    await ready;
    try {
      const outcome = await bridge.handle(message);
      if (outcome === undefined) return;
      if (outcome.error && !outcome.content) write({ jsonrpc: '2.0', id: message.id, error: outcome.error });
      else write({ jsonrpc: '2.0', id: message.id, result: outcome });
    } catch (error) {
      write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message ?? error) } });
    }
  });
  lines.on('close', () => process.exit(0));
}

/** The running game's tools, waiting up to `wait` ms for it to answer. */
async function liveTools(upstream, wait) {
  const deadline = Date.now() + wait;
  for (;;) {
    try {
      return await upstream.listTools({ timeout: 10_000 });
    } catch (error) {
      if (!(error instanceof GameDownError) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === 'serve') return serve(options);
  const upstream = new Upstream(options.url);
  const snapshotPath = join(options.root, SNAPSHOT_FILE);
  if (options.mode === 'list') {
    let listed;
    try {
      listed = { tools: await upstream.listTools({ timeout: 2000 }), source: 'the running game' };
    } catch {
      listed = offlineTools(options.root);
    }
    if (!listed) return console.log(`no tools known: the game isn't running and there's no ${SNAPSHOT_FILE}`);
    console.log(`${listed.tools.length} tools, from ${listed.source}:`);
    for (const tool of normalizeTools(listed.tools)) console.log(`  ${tool.name}`);
    return undefined;
  }
  let tools;
  try {
    tools = await liveTools(upstream, options.wait);
  } catch (error) {
    console.error(`mcp-bridge: no tool list from ${options.url}: ${error.message}. ${START_HINT}.`);
    process.exit(2);
  }
  if (options.mode === 'snapshot') {
    writeJsonAtomically(snapshotPath, snapshotBody(tools));
    console.log(`wrote ${SNAPSHOT_FILE}: ${tools.length} tools`);
    return undefined;
  }
  const committed = readToolsFile(snapshotPath);
  if (!committed) {
    console.error(`mcp-bridge: no ${SNAPSHOT_FILE}; write it with node scripts/mcp-bridge.mjs --snapshot`);
    process.exit(1);
  }
  if (sameTools(committed.tools, tools)) {
    console.log(`${SNAPSHOT_FILE} matches the game: ${tools.length} tools`);
    return undefined;
  }
  const diff = toolDiff(committed.tools, tools);
  console.error(`mcp-bridge: ${SNAPSHOT_FILE} doesn't match the game's tools.`);
  for (const [label, names] of Object.entries(diff)) if (names.length) console.error(`  ${label}: ${names.join(', ')}`);
  console.error('Regenerate it with the game running: node scripts/mcp-bridge.mjs --snapshot');
  process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`mcp-bridge: ${error.message}`);
    process.exit(2);
  });
}
