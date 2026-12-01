// The bridge's MCP server side, for scripts/mcp-bridge.mjs: what it answers Claude Code, and how it follows the game.
// Node's built-ins only. Template-owned.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CACHE_FILE, normalizeTools, offlineTools, sameTools, writeJsonAtomically } from './mcp-tool-lists.mjs';
import { BRIDGE_VERSION, GameDownError, PROTOCOL_VERSIONS, Upstream } from './mcp-upstream.mjs';

const STATUS_TOOL = 'debug_mcp_status';
export const START_HINT = 'Start it with ./dev.sh (./dev.sh status says what runs, ./dev.sh logs why it stopped)';

const seconds = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value * 1000 : fallback * 1000;
};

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
        description: [
          `Whether the game's debug MCP (${this.upstream.url}) answers.`,
          `The game's own debug tools appear here once it has run. ${START_HINT}.`,
        ].join(' '),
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
    const again = 'then call the tool again. The tools stay connected; no restart of Claude Code is needed.';
    if (existsSync(join(this.root, '.dev', 'server.pid'))) {
      return [
        `The game doesn't answer yet: its debug MCP at ${this.upstream.url} gave ${reason}.`,
        './dev.sh has started it, so it may still be starting: ./dev.sh wait waits until it is ready (./dev.sh logs',
        `says why if it failed), ${again}`,
      ].join(' ');
    }
    return `The game isn't running: its debug MCP at ${this.upstream.url} gave ${reason}. ${START_HINT}, ${again}`;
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
          instructions: [
            `${this.name}: the game's debug tools, always connected. Each call goes to the running game; if the`,
            `game isn't running, the call says so. ${START_HINT}. Never conclude a tool is missing because the`,
            'game is down.',
          ].join(' '),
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
