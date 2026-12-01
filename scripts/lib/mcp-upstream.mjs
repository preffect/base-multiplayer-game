// The game's debug MCP over streamable HTTP, for scripts/mcp-bridge.mjs. Node's built-ins only. Template-owned.

export const BRIDGE_VERSION = '1.0.0';
/** The MCP protocol versions the bridge speaks, newest first. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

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
        // A redirect would re-send the call (tool name and arguments) to wherever it points: refused.
        redirect: 'error',
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (/redirect/i.test(String(error?.cause?.message ?? error?.message))) {
        throw new Error(`${this.url} answered with a redirect, which the bridge never follows`);
      }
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
