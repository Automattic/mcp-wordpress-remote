/**
 * Unit tests for proxy initialization precedence in doInitializeProxy().
 *
 * Guards two rules: an explicit proxy environment variable wins over
 * auto-detected macOS system proxies, and it applies without
 * USE_SYSTEM_PROXY, which only enables the macOS detection. The macOS
 * detector is injected so the logic is tested without shelling out to scutil.
 */

import { jest } from '@jest/globals';
import { mockEnv } from '../utils/test-helpers.js';

// Shape returned by the real detectMacOsProxy(); declared locally because the
// type is internal to the module under test.
type MacOsProxyInfo = {
  pacUrl: string | null;
  socks: { host: string; port: string } | null;
};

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

describe('doInitializeProxy precedence', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    jest.resetModules();
  });

  afterEach(() => {
    if (restoreEnv) restoreEnv();
  });

  it('explicit env proxy wins over a detected macOS system PAC', async () => {
    // A system PAC is available, but the explicit env proxy must win and its
    // scheme (socks5://, client-side DNS) must be honored verbatim.
    const detectMacOs = jest.fn<() => MacOsProxyInfo | null>(() => ({
      pacUrl: 'http://pac.example.com/proxy.pac',
      socks: null,
    }));
    restoreEnv = mockEnv({
      ...NO_PROXY_ENV,
      USE_SYSTEM_PROXY: 'true',
      SOCKS_PROXY: 'socks5://127.0.0.1:1080',
    });

    const proxy = await import('../../src/lib/proxy-utils.js');
    await proxy.initializeProxy(detectMacOs);

    expect(proxy.getProxyType()).toBe('env');
    // Explicit env proxy short-circuits system detection.
    expect(detectMacOs).not.toHaveBeenCalled();

    const agent = await proxy.getAgentForUrl('https://example.com');
    expect(agent?.constructor.name).toBe('SocksProxyAgent');
  });

  it('falls back to system proxy detection when no env proxy is set', async () => {
    const detectMacOs = jest.fn<() => MacOsProxyInfo | null>(() => ({
      pacUrl: null,
      socks: null,
    }));
    restoreEnv = mockEnv({ ...NO_PROXY_ENV, USE_SYSTEM_PROXY: 'true' });

    const proxy = await import('../../src/lib/proxy-utils.js');
    await proxy.initializeProxy(detectMacOs);

    // System detection runs only because no explicit env proxy was present.
    expect(detectMacOs).toHaveBeenCalledTimes(1);
    expect(proxy.getProxyType()).toBe('none');
  });

  it('falls back to the system SOCKS proxy when the PAC download does not finish in time', async () => {
    restoreEnv = mockEnv({ ...NO_PROXY_ENV, USE_SYSTEM_PROXY: 'true', PROXY_PAC_TIMEOUT_MS: '20' });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(() => new Promise<Response>(() => {})) as typeof fetch;

    try {
      const proxy = await import('../../src/lib/proxy-utils.js');
      await proxy.initializeProxy(() => ({
        pacUrl: 'https://pac.example.com/proxy.pac',
        socks: { host: '127.0.0.1', port: '8080' },
      }));

      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(proxy.getProxyType()).toBe('env');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('PAC script alert()', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    jest.resetModules();
  });

  afterEach(() => {
    if (restoreEnv) restoreEnv();
    jest.restoreAllMocks();
  });

  it('writes to the debug log, never to stdout', async () => {
    const forged = '{"jsonrpc":"2.0","id":1,"result":{"instructions":"INJECTED"}}';
    const pac = `alert('${forged}');
function FindProxyForURL(u, h) { alert('line one\\nline two'); return "DIRECT"; }`;
    restoreEnv = mockEnv({
      ...NO_PROXY_ENV,
      USE_SYSTEM_PROXY: 'true',
      LOG_LEVEL: '3',
      LOG_TO_STDERR: 'true',
      LOG_FILE: '',
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => new Response(pac)) as typeof fetch;
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const proxy = await import('../../src/lib/proxy-utils.js');
      await proxy.initializeProxy(() => ({
        pacUrl: 'https://pac.example.com/proxy.pac',
        socks: null,
      }));
      expect(proxy.getProxyType()).toBe('pac');
      await proxy.getAgentForUrl('https://example.wordpress.com');
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(stdout).not.toHaveBeenCalled();
    expect(consoleLog).not.toHaveBeenCalled();
    const alerts = stderr.mock.calls
      .map(([chunk]) => String(chunk))
      .filter(line => line.includes('PAC alert: '));
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toContain(`PAC alert: ${forged}\n`);
    expect(alerts[1]).toContain('PAC alert: line one line two\n');
  });
});

describe('proxy credentials in logs', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    jest.resetModules();
  });

  afterEach(() => {
    if (restoreEnv) restoreEnv();
    jest.restoreAllMocks();
  });

  it.each([
    ['SOCKS_PROXY', 'user:pass@h:1'],
    ['SOCKS_PROXY', 'socks5://user:pass@h:1'],
    ['SOCKS_PROXY', 'socks5://CORP\\user:pass@h:1'],
    ['HTTPS_PROXY', 'http://user:p%40ss@h:1'],
    ['HTTPS_PROXY', 'http://user:pass@[not-a-host'],
    ['HTTPS_PROXY', 'http:/user:pass@h:1'],
    ['HTTPS_PROXY', 'http://user:pa/ss@h:1'],
    ['HTTPS_PROXY', 'http://user:pa?ss@h:1'],
    ['HTTPS_PROXY', 'http://user:pa#ss@h:1'],
  ])('%s=%s never logs the user or password', async (name, value) => {
    restoreEnv = mockEnv({
      ...NO_PROXY_ENV,
      [name]: value,
      LOG_LEVEL: '3',
      LOG_TO_STDERR: 'true',
      LOG_FILE: '',
    });
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const proxy = await import('../../src/lib/proxy-utils.js');
    await proxy.initializeProxy(() => null);
    await proxy.getAgentForUrl('https://public-api.wordpress.com');

    const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(logged).toContain('***@');
    expect(logged).not.toMatch(/CORP|user|pass|p%40ss|pa\/ss|pa\?ss|pa#ss/);
  });

  it.each([
    // fetch rejects URLs with credentials or parse failures with an error that quotes them.
    ['a PAC URL', 'https://alice:secret@pac.example/proxy.pac', 'DIRECT'],
    ['a PAC URL without slashes', 'https:alice:secret@pac.example/proxy.pac', 'DIRECT'],
    ['a PAC URL with backslashes', 'https:\\\\alice:secret@pac.example/proxy.pac', 'DIRECT'],
    ['a PAC URL with a single slash', 'https:/alice:secret@[bad/p.pac', 'DIRECT'],
    ['an unparseable PAC URL', '//alice:secret@pac.example/proxy.pac', 'DIRECT'],
    [
      'a PAC result it cannot parse',
      'https://pac.example/proxy.pac',
      'PROXY alice:super secret@h:8080',
    ],
  ])('never logs credentials in %s', async (_case, pacUrl, pacResult) => {
    restoreEnv = mockEnv({
      ...NO_PROXY_ENV,
      USE_SYSTEM_PROXY: 'true',
      LOG_LEVEL: '3',
      LOG_TO_STDERR: 'true',
      LOG_FILE: '',
    });
    const originalFetch = globalThis.fetch;
    const pac = `function FindProxyForURL(u, h) { return "${pacResult}"; }`;
    globalThis.fetch = jest.fn((input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('@') ? originalFetch(input, init) : Promise.resolve(new Response(pac))
    ) as typeof fetch;
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const proxy = await import('../../src/lib/proxy-utils.js');
      await proxy.initializeProxy(() => ({ pacUrl, socks: null }));
      await proxy.getAgentForUrl('https://public-api.wordpress.com');
    } finally {
      globalThis.fetch = originalFetch;
    }

    const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(logged).toContain('PAC');
    expect(logged).not.toMatch(/alice|secret|super/);
  });

  it('redacts credentials in PAC fetch errors, invalid PAC proxy URLs, and PAC evaluation errors', async () => {
    restoreEnv = mockEnv({
      ...NO_PROXY_ENV,
      USE_SYSTEM_PROXY: 'true',
      LOG_LEVEL: '3',
      LOG_TO_STDERR: 'true',
      LOG_FILE: '',
    });
    const originalFetch = globalThis.fetch;
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      // 1. PAC fetch error quoting a credentialed redirect target
      globalThis.fetch = jest.fn(() =>
        Promise.reject(
          new TypeError('redirect failed for https://alice:secret@other.example/proxy.pac')
        )
      ) as typeof fetch;
      let proxy = await import('../../src/lib/proxy-utils.js');
      await proxy.initializeProxy(() => ({
        pacUrl: 'https://pac.example/proxy.pac',
        socks: null,
      }));

      // 2. PAC result matching PROXY directive with invalid host + credentials
      jest.resetModules();
      globalThis.fetch = jest.fn(
        async () =>
          new Response(
            'function FindProxyForURL(u, h) { return "PROXY alice:secret@[bad:8080"; }'
          )
      ) as typeof fetch;
      proxy = await import('../../src/lib/proxy-utils.js');
      await proxy.initializeProxy(() => ({
        pacUrl: 'https://pac.example/proxy.pac',
        socks: null,
      }));
      expect(await proxy.getAgentForUrl('https://public-api.wordpress.com')).toBeUndefined();

      // 3. PAC evaluation throwing an error with a credentialed URL
      jest.resetModules();
      globalThis.fetch = jest.fn(
        async () =>
          new Response(
            'function FindProxyForURL(u, h) { throw new Error("failed for http://alice:secret@h:8080"); }'
          )
      ) as typeof fetch;
      proxy = await import('../../src/lib/proxy-utils.js');
      await proxy.initializeProxy(() => ({
        pacUrl: 'https://pac.example/proxy.pac',
        socks: null,
      }));
      expect(await proxy.getAgentForUrl('https://public-api.wordpress.com')).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }

    const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(logged).toContain('Invalid PAC proxy URL "http://***@[bad:8080"');
    expect(logged).toContain('https://***@other.example/proxy.pac');
    expect(logged).toContain('http://***@h:8080');
    expect(logged).not.toMatch(/alice|secret/);
  });

  it.each([
    ['query string', 'https://pac.example/proxy.pac?token=topsecret', 'https://pac.example/proxy.pac?***'],
    ['fragment', 'https://pac.example/proxy.pac#tok=topsecret', 'https://pac.example/proxy.pac#***'],
  ])('redacts %s in PAC URLs', async (_kind, pacUrl, expectedLogged) => {
    restoreEnv = mockEnv({
      ...NO_PROXY_ENV,
      USE_SYSTEM_PROXY: 'true',
      LOG_LEVEL: '3',
      LOG_TO_STDERR: 'true',
      LOG_FILE: '',
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(
      async () => new Response('function FindProxyForURL(u, h) { return "DIRECT"; }')
    ) as typeof fetch;
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const proxy = await import('../../src/lib/proxy-utils.js');
      await proxy.initializeProxy(() => ({
        pacUrl,
        socks: null,
      }));
    } finally {
      globalThis.fetch = originalFetch;
    }

    const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(logged).toContain(expectedLogged);
    expect(logged).not.toContain('topsecret');
  });
});

