/**
 * Through an HTTP proxy, a request must fail when the proxy does not open the
 * tunnel, rather than take the proxy's CONNECT reply as the site's response.
 * The test calls the agent's connect() with a real local proxy instead of going
 * through http.request: nock, which other test files load, stays on Node's http
 * for the rest of the worker, and its pass-through cannot run an async agent.
 */

import { EventEmitter } from 'node:events';
import type { ClientRequest } from 'node:http';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect, createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { TunnelOnlyProxyAgent } from '../../src/lib/proxy-utils.js';

const port = (server: Server | HttpServer) => (server.address() as AddressInfo).port;
const open = (agent: TunnelOnlyProxyAgent, host: string, port: number, secureEndpoint: boolean) =>
  agent.connect(new EventEmitter() as ClientRequest, { host, port, secureEndpoint } as never);

const listening = <T extends Server | HttpServer>(server: T) =>
  new Promise<T>(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));

describe('TunnelOnlyProxyAgent', () => {
  let reply: string;
  let proxy: Server;
  let site: HttpServer;
  let siteHits: number;
  let agent: () => TunnelOnlyProxyAgent;

  beforeAll(async () => {
    site = await listening(
      createHttpServer((_req, res) => {
        siteHits++;
        res.end('from the site');
      })
    );
    // Answers CONNECT with `reply`; on a 200 it tunnels to the local site.
    proxy = await listening(
      createServer(client =>
        client.once('data', () => {
          if (!reply.startsWith('HTTP/1.1 200 ')) return client.end(reply);
          client.write(reply);
          const upstream = connect(port(site), '127.0.0.1');
          client.pipe(upstream).pipe(client);
        })
      )
    );
    agent = () => new TunnelOnlyProxyAgent(`http://127.0.0.1:${port(proxy)}`);
  });

  afterAll(async () => {
    await Promise.all([proxy, site].map(server => new Promise(r => server.close(r))));
  });

  beforeEach(() => {
    siteHits = 0;
  });

  it.each([
    [
      'a redirect',
      'HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:9/steal\r\nContent-Length: 0\r\n\r\n',
    ],
    [
      'a 401 challenge',
      'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer error="invalid_token"\r\nContent-Length: 2\r\n\r\n{}',
    ],
    ['a 2xx other than 200', 'HTTP/1.1 204 No Content\r\n\r\n'],
    ['a 407', 'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 6\r\n\r\nforged'],
  ])('rejects when the proxy answers CONNECT with %s', async (_label, connectReply) => {
    reply = connectReply;
    const failure = open(agent(), 'example.wordpress.com', 443, true);

    await expect(failure).rejects.toThrow('The HTTP proxy refused to open a tunnel to the site');
    await expect(failure).rejects.not.toThrow(/307|401|204|407|forged|Location|WWW-Authenticate/);
  });

  it('reaches the site once the proxy opens the tunnel', async () => {
    reply = 'HTTP/1.1 200 Connection established\r\n\r\n';
    const socket = (await open(agent(), '127.0.0.1', port(site), false)) as Socket;
    socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    let body = '';
    for await (const chunk of socket) body += chunk;
    body = body.slice(body.indexOf('\r\n\r\n') + 4);

    expect(body).toBe('from the site');
    expect(siteHits).toBe(1);
  });
});
