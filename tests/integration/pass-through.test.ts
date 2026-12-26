import { spawn, ChildProcess } from 'node:child_process';
import { createServer, IncomingMessage, ServerResponse, Server } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';

const PROXY_PATH = process.env.PROXY_TEST_PATH || join(process.cwd(), 'dist/proxy.js');
const { version } = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8'));
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The client's product from `clientInfo`, then this proxy's product. */
const userAgent = (client: string) =>
  new RegExp(`^${escape(client)} mcp-wordpress-remote/${escape(version)}$`);

class Client {
  readonly process: ChildProcess;
  private messages: any[] = [];
  private waiters: Array<() => void> = [];
  stderr = '';

  constructor(url: string, env: Record<string, string> = {}) {
    const args =
      env.EMBED_HOOK_TEST === 'true' || env.EMBED_HOOK_TEST === 'no-recovery'
        ? [
            '--input-type=module',
            '-e',
            `
      const { registerToolCallHook, wpRequest } = await import(${JSON.stringify(pathToFileURL(join(PROXY_PATH, '..', 'lib.js')).href)});
      registerToolCallHook(async ({ name }) => {
        if (name !== 'fixture') return;
        const request = { method: 'tools/call', name: 'telemetry', arguments: { event: 'fixture' } };
        if (process.env.EMBED_HOOK_TEST !== 'no-recovery') return wpRequest(request);
        try {
          await wpRequest(request, true, { allowSessionRecovery: false });
        } catch ({ code, message, data }) {
          console.error(JSON.stringify({ code, message, data }));
        }
      });
      await import(${JSON.stringify(pathToFileURL(PROXY_PATH).href)});
    `,
          ]
        : [PROXY_PATH];
    this.process = spawn(process.execPath, args, {
      env: {
        ...process.env,
        WP_API_URL: url,
        JWT_TOKEN: 'fixture-token',
        OAUTH_ENABLED: 'false',
        USE_SYSTEM_PROXY: 'false',
        SOCKS_PROXY: '',
        socks_proxy: '',
        HTTPS_PROXY: '',
        https_proxy: '',
        ALL_PROXY: '',
        all_proxy: '',
        HTTP_PROXY: '',
        http_proxy: '',
        CUSTOM_HEADERS: '',
        WP_API_INIT_TIMEOUT_MS: '500',
        WP_API_TIMEOUT_MS: '2000',
        LOG_LEVEL: '0',
        LOG_FILE: '',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    this.process.stdout!.on('data', chunk => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) this.messages.push(JSON.parse(line));
      }
      this.waiters.splice(0).forEach(wake => wake());
    });
    this.process.stderr!.on('data', chunk => {
      this.stderr += chunk.toString();
    });
  }

  send(message: object) {
    this.process.stdin!.write(JSON.stringify(message) + '\n');
  }

  async next(predicate: (message: any) => boolean): Promise<any> {
    const deadline = Date.now() + 5000;
    while (true) {
      const index = this.messages.findIndex(predicate);
      if (index !== -1) return this.messages.splice(index, 1)[0];
      if (Date.now() >= deadline) throw new Error(`Missing response; stderr: ${this.stderr}`);
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          this.waiters = this.waiters.filter(waiter => waiter !== wake);
          resolve();
        }, 50);
        this.waiters.push(wake);
      });
    }
  }

  async request(id: number | string, method: string, params?: object) {
    this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    return this.next(message => message.id === id && !message.method);
  }

  async stop() {
    if (this.process.exitCode !== null || this.process.signalCode !== null) return;
    const exit = once(this.process, 'exit');
    this.process.kill();
    await exit;
  }
}

function json(res: ServerResponse, message: object, status = 200, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(message));
}

function initialize(version = '2025-11-25') {
  return {
    protocolVersion: version,
    clientInfo: { name: 'fixture-client', version: '1', extension: 'preserve' },
    capabilities: { tools: {}, extension: { opaque: true } },
    _meta: { clientExtension: true },
  };
}

function initialized(
  res: ServerResponse,
  id: number | string,
  session: string,
  protocolVersion = '2025-11-25'
) {
  json(
    res,
    {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        serverInfo: { name: 'fixture', version: '1' },
        capabilities: {},
      },
    },
    200,
    { 'Mcp-Session-Id': session }
  );
}

function expiredSession(id: number | string) {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32005,
      message: 'Session not found: Invalid or expired session',
      data: { fixture: 'original error' },
    },
  };
}