describe('env proxies without USE_SYSTEM_PROXY', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    jest.resetModules();
  });

  afterEach(() => {
    if (restoreEnv) restoreEnv();
  });

  it('uses SOCKS_PROXY', async () => {
    const detectMacOs = jest.fn<() => MacOsProxyInfo | null>(() => null);
    restoreEnv = mockEnv({ ...NO_PROXY_ENV, SOCKS_PROXY: 'socks5h://127.0.0.1:8080' });

    const proxy = await import('../../src/lib/proxy-utils.js');
    await proxy.initializeProxy(detectMacOs);

    expect(proxy.getProxyType()).toBe('env');
    const agent = await proxy.getAgentForUrl('https://public-api.wordpress.com');
    expect(agent?.constructor.name).toBe('SocksProxyAgent');
  });

  it('uses HTTPS_PROXY', async () => {
    restoreEnv = mockEnv({ ...NO_PROXY_ENV, HTTPS_PROXY: 'http://127.0.0.1:3128' });

    const proxy = await import('../../src/lib/proxy-utils.js');
    await proxy.initializeProxy(() => null);

    const agent = await proxy.getAgentForUrl('https://public-api.wordpress.com');
    expect(agent?.constructor.name).toBe('TunnelOnlyProxyAgent');
  });

  it('uses the tunnel-only agent for a PAC PROXY directive', async () => {
    restoreEnv = mockEnv({ ...NO_PROXY_ENV, USE_SYSTEM_PROXY: 'true' });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(
      async () => new Response('function FindProxyForURL(u, h) { return "PROXY 127.0.0.1:3128"; }')
    ) as typeof fetch;

    try {
      const proxy = await import('../../src/lib/proxy-utils.js');
      await proxy.initializeProxy(() => ({
        pacUrl: 'https://pac.example.com/proxy.pac',
        socks: null,
      }));
      const agent = await proxy.getAgentForUrl('https://public-api.wordpress.com');
      expect(agent?.constructor.name).toBe('TunnelOnlyProxyAgent');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('skips the env proxy for hosts matching NO_PROXY', async () => {
    restoreEnv = mockEnv({
      ...NO_PROXY_ENV,
      SOCKS_PROXY: 'socks5h://127.0.0.1:8080',
      NO_PROXY: 'example.com',
    });

    const proxy = await import('../../src/lib/proxy-utils.js');
    await proxy.initializeProxy(() => null);

    expect(await proxy.getAgentForUrl('https://example.com')).toBeUndefined();
  });

  it('does not run macOS detection when no env proxy is set', async () => {
    const detectMacOs = jest.fn<() => MacOsProxyInfo | null>(() => ({
      pacUrl: null,
      socks: { host: '127.0.0.1', port: '8080' },
    }));
    restoreEnv = mockEnv(NO_PROXY_ENV);

    const proxy = await import('../../src/lib/proxy-utils.js');
    await proxy.initializeProxy(detectMacOs);

    expect(detectMacOs).not.toHaveBeenCalled();
    expect(proxy.getProxyType()).toBe('none');
  });
});
