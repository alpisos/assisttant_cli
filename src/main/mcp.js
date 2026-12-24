import { randomBytes } from 'node:crypto';
import http from 'node:http';

export const SERVER = 'assistttant';
export const PREFIX = `mcp__${SERVER}__`;

/**
 * A Model Context Protocol server on 127.0.0.1 that gives Claude Code the
 * app's own tools. Each task gets its own secret address, so a call always
 * reaches the chat that started it and nothing else on the computer can use it.
 * Only what Claude Code needs is implemented: JSON responses over HTTP POST.
 */
export class McpBridge {
  /** tools: [{ name, description, input_schema }] */
  constructor(tools) {
    this.tools = tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema }));
    this.sessions = new Map();
    this.server = null;
    this.port = 0;
  }

  async start() {
    if (this.server) return;
    this.server = http.createServer((req, res) => this.#handle(req, res));
    // A call can wait a long time for the user to approve it.
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60_000;
    this.server.keepAliveTimeout = 120_000;
    await new Promise((ok, fail) => { this.server.once('error', fail); this.server.listen(0, '127.0.0.1', () => ok(undefined)); });
    this.port = /** @type {import('node:net').AddressInfo} */ (this.server.address()).port;
  }

  close() { this.server?.close(); this.server = null; }

  /**
   * Opens an address for one task. call(name, args) -> { content, isError }.
   * Returns { config, close } where config is the --mcp-config JSON for Claude Code.
   */
  open(call) {
    const token = randomBytes(24).toString('hex');
    this.sessions.set(token, call);
    return {
      config: JSON.stringify({ mcpServers: { [SERVER]: { type: 'http', url: `http://127.0.0.1:${this.port}/mcp/${token}` } } }),
      close: () => this.sessions.delete(token),
    };
  }

  async #handle(req, res) {
    const token = /^\/mcp\/([0-9a-f]{48})$/.exec(req.url ?? '')?.[1];
    const call = token && this.sessions.get(token);
    if (!call) { res.writeHead(404).end(); return; }
    if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 20_000_000) { res.writeHead(413).end(); return; }
    }
    let msg;
    try { msg = JSON.parse(body); } catch { reply(res, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map((m) => this.#rpc(m, call)))).filter(Boolean);
      if (out.length) reply(res, out); else res.writeHead(202).end();
      return;
    }
    const out = await this.#rpc(msg, call);
    if (out) reply(res, out); else res.writeHead(202).end();
  }

  async #rpc(msg, call) {
    if (msg?.id === undefined || msg.id === null) return null; // a notification
    const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize':
        return ok({
          protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER, version: '1.0.0' },
        });
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: this.tools });
      case 'tools/call': {
        const { name, arguments: args = {} } = msg.params ?? {};
        try {
          return ok(await call(name, args));
        } catch (err) {
          return ok({ content: [{ type: 'text', text: String(err?.message || err) }], isError: true });
        }
      }
      default: return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
  }
}

function reply(res, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

/** Tool result content in the app's Messages API shape -> MCP content. */
export function toMcp(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content || '(empty)' }];
  return content.map((b) => {
    if (b.type === 'image') return { type: 'image', data: b.source.data, mimeType: b.source.media_type };
    if (b.type === 'document') {
      return { type: 'resource', resource: { uri: 'file:///document.pdf', mimeType: b.source.media_type, blob: b.source.data } };
    }
    return { type: 'text', text: b.text ?? '' };
  });
}
