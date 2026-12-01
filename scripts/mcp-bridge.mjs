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
// --url defaults to .mcp.json's for the bridge (in the other modes), else http://127.0.0.1:<dev.conf's
// GAME_SERVER_PORT>/debug-mcp. MCP_BRIDGE_CALL_TIMEOUT_S (default
// 300) bounds one call; MCP_BRIDGE_RESTART_WAIT_S (default 20) is how long a call waits for a game that is restarting.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Bridge, START_HINT } from './lib/mcp-bridge-server.mjs';
import {
  SNAPSHOT_FILE,
  normalizeTools,
  offlineTools,
  readToolsFile,
  sameTools,
  snapshotBody,
  toolDiff,
  writeJsonAtomically,
} from './lib/mcp-tool-lists.mjs';
import { GameDownError, Upstream } from './lib/mcp-upstream.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The bridge's own arguments in .mcp.json (the server whose args name mcp-bridge.mjs), for the CLI modes. */
export function mcpJsonArgs(root) {
  try {
    const servers = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers ?? {};
    const bridge = Object.values(servers).find((server) => server.args?.some((arg) => arg.endsWith('mcp-bridge.mjs')));
    return bridge ? bridge.args.slice(bridge.args.findIndex((arg) => arg.endsWith('mcp-bridge.mjs')) + 1) : [];
  } catch {
    return [];
  }
}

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
  // The CLI modes reach the game where Claude Code's bridge does: .mcp.json's --url and --name, unless given.
  if (!options.url && options.mode !== 'serve') {
    const configured = parseArgs(mcpJsonArgs(options.root), options.root);
    options.url = configured.url;
    if (!argv.includes('--name')) options.name = configured.name;
  }
  if (!options.url) {
    const port = devConfPort(options.root);
    if (!port) throw new Error('no --url, and dev.conf has no GAME_SERVER_PORT');
    options.url = `http://127.0.0.1:${port}/debug-mcp`;
  }
  checkLoopbackUrl(options.url);
  return options;
}

const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]'];

/** The bridge only ever talks to this machine's debug MCP over plain HTTP: anything else is refused at start. */
export function checkLoopbackUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`--url ${url} isn't a URL`);
  }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTNAMES.includes(parsed.hostname)) {
    throw new Error(`--url ${url} isn't http:// on 127.0.0.1, localhost or [::1]; the bridge only calls this machine`);
  }
}

function serve(options) {
  const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const bridge = new Bridge({ ...options, write });
  // A message from Claude Code waits for the first contact with the game, so the first tools/list is the best known.
  const ready = bridge.start().catch((error) => bridge.log(`start: ${error.message}`));
  process.on('uncaughtException', (error) => bridge.log(`uncaught: ${error.stack ?? error}`));
  process.on('unhandledRejection', (error) => bridge.log(`unhandled: ${error?.stack ?? error}`));
  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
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