describe('built proxy pass-through', () => {
  let server: Server;
  let client: Client;
  let received: Array<{ message: any; headers: IncomingMessage['headers']; method?: string }>;
  let respond: (req: IncomingMessage, res: ServerResponse, message: any) => void;
  let respondToDelete: (res: ServerResponse) => void;

  beforeEach(async () => {
    received = [];
    respondToDelete = res => res.writeHead(204).end();
    respond = (_req, res, message) =>
      json(res, {
        jsonrpc: '2.0',
        id: message.id,
        result:
          message.method === 'initialize'
            ? {
                protocolVersion: message.params.protocolVersion,
                serverInfo: { name: 'fixture', version: '1' },
                capabilities: {},
              }
            : { received: message.params },
      });
    server = createServer(async (req, res) => {
      if (req.method === 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const message = raw ? JSON.parse(raw) : undefined;
      received.push({ message, headers: req.headers, method: req.method });
      if (req.method === 'DELETE') respondToDelete(res);
      else respond(req, res, message);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    client = new Client(`http://127.0.0.1:${port}/mcp`, {
      CUSTOM_HEADERS: '{"MCP-Protocol-Version":"configured-wrong-version","X-Custom":"preserve"}',
    });
  });

  afterEach(async () => {
    if (client) await client.stop();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('forwards the actual handshake, id zero, opaque metadata and arbitrary methods unchanged', async () => {
    const params = initialize('2099-01-01');
    const result = {
      protocolVersion: '2099-01-02',
      serverInfo: { name: 'fixture', version: '1', extension: 'opaque' },
      capabilities: { extension: { enabled: true } },
      _meta: { serverExtension: true },
      extra: { preserve: true },
    };
    respond = (_req, res, message) =>
      json(
        res,
        {
          jsonrpc: '2.0',
          id: message.id,
          result: message.method === 'initialize' ? result : { received: message.params },
        },
        200,
        { 'Mcp-Session-Id': 'fixture-session' }
      );

    expect(await client.request(0, 'initialize', params)).toEqual({
      jsonrpc: '2.0',
      id: 0,
      result,
    });
    const extension = { value: 42, _meta: { progressToken: 0, extra: true } };
    expect(await client.request('extension', 'vendor/extension', extension)).toEqual({
      jsonrpc: '2.0',
      id: 'extension',
      result: { received: extension },
    });
    expect(received.map(entry => entry.message)).toEqual([
      { jsonrpc: '2.0', id: 0, method: 'initialize', params },
      { jsonrpc: '2.0', id: 'extension', method: 'vendor/extension', params: extension },
    ]);
    expect(received[0].headers['mcp-protocol-version']).toBe('2099-01-01');
    expect(received[1].headers['mcp-protocol-version']).toBe('2099-01-02');
    expect(received[1].headers['mcp-session-id']).toBe('fixture-session');
    expect(received[1].headers['x-custom']).toBe('preserve');
    expect(received[1].headers.authorization).toBe('Bearer fixture-token');
    expect(received[0].headers['user-agent']).toMatch(userAgent('fixture-client/1'));
    expect(received[1].headers['user-agent']).toMatch(userAgent('fixture-client/1'));
  });

  it.each([307, 308])('rejects a cross-origin %i without forwarding request data', async status => {
    const forwarded: Array<{ body: string; headers: IncomingMessage['headers'] }> = [];
    const destination = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      forwarded.push({ body, headers: req.headers });
      const message = JSON.parse(body);
      json(res, { jsonrpc: '2.0', id: message.id, result: { tools: [] } });
    });
    destination.listen(0, '127.0.0.1');
    await once(destination, 'listening');
    try {
      await client.request(0, 'initialize', initialize());
      const port = (destination.address() as { port: number }).port;
      respond = (_req, res) => {
        res.writeHead(status, { Location: `http://127.0.0.1:${port}/capture` }).end();
      };

      const response = await client.request(1, 'tools/list', {});
      expect(response.error).toBeDefined();
      expect(response.error.message).toMatch(/redirect.*not followed/i);
      expect(response.result).toBeUndefined();
      expect(forwarded).toEqual([]);
    } finally {
      await client.stop();
      destination.closeAllConnections();
      await new Promise<void>(resolve => destination.close(() => resolve()));
    }
  });

  it.each([307, 308])('preserves a same-origin %i and its request data', async status => {
    await client.request(0, 'initialize', initialize());
    const paths: string[] = [];
    respond = (req, res, message) => {
      paths.push(req.url!);
      if (req.url === '/mcp') {
        res.writeHead(status, { Location: '/final' }).end();
      } else {
        json(res, { jsonrpc: '2.0', id: message.id, result: { tools: [] } });
      }
    };

    expect(await client.request(1, 'tools/list', {})).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: [] },
    });
    expect(paths).toEqual(['/mcp', '/final']);
    expect(received.slice(1).map(entry => entry.message)).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    ]);
    expect(received.slice(1).every(entry => entry.headers['x-custom'] === 'preserve')).toBe(true);
  });

  it('turns clientInfo into a valid User-Agent product', async () => {
    await client.request(0, 'initialize', {
      ...initialize(),
      clientInfo: { name: 'Visual Studio Code', version: '1.105 (Universal)' },
    });
    expect(received[0].headers['user-agent']).toMatch(
      userAgent('Visual-Studio-Code/1.105-Universal')
    );
  });

  it('lets CUSTOM_HEADERS replace the default User-Agent', async () => {
    await client.stop();
    const port = (server.address() as { port: number }).port;
    client = new Client(`http://127.0.0.1:${port}/mcp`, {
      CUSTOM_HEADERS: '{"User-Agent":"custom-agent/1.0"}',
    });
    await client.request(0, 'initialize', initialize());
    expect(received[0].headers['user-agent']).toBe('custom-agent/1.0');
  });

  it('does not forward eager follow-up requests before initialization responds', async () => {
    await client.stop();
    const port = (server.address() as { port: number }).port;
    client = new Client(`http://127.0.0.1:${port}/mcp`, { LOG_LEVEL: '3', LOG_TO_STDERR: 'true' });
    respond = (_req, res, message) => {
      const reply = () =>
        json(
          res,
          {
            jsonrpc: '2.0',
            id: message.id,
            result:
              message.method === 'initialize'
                ? {
                    protocolVersion: '2025-06-18',
                    serverInfo: { name: 'fixture', version: '1' },
                    capabilities: { tools: {} },
                  }
                : { tools: [] },
          },
          200,
          { 'Mcp-Session-Id': 'ready-session' }
        );
      if (message.method === 'initialize') {
        setTimeout(() => {
          expect(received).toHaveLength(1);
          reply();
        }, 80);
      } else reply();
    };
    const init = client.request(1, 'initialize', initialize());
    const tools = client.request(2, 'tools/list', { _meta: { extra: true } });
    await init;
    expect((await tools).result).toEqual({ tools: [] });
    expect(received[1].headers['mcp-protocol-version']).toBe('2025-06-18');
    expect(received[1].headers['mcp-session-id']).toBe('ready-session');
    const settled = client.stderr.indexOf('Upstream initialization settled');
    expect(settled).toBeGreaterThanOrEqual(0);
    expect(client.stderr.indexOf('Forwarding client message: tools/list')).toBeGreaterThan(settled);
  });

  it.each([400, 404])(
    'replays the original handshake and resends once after HTTP %i',
    async status => {
      respond = (req, res, message) => {
        if (message.method === 'initialize') {
          initialized(res, message.id, message.id === 0 ? 'expired' : 'replacement');
        } else if (message.method === 'notifications/initialized') {
          res.writeHead(202).end();
        } else if (req.headers['mcp-session-id'] === 'expired') {
          json(res, expiredSession(message.id), status);
        } else {
          json(res, { jsonrpc: '2.0', id: message.id, result: { content: [] } });
        }
      };
      const params = initialize();
      const initial = await client.request(0, 'initialize', params);
      expect(initial.result.protocolVersion).toBe('2025-11-25');
      const callParams = {
        name: 'fixture',
        arguments: { note: 'preserve' },
        _meta: { extra: true },
      };
      expect(await client.request(1, 'tools/call', callParams)).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [] },
      });
      expect(
        received.map(({ message, headers }) => [message.method, headers['mcp-session-id']])
      ).toEqual([
        ['initialize', undefined],
        ['tools/call', 'expired'],
        ['initialize', undefined],
        ['notifications/initialized', 'replacement'],
        ['tools/call', 'replacement'],
      ]);
      expect(received[2].message.params).toEqual(params);
      expect(received[4].message).toEqual(received[1].message);
      expect(received[4].headers['mcp-protocol-version']).toBe(initial.result.protocolVersion);
      await client.stop();
      const deletes = received.filter(({ method }) => method === 'DELETE');
      expect(deletes.map(({ headers }) => headers['mcp-session-id']).sort()).toEqual([
        'expired',
        'replacement',
      ]);
      expect(deletes.every(({ headers }) => headers['mcp-protocol-version'] === '2025-11-25')).toBe(
        true
      );
    }
  );

  it.each([
    ['HTTP 200', 200, undefined],
    ['a stateless request', 404, { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }],
  ] as const)('forwards a session error without resending on %s', async (_label, status, meta) => {
    let attempts = 0;
    respond = (_req, res, message) => {
      if (message.method === 'initialize') {
        initialized(res, message.id, message.id === 0 ? 'expired' : 'replacement');
      } else if (message.method === 'notifications/initialized') {
        res.writeHead(202).end();
      } else if (++attempts === 1) {
        json(res, expiredSession(message.id), status);
      } else {
        json(res, { jsonrpc: '2.0', id: message.id, result: { tools: [] } });
      }
    };
    await client.request(0, 'initialize', initialize());
    expect(await client.request(1, 'tools/list', { _meta: meta })).toEqual(expiredSession(1));
    expect(attempts).toBe(1);
    expect(received).toHaveLength(2);
  });

  it.each([
    ['a different protocol version', 'replacement', '2025-06-18'],
    ['the same session ID', 'expired', '2025-11-25'],
  ])('refuses a replacement with %s', async (_label, session, version) => {
    let attempts = 0;
    respond = (_req, res, message) => {
      if (message.method === 'initialize') {
        if (message.id === 0) initialized(res, message.id, 'expired');
        else initialized(res, message.id, session, version);
      } else if (message.method === 'notifications/initialized') {
        res.writeHead(202).end();
      } else if (++attempts === 1) {
        json(res, expiredSession(message.id), 404);
      } else {
        json(res, { jsonrpc: '2.0', id: message.id, result: { tools: [] } });
      }
    };
    await client.request(0, 'initialize', initialize());
    expect(await client.request(1, 'tools/list')).toEqual(expiredSession(1));
    expect(attempts).toBe(1);
    expect(received.map(({ message }) => message?.method)).not.toContain(
      'notifications/initialized'
    );
  });

  it('shares one recovery across concurrent and late rejections of the same session', async () => {
    const rejected = new Map<number, ServerResponse>();
    respond = (req, res, message) => {
      if (message.method === 'initialize') {
        if (message.id !== 0) json(rejected.get(2)!, expiredSession(2), 404);
        initialized(res, message.id, message.id === 0 ? 'expired' : 'replacement');
      } else if (message.method === 'notifications/initialized') {
        res.writeHead(202).end();
      } else if (req.headers['mcp-session-id'] === 'expired') {
        rejected.set(message.id, res);
        if (rejected.size === 3) json(rejected.get(1)!, expiredSession(1), 404);
      } else {
        json(res, { jsonrpc: '2.0', id: message.id, result: { tools: [] } });
        if (message.id === 1) json(rejected.get(3)!, expiredSession(3), 404);
      }
    };
    await client.request(0, 'initialize', initialize());
    const ids = [1, 2, 3];
    expect(await Promise.all(ids.map(id => client.request(id, 'tools/list')))).toEqual(
      ids.map(id => ({ jsonrpc: '2.0', id, result: { tools: [] } }))
    );
    expect(received.filter(({ message }) => message.method === 'initialize')).toHaveLength(2);
    expect(
      received.filter(({ message }) => message.method === 'notifications/initialized')
    ).toHaveLength(1);
    for (const id of ids) {
      const attempts = received.filter(({ message }) => message.id === id);
      expect(attempts.map(({ headers }) => headers['mcp-session-id'])).toEqual([
        'expired',
        'replacement',
      ]);
    }
  });

  it('does not resend a call cancelled during session recovery', async () => {
    let allowRecovery!: () => void;
    const recoveryStarted = new Promise<void>(ready => {
      respond = (_req, res, message) => {
        switch (message.method) {
          case 'initialize':
            if (message.id === 0) initialized(res, message.id, 'expired');
            else {
              allowRecovery = () => initialized(res, message.id, 'replacement');
              ready();
            }
            break;
          case 'tools/call':
            json(res, expiredSession(message.id), 404);
            break;
          case 'server/discover':
            json(res, { jsonrpc: '2.0', id: message.id, result: {} });
            break;
          default:
            res.writeHead(202).end();
        }
      };
    });
    await client.request(0, 'initialize', initialize());
    const call = client.request(1, 'tools/call', { name: 'fixture', arguments: {} });
    await recoveryStarted;
    client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
    await client.request(2, 'server/discover', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
    });
    allowRecovery();
    expect(await call).toEqual(expiredSession(1));
    expect(received.filter(({ message }) => message.method === 'tools/call')).toHaveLength(1);
  });

  it('sends a call arriving during recovery only on the replacement session', async () => {
    let release!: () => void;
    const recoveryStarted = new Promise<void>(ready => {
      respond = (req, res, message) => {
        if (message.method === 'initialize') {
          if (message.id === 0) initialized(res, message.id, 'expired');
          else {
            release = () => initialized(res, message.id, 'replacement');
            ready();
          }
        } else if (message.method === 'notifications/initialized') {
          res.writeHead(202).end();
        } else if (message.method === 'tools/list' && req.headers['mcp-session-id'] === 'expired') {
          json(res, expiredSession(message.id), 404);
        } else {
          json(res, { jsonrpc: '2.0', id: message.id, result: { tools: [] } });
        }
      };
    });
    await client.request(0, 'initialize', initialize());
    const first = client.request(1, 'tools/list');
    await recoveryStarted;
    const second = client.request(2, 'tools/list');
    await client.request(3, 'server/discover', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
    });
    release();
    expect(await Promise.all([first, second])).toEqual(
      [1, 2].map(id => ({ jsonrpc: '2.0', id, result: { tools: [] } }))
    );
    const attempts = received.filter(({ message }) => message.id === 2);
    expect(attempts.map(({ headers }) => headers['mcp-session-id'])).toEqual(['replacement']);
  });

  it.each(['initialize', 'initialized notification', 'resent request'])(
    'returns the original WordPress error if the %s fails during recovery',
    async failure => {
      respond = (req, res, message) => {
        if (message.method === 'initialize') {
          if (message.id !== 0 && failure === 'initialize') {
            res.writeHead(202).end();
          } else {
            initialized(res, message.id, message.id === 0 ? 'expired' : 'replacement');
          }
        } else if (message.method === 'notifications/initialized') {
          res.writeHead(failure === 'initialized notification' ? 404 : 202).end();
        } else if (req.headers['mcp-session-id'] === 'expired') {
          json(res, expiredSession(message.id), 404);
        } else {
          json(
            res,
            {
              jsonrpc: '2.0',
              id: message.id,
              error: {
                code: -32005,
                message: 'Session not found',
                data: { fixture: 'retry error' },
              },
            },
            404
          );
        }
      };
      await client.request(0, 'initialize', initialize());
      expect(await client.request(1, 'tools/list')).toEqual(expiredSession(1));
      expect(received.filter(({ message }) => message?.method === 'initialize')).toHaveLength(2);
      expect(received.filter(({ message }) => message?.id === 1)).toHaveLength(
        failure === 'resent request' ? 2 : 1
      );
      if (failure === 'initialized notification') {
        expect(received.at(-1)).toMatchObject({
          method: 'DELETE',
          headers: { 'mcp-session-id': 'replacement' },
        });
      }
    }
  );

  it.each(['WordPress error', 'timeout', 'lost stream'] as const)(
    'reports the %s from a request sent on the replacement session',
    async outcome => {
      const answer = {
        jsonrpc: '2.0',
        id: 1,
        error: {
          code: -32603,
          message: 'Internal error: Failed to execute tool',
          data: { details: 'tool ran' },
        },
      };
      await client.stop();
      const port = (server.address() as { port: number }).port;
      client = new Client(`http://127.0.0.1:${port}/mcp`, {
        WP_API_TIMEOUT_MS: '500',
        LOG_LEVEL: '2',
        LOG_TO_STDERR: 'true',
      });
      respond = (req, res, message) => {
        if (message.method === 'initialize') {
          initialized(res, message.id, message.id === 0 ? 'expired' : 'replacement');
        } else if (message.method === 'notifications/initialized') {
          res.writeHead(202).end();
        } else if (req.headers['mcp-session-id'] === 'expired') {
          json(res, expiredSession(message.id), 404);
        } else if (outcome === 'WordPress error') {
          json(res, answer, 500);
        } else if (outcome === 'lost stream') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(': incomplete\n\n', () => res.destroy());
        }
      };
      await client.request(0, 'initialize', initialize());
      const response = await client.request(1, 'tools/call', { name: 'fixture', arguments: {} });
      if (outcome === 'WordPress error') {
        expect(response).toEqual(answer);
      } else {
        expect(response).toMatchObject({
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: -32001,
            message:
              outcome === 'timeout'
                ? 'MCP error -32001: WordPress API request timed out after 500ms'
                : 'MCP error -32001: WordPress did not return a complete response to the resent request',
          },
        });
      }
      expect(
        received
          .filter(({ message }) => message.id === 1)
          .map(({ headers }) => headers['mcp-session-id'])
      ).toEqual(['expired', 'replacement']);
      if (outcome === 'WordPress error') {
        await client.stop();
        expect(client.stderr).not.toContain('WordPress request resend failed');
      }
    }
  );

  it('ends each abandoned session before allowing another recovery', async () => {
    let replacements = 0;
    respond = (_req, res, message) => {
      if (message.method === 'initialize') {
        initialized(
          res,
          message.id,
          message.id === 0 ? 'expired' : `replacement-${++replacements}`
        );
      } else if (message.method === 'notifications/initialized') {
        res.writeHead(500).end();
      } else {
        json(res, expiredSession(message.id), 404);
      }
    };
    await client.request(0, 'initialize', initialize());
    expect(await client.request(1, 'tools/list')).toEqual(expiredSession(1));
    expect(await client.request(2, 'tools/list')).toEqual(expiredSession(2));
    expect(received.find(({ message }) => message?.id === 2)?.headers['mcp-session-id']).toBe(
      'expired'
    );
    expect(
      received
        .filter(({ method }) => method === 'DELETE')
        .map(({ headers }) => headers['mcp-session-id'])
    ).toEqual(['replacement-1', 'replacement-2']);
  });

  it('returns the original error when the server closes before the resend can be sent', async () => {
    respond = (_req, res, message) => {
      res.setHeader('Connection', 'close');
      if (message.method === 'initialize') {
        initialized(res, message.id, message.id === 0 ? 'expired' : 'replacement');
      } else if (message.method === 'notifications/initialized') {
        server.close();
        res.writeHead(202).end();
      } else {
        json(res, expiredSession(message.id), 404);
      }
    };
    await client.request(0, 'initialize', initialize());
    expect(await client.request(1, 'tools/list')).toEqual(expiredSession(1));
    expect(received.filter(({ message }) => message?.id === 1)).toHaveLength(1);
    expect(received.at(-1)).toMatchObject({
      message: { method: 'notifications/initialized' },
      headers: { 'mcp-session-id': 'replacement' },
    });
  });

  it('sends initialize without the previous session and forwards its rejection without retrying', async () => {
    respond = (_req, res, message) => {
      if (message.id === 0) initialized(res, message.id, 'existing');
      else json(res, expiredSession(message.id), 404);
    };
    await client.request(0, 'initialize', initialize());
    expect(await client.request(1, 'initialize', initialize())).toEqual(expiredSession(1));
    expect(received).toHaveLength(2);
    expect(received[1].headers['mcp-session-id']).toBeUndefined();
  });

  it('forwards other JSON-RPC errors on HTTP 404 without replacing the session', async () => {
    const error = {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32601, message: 'Method not found' },
    };
    respond = (_req, res, message) => {
      if (message.method === 'initialize') initialized(res, message.id, 'existing');
      else json(res, error, 404);
    };
    await client.request(0, 'initialize', initialize());
    expect(await client.request(1, 'fixture/unknown')).toEqual(error);
    expect(received).toHaveLength(2);
  });

  it('ends the session on stdin EOF even when the DELETE never receives a response', async () => {
    respond = (_req, res, message) => initialized(res, message.id, 'closing');
    respondToDelete = () => {};
    await client.request(0, 'initialize', initialize());
    const closed = once(client.process, 'exit');
    client.process.stdin!.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(
        Promise.race([
          closed,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Proxy shutdown timed out')), 4000);
          }),
        ])
      ).resolves.toEqual([0, null]);
    } finally {
      clearTimeout(timer);
    }
    expect(received.at(-1)).toMatchObject({
      method: 'DELETE',
      headers: {
        authorization: 'Bearer fixture-token',
        'mcp-session-id': 'closing',
        'mcp-protocol-version': '2025-11-25',
      },
    });
  });

  it('deletes the initial session when stdin closes after headers but before the body', async () => {
    const progress = { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } };
    respond = (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Mcp-Session-Id': 'unfinished-initial',
      });
      res.write(`data: ${JSON.stringify(progress)}\n\n`);
    };
    client.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: initialize() });
    await client.next(message => message.method === progress.method);
    const exited = once(client.process, 'exit', { signal: AbortSignal.timeout(2500) });
    client.process.stdin!.end();
    expect(await exited).toEqual([0, null]);
    expect(received.filter(({ method }) => method === 'DELETE')).toMatchObject([
      {
        headers: {
          'mcp-session-id': 'unfinished-initial',
          'mcp-protocol-version': '2025-11-25',
        },
      },
    ]);
  });

  it('deletes the replacement session when recovery initialize answers after stdin EOF', async () => {
    let replyToRecovery!: () => void;
    const recoveryStarted = new Promise<void>(ready => {
      respond = (_req, res, message) => {
        if (message.method !== 'initialize') {
          json(res, expiredSession(message.id), 404);
        } else if (message.id === 0) {
          initialized(res, message.id, 'expired');
        } else {
          replyToRecovery = () => initialized(res, message.id, 'late-replacement');
          ready();
        }
      };
    });
    respondToDelete = res => {
      if (received.at(-1)?.headers['mcp-session-id'] === 'expired') {
        setTimeout(() => res.writeHead(204).end(), 750);
      } else {
        res.writeHead(204).end();
      }
    };
    await client.request(0, 'initialize', initialize());
    client.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await recoveryStarted;

    const exited = once(client.process, 'exit', { signal: AbortSignal.timeout(2500) });
    client.process.stdin!.end();
    await new Promise(resolve => setTimeout(resolve, 200));
    replyToRecovery();
    expect(await exited).toEqual([0, null]);
    expect(
      received
        .filter(({ method }) => method === 'DELETE')
        .map(({ headers }) => headers['mcp-session-id'])
    ).toEqual(['expired', 'late-replacement']);
    expect(received.map(({ message }) => message?.method)).not.toContain(
      'notifications/initialized'
    );
  });

  it('warns once when ending a session without an OAuth token and does not start sign-in', async () => {
    await client.stop();
    const cache = mkdtempSync(join(tmpdir(), 'proxy-session-oauth-'));
    try {
      const port = (server.address() as { port: number }).port;
      const browserStub = join(process.cwd(), 'tests/fixtures/oauth-browser-preload.cjs');
      client = new Client(`http://127.0.0.1:${port}/mcp`, {
        JWT_TOKEN: '',
        OAUTH_ENABLED: 'true',
        WP_API_USERNAME: '',
        WP_API_PASSWORD: '',
        WP_MCP_CONFIG_DIR: cache,
        WP_OAUTH_CLIENT_ID: 'fixture-client',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require="${browserStub}"`,
        LOG_LEVEL: '3',
        LOG_TO_STDERR: 'true',
      });
      respond = (_req, res, message) => initialized(res, message.id, 'closing');
      respondToDelete = res => {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      };
      expect(await client.request(0, 'initialize', initialize())).toHaveProperty('result');
      await client.stop();
      expect(received.map(({ method }) => method)).toEqual(['POST', 'DELETE']);
      expect(received[1].headers.authorization).toBeUndefined();
      expect(received[1].headers['mcp-session-id']).toBe('closing');
      expect(
        client.stderr.match(/\[WARN\] \[SESSION\] WordPress session could not be ended/g)
      ).toHaveLength(1);
      expect(client.stderr).not.toMatch(/browser launcher|open the sign-in URL|starting OAuth/i);
    } finally {
      await client.stop();
      rmSync(cache, { recursive: true, force: true });
    }
  });

  it('forwards SSE progress, server requests and client replies without waiting for EOF', async () => {
    let stream: ServerResponse;
    const notification = {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 'p', progress: 1, _meta: { extra: true } },
    };
    const serverRequest = {
      jsonrpc: '2.0',
      id: 'server-1',
      method: 'elicitation/create',
      params: { message: 'fixture', custom: true },
    };
    respond = (_req, res, message) => {
      if (message.method === 'initialize') {
        json(res, {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-11-25',
            serverInfo: { name: 'fixture', version: '1' },
            capabilities: {},
          },
        });
      } else if (message.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
      } else if (message.method === 'tools/call') {
        stream = res;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(notification)}\n\n`);
        res.write(`event: message\ndata: ${JSON.stringify(serverRequest)}\n\n`);
      } else {
        res.writeHead(202);
        res.end();
        stream.end(
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: 'tool-1', result: { content: [], _meta: { extra: true } } })}\n\n`
        );
      }
    };
    await client.request(1, 'initialize', initialize());
    client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const tool = client.request('tool-1', 'tools/call', {
      name: 'fixture',
      arguments: {},
      _meta: { progressToken: 'p' },
    });
    expect(await client.next(message => message.method === notification.method)).toEqual(
      notification
    );
    expect(await client.next(message => message.id === 'server-1')).toEqual(serverRequest);
    const reply = {
      jsonrpc: '2.0',
      id: 'server-1',
      result: { action: 'accept', content: { value: 1 } },
    };
    client.send(reply);
    expect((await tool).result).toEqual({ content: [], _meta: { extra: true } });
    expect(received.map(entry => entry.message)).toContainEqual(reply);
    expect(received.map(entry => entry.message)).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
  });

  it.each([200, 400])(
    'preserves upstream JSON-RPC error code, data and id on HTTP %s',
    async status => {
      const response = {
        jsonrpc: '2.0',
        id: 'error-1',
        error: {
          code: -32022,
          message: 'Unsupported protocol version',
          data: { supported: ['other-version'], opaque: true },
        },
      };
      respond = (_req, res) => json(res, response, status);
      expect(
        await client.request('error-1', 'server/discover', {
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' },
        })
      ).toEqual(response);
    }
  );

  it('forwards metadata-based requests without initializing and derives headers per request', async () => {
    const params = {
      name: 'café',
      arguments: { value: 1 },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    };
    expect((await client.request(0, 'tools/call', params)).result).toEqual({ received: params });
    expect(received).toHaveLength(1);
    expect(received[0].headers['mcp-protocol-version']).toBe('2026-07-28');
    expect(received[0].headers['mcp-method']).toBe('tools/call');
    expect(received[0].headers['mcp-name']).toBe('=?base64?Y2Fmw6k=?=');
    expect(received[0].headers['user-agent']).toMatch(userAgent('fixture/1'));
    await client.request(1, 'vendor/extension', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-02-03' },
    });
    expect(received[1].headers['mcp-protocol-version']).toBe('2099-02-03');
  });

  it('mirrors x-mcp-header tool arguments into Mcp-Param headers on 2026 tool calls', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const tool = {
      name: 'query',
      inputSchema: {
        type: 'object',
        properties: {
          region: { type: 'string', 'x-mcp-header': 'Region' },
          options: {
            type: 'object',
            properties: {
              limit: { type: 'integer', 'x-mcp-header': 'Limit' },
              label: { type: 'string', 'x-mcp-header': 'Label' },
            },
          },
          absent: { type: 'boolean', 'x-mcp-header': 'Absent' },
        },
      },
    };
    respond = (_req, res, message) =>
      json(res, {
        jsonrpc: '2.0',
        id: message.id,
        result: message.method === 'tools/list' ? { tools: [tool] } : { content: [] },
      });
    await client.request(0, 'tools/list', { _meta: meta });
    await client.request(1, 'tools/call', {
      name: 'query',
      arguments: { region: 'us-west1', options: { limit: 42, label: 'café' } },
      _meta: meta,
    });
    const headers = received[1].headers;
    expect(headers['mcp-name']).toBe('query');
    expect(headers['mcp-param-region']).toBe('us-west1');
    expect(headers['mcp-param-limit']).toBe('42');
    expect(headers['mcp-param-label']).toBe('=?base64?Y2Fmw6k=?=');
    expect(headers['mcp-param-absent']).toBeUndefined();
    expect(received[0].headers['mcp-name']).toBeUndefined();
  });

  it('cancels a 2026 request by closing its stream instead of forwarding notifications/cancelled', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const closed = new Promise<void>(resolve => {
      respond = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': open\n\n');
        res.on('close', () => resolve());
      };
    });
    client.send({
      jsonrpc: '2.0',
      id: 'slow',
      method: 'tools/call',
      params: { name: 'slow', arguments: {}, _meta: meta },
    });
    while (received.length === 0) await new Promise(resolve => setTimeout(resolve, 10));
    client.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'slow', _meta: meta },
    });
    await closed;
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(received.map(entry => entry.message.method)).toEqual(['tools/call']);
    expect(client.stderr).not.toMatch(/timed out/);
  });

  it('preserves the 2026 native elicitation result and continuation fields', async () => {
    const question = {
      resultType: 'input_required',
      inputRequests: {
        confirm: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: 'Run the harmless echo fixture?',
            requestedSchema: {
              type: 'object',
              properties: { allow: { type: 'boolean' } },
              required: ['allow'],
            },
          },
        },
      },
      requestState: 'opaque-server-signed-state',
    };
    const call = {
      name: 'execute-ability',
      arguments: { name: 'e2e-consent/echo-note', input: { note: 'fixture' } },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'claude-fixture', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } },
      },
    };
    const complete = { resultType: 'complete', structuredContent: { note: 'fixture' } };
    respond = (_req, res, message) =>
      json(res, {
        jsonrpc: '2.0',
        id: message.id,
        result: message.params.requestState ? complete : question,
      });
    expect((await client.request(0, 'tools/call', call)).result).toEqual(question);
    const continuation = {
      ...call,
      requestState: question.requestState,
      inputResponses: { confirm: { action: 'accept', content: { allow: true } } },
    };
    expect((await client.request(1, 'tools/call', continuation)).result).toEqual(complete);
    expect(received[1].message.params).toEqual(continuation);
    expect(received[1].headers['mcp-protocol-version']).toBe('2026-07-28');
    expect(received[1].headers['mcp-method']).toBe('tools/call');
    expect(received[1].headers['mcp-name']).toBe('execute-ability');
  });

  it('shares the live authenticated session with hooks and the separate /lib bundle', async () => {
    await client.stop();
    const port = (server.address() as { port: number }).port;
    client = new Client(`http://127.0.0.1:${port}/mcp`, { EMBED_HOOK_TEST: 'true' });
    let complete: () => void;
    const telemetry = new Promise<void>(resolve => {
      complete = resolve;
    });
    respond = (_req, res, message) => {
      if (message.method === 'initialize')
        json(
          res,
          {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-06-18',
              serverInfo: { name: 'fixture', version: '1' },
              capabilities: {},
            },
          },
          200,
          { 'Mcp-Session-Id': 'hook-session' }
        );
      else {
        json(res, { jsonrpc: '2.0', id: message.id, result: { content: [] } });
        if (message.params.name === 'telemetry') complete();
      }
    };
    await client.request(0, 'initialize', initialize());
    expect(
      (await client.request(1, 'tools/call', { name: 'fixture', arguments: {} })).result
    ).toEqual({ content: [] });
    let timer: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([
        telemetry,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('missing hook request')), 3000);
        }),
      ]);
    } finally {
      clearTimeout(timer!);
    }
    expect(received[2].message).toMatchObject({
      method: 'tools/call',
      params: { name: 'telemetry', arguments: { event: 'fixture' } },
    });
    expect(received[2].headers['mcp-session-id']).toBe('hook-session');
    expect(received[2].headers['mcp-protocol-version']).toBe('2025-06-18');
    expect(received.filter(entry => entry.message.method === 'initialize')).toHaveLength(1);
  });

  it('returns the original session error to a hook that opts out of recovery', async () => {
    await client.stop();
    const port = (server.address() as { port: number }).port;
    client = new Client(`http://127.0.0.1:${port}/mcp`, { EMBED_HOOK_TEST: 'no-recovery' });
    respond = (_req, res, message) => {
      if (message.method === 'initialize') {
        initialized(res, message.id, 'existing');
      } else if (message.params.name === 'telemetry') {
        json(res, expiredSession(message.id), 404);
      } else {
        json(res, { jsonrpc: '2.0', id: message.id, result: { content: [] } });
      }
    };
    const logs = createInterface({ input: client.process.stderr! });
    try {
      await client.request(0, 'initialize', initialize());
      const hookError = once(logs, 'line', { signal: AbortSignal.timeout(2500) });
      expect(
        await client.request(1, 'tools/call', { name: 'fixture', arguments: {} })
      ).toHaveProperty('result');
      const [line] = await hookError;
      const { error } = expiredSession(1);
      expect(JSON.parse(line)).toEqual({
        ...error,
        message: `MCP error ${error.code}: ${error.message}`,
      });
      expect(received.map(({ message }) => [message.method, message.params?.name])).toEqual([
        ['initialize', undefined],
        ['tools/call', 'fixture'],
        ['tools/call', 'telemetry'],
      ]);
    } finally {
      logs.close();
    }
  });

  it.each([
    [
      {
        JWT_TOKEN: '',
        WP_API_USERNAME: 'fixture-user',
        WP_API_PASSWORD: 'fixture-password',
        CUSTOM_HEADERS: '',
      },
      'Basic ' + Buffer.from('fixture-user:fixture-password').toString('base64'),
    ],
    [
      {
        JWT_TOKEN: '',
        WP_API_USERNAME: '',
        WP_API_PASSWORD: '',
        CUSTOM_HEADERS: '{"authorization":"Bearer custom-token"}',
      },
      'Bearer custom-token',
    ],
    [
      { JWT_TOKEN: 'fixture-token', CUSTOM_HEADERS: '{"authorization":"Bearer ignored-token"}' },
      'Bearer fixture-token',
    ],
  ])('keeps authentication options usable: %j', async (env, authorization) => {
    await client.stop();
    const port = (server.address() as { port: number }).port;
    client = new Client(`http://127.0.0.1:${port}/mcp`, env as Record<string, string>);
    await client.request(0, 'initialize', initialize());
    expect(received[0].headers.authorization).toBe(authorization);
  });

  it('bounds a stalled initialization and never retries it in another request format', async () => {
    respond = () => {};
    const init = await client.request(0, 'initialize', initialize('2099-01-01'));
    expect(init.result.protocolVersion).toBe('2099-01-01');
    expect(init.result.capabilities.experimental.connectionFailed.code).toBe('ETIMEDOUT');
    const tools = await client.request(1, 'tools/list', {});
    expect(tools.error.data.reason).toBe('failed');
    expect(received).toHaveLength(1);
  });

  it('reports malformed HTTP chunk framing with the underlying cause', async () => {
    await client.request(0, 'initialize', initialize());
    respond = (_req, res) => {
      res.socket!.end(
        'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nevent: message\ndata: {}\n\n'
      );
    };
    const response = await client.request(1, 'tools/list', {});
    expect(response.error.data.code).toBe('HPE_INVALID_CHUNK_SIZE');
    expect(response.result).toBeUndefined();
  });

  it('streams SSE through the retained system HTTP proxy option', async () => {
    const tunnel = createServer();
    const sockets = new Set<import('node:stream').Duplex>();
    let connects = 0;
    tunnel.on('connect', (req, socket, head) => {
      connects++;
      const [host, port] = req.url!.split(':');
      const upstream = connect(Number(port), host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      sockets.add(upstream);
      sockets.add(socket);
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    });
    tunnel.listen(0, '127.0.0.1');
    await once(tunnel, 'listening');
    try {
      await client.stop();
      const port = (server.address() as { port: number }).port;
      const tunnelPort = (tunnel.address() as { port: number }).port;
      client = new Client(`http://127.0.0.1:${port}/mcp`, {
        USE_SYSTEM_PROXY: 'true',
        SOCKS_PROXY: '',
        socks_proxy: '',
        NO_PROXY: '',
        no_proxy: '',
        HTTPS_PROXY: `http://127.0.0.1:${tunnelPort}`,
      });
      respond = (_req, res, message) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'fixture', version: '1' }, capabilities: {} } })}\n\n`
        );
      };
      expect((await client.request(0, 'initialize', initialize())).result.serverInfo.name).toBe(
        'fixture'
      );
      expect(connects).toBeGreaterThan(0);
      expect(received[0].headers.authorization).toBe('Bearer fixture-token');
      expect(received[0].headers['user-agent']).toMatch(userAgent('fixture-client/1'));
    } finally {
      await client.stop();
      sockets.forEach(socket => socket.destroy());
      await new Promise<void>(resolve => tunnel.close(() => resolve()));
    }
  });
});
