/**
 * proxyFetch() follows a redirect only within the request's origin, so a WordPress
 * endpoint cannot send the request, its headers and body to another host or port.
 * Real local servers, so native fetch's redirect handling is what runs.
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mockEnv } from '../utils/test-helpers.js';

const NO_PROXY_ENV = {
  SOCKS_PROXY: '',
  socks_proxy: '',
  HTTPS_PROXY: '',
  https_proxy: '',
  ALL_PROXY: '',
  all_proxy: '',
  HTTP_PROXY: '',
  http_proxy: '',
  NO_PROXY: '',
  no_proxy: '',
  USE_SYSTEM_PROXY: '',
};

type Hit = { method?: string; url?: string; body: string; apiKey?: string };

const listen = (
  handler: (req: IncomingMessage, body: string) => [number, Record<string, string>, string]
) =>
  new Promise<{ server: Server; port: number; hits: Hit[] }>(resolve => {
    const hits: Hit[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => (body += chunk));
      req.on('end', () => {
        hits.push({
          method: req.method,
          url: req.url,
          body,
          apiKey: req.headers['x-api-key'] as string,
        });
        const [status, headers, text] = handler(req, body);
        res.writeHead(status, headers).end(text);
      });
    });
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, port: (server.address() as AddressInfo).port, hits })
    );
  });

describe('proxyFetch redirects', () => {
  let restoreEnv: () => void;
  let target: Awaited<ReturnType<typeof listen>>;
  let site: Awaited<ReturnType<typeof listen>>;
  let redirect: { status: number; location: string };
  let proxyFetch: typeof import('../../src/lib/fetch-utils.js').proxyFetch;

  beforeAll(async () => {
    restoreEnv = mockEnv(NO_PROXY_ENV);
    target = await listen(() => [200, {}, 'target']);
    site = await listen(req =>
      req.url === '/final'
        ? [200, {}, 'final']
        : [redirect.status, { Location: redirect.location }, '']
    );
    const fetchUtils = await import('../../src/lib/fetch-utils.js');
    await fetchUtils.setupFetchPolyfill();
    proxyFetch = fetchUtils.proxyFetch;
  });

  afterAll(async () => {
    restoreEnv();
    await Promise.all([target, site].map(({ server }) => new Promise(r => server.close(r))));
  });

  beforeEach(() => {
    target.hits.length = 0;
    site.hits.length = 0;
  });

  const request = (method: string) => ({
    method,
    headers: { 'X-Api-Key': 'secret', 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : '{"jsonrpc":"2.0"}',
  });

  const crossOrigin = () => [
    `http://127.0.0.1:${target.port}/internal-admin`,
    `http://localhost:${site.port}/final`,
  ];

  it.each([301, 302, 303, 307, 308])('refuses a %i to another host or port', async status => {
    for (const location of crossOrigin()) {
      for (const method of ['POST', 'GET', 'DELETE']) {
        for (const mode of [undefined, 'follow'] as const) {
          redirect = { status, location };
          await expect(
            proxyFetch(`http://127.0.0.1:${site.port}/mcp`, { ...request(method), redirect: mode })
          ).rejects.toThrow('Refused a redirect');
        }
      }
    }
    expect(target.hits).toEqual([]);
    expect(site.hits.map(hit => hit.url)).not.toContain('/final');
  });

  it('follows a same-origin 307 with the method, body and headers', async () => {
    redirect = { status: 307, location: '/final' };
    const response = await proxyFetch(`http://127.0.0.1:${site.port}/mcp`, request('POST'));

    expect(await response.text()).toBe('final');
    expect(site.hits[1]).toEqual({
      method: 'POST',
      url: '/final',
      body: '{"jsonrpc":"2.0"}',
      apiKey: 'secret',
    });
  });

  it.each([301, 302, 303])(
    'turns a POST into a GET without a body on a same-origin %i',
    async status => {
      redirect = { status, location: '/final' };
      await proxyFetch(`http://127.0.0.1:${site.port}/mcp`, request('POST'));

      expect(site.hits[1]).toMatchObject({ method: 'GET', url: '/final', body: '' });
    }
  );

  it('stops a same-origin redirect loop', async () => {
    redirect = { status: 307, location: '/mcp' };
    await expect(proxyFetch(`http://127.0.0.1:${site.port}/mcp`, request('POST'))).rejects.toThrow(
      'Too many redirects'
    );
  });
});
