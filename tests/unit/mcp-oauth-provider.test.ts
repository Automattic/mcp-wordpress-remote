/**
 * Unit tests for MCPOAuthProvider client registration
 *
 * Regression coverage for the orphaned-client bug: the provider must reuse a
 * persisted DCR registration instead of minting a brand-new client on every
 * connect attempt. See ensureClientRegistration() in mcp-oauth-provider.ts.
 */

import { jest } from '@jest/globals';
import nock from 'nock';
import tmp from 'tmp';
import fsSync from 'fs';
import { mockEnv } from '../utils/test-helpers.js';
import { createServer } from 'node:net';

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

// Avoid ESM issues by stubbing the browser-opening dependency.
jest.unstable_mockModule('open', () => ({
  default: jest.fn().mockImplementation(() => Promise.resolve()),
}));

// Avoid binding a real socket in unit tests; performAuthorization() only
// needs a server whose start()/stop() resolve.
jest.unstable_mockModule('../../src/lib/oauth-callback-server.js', () => ({
  setupWPOAuthCallbackServer: jest.fn(() => ({
    start: jest.fn(async () => {}),
    stop: jest.fn(async () => {}),
  })),
}));

describe('MCPOAuthProvider client registration', () => {
  const origin = 'https://example.com';
  const serverUrl = `${origin}/`;
  const registrationPath = '/oauth/register';
  const registrationEndpoint = `${origin}${registrationPath}`;
  let tempDir: string;
  let restoreEnv: () => void;

  beforeEach(() => {
    tempDir = tmp.dirSync({ unsafeCleanup: true }).name;
    restoreEnv = mockEnv({
      WP_MCP_CONFIG_DIR: tempDir,
      WP_API_URL: serverUrl,
      OAUTH_ENABLED: 'true',
      OAUTH_DYNAMIC_REGISTRATION: 'true',
    });
    jest.resetModules();
    nock.cleanAll();
    // Fail fast: any request without a matching interceptor throws instead of
    // attempting a real connection to example.com.
    nock.disableNetConnect();
  });

  afterEach(() => {
    if (restoreEnv) restoreEnv();
    nock.cleanAll();
    nock.enableNetConnect();
    if (fsSync.existsSync(tempDir)) {
      fsSync.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function loadModules() {
    const { MCPOAuthProvider } = await import('../../src/lib/mcp-oauth-provider.js');
    const {
      generateServerUrlHash,
      writeClientInfo,
      readClientInfo,
      ensureConfigDir,
      getConfigFilePath,
    } = await import('../../src/lib/persistent-auth-config.js');
    return {
      MCPOAuthProvider,
      generateServerUrlHash,
      writeClientInfo,
      readClientInfo,
      ensureConfigDir,
      getConfigFilePath,
    };
  }

  function buildProvider(MCPOAuthProvider: any) {
    const provider = new MCPOAuthProvider({ serverUrl, scopes: ['read', 'write'] });
    // ensureClientRegistration() is reached after discovery in the real flow;
    // inject the discovered metadata directly to isolate the registration step.
    (provider as any).authServerMetadata = {
      issuer: origin,
      code_challenge_methods_supported: ['S256'],
      registration_endpoint: registrationEndpoint,
    };
    return provider;
  }

  it('reuses a stored client_id and does not call /register', async () => {
    const { MCPOAuthProvider, generateServerUrlHash, writeClientInfo } = await loadModules();
    const hash = generateServerUrlHash(serverUrl);
    await writeClientInfo(hash, { client_id: 'stored-client-123', issuer: origin });

    // Any hit to the registration endpoint should fail the test.
    const scope = nock(origin).post(registrationPath).reply(201, { client_id: 'must-not-be-used' });

    const provider = buildProvider(MCPOAuthProvider);
    await (provider as any).ensureClientRegistration();

    expect(scope.isDone()).toBe(false); // /register was never called
    expect(provider.getConfig().clientId).toBe('stored-client-123');
  });

  it('registers exactly once and persists the result when no client is stored', async () => {
    const { MCPOAuthProvider, generateServerUrlHash, readClientInfo } = await loadModules();
    let registerCalls = 0;
    nock(origin)
      .post(registrationPath)
      .reply(201, () => {
        registerCalls++;
        return { client_id: 'new-client-456' };
      });

    const provider = buildProvider(MCPOAuthProvider);
    await (provider as any).ensureClientRegistration();

    expect(registerCalls).toBe(1); // exactly one /register call, not merely "at least one"
    expect(provider.getConfig().clientId).toBe('new-client-456');

    const hash = generateServerUrlHash(serverUrl);
    const persisted = await readClientInfo(hash);
    expect(persisted?.client_id).toBe('new-client-456');
  });

  it('falls through to registration when stored client_info is corrupt (empty client_id)', async () => {
    const {
      MCPOAuthProvider,
      generateServerUrlHash,
      readClientInfo,
      ensureConfigDir,
      getConfigFilePath,
    } = await loadModules();
    await ensureConfigDir();
    const hash = generateServerUrlHash(serverUrl);
    // Structurally valid JSON but an unusable client_id — must not be promoted.
    fsSync.writeFileSync(
      getConfigFilePath(hash, 'client_info.json'),
      JSON.stringify({ client_id: '' })
    );

    let registerCalls = 0;
    nock(origin)
      .post(registrationPath)
      .reply(201, () => {
        registerCalls++;
        return { client_id: 'fresh-after-corrupt' };
      });

    const provider = buildProvider(MCPOAuthProvider);
    await (provider as any).ensureClientRegistration();

    expect(registerCalls).toBe(1); // the empty client_id did not short-circuit registration
    expect(provider.getConfig().clientId).toBe('fresh-after-corrupt');
    const persisted = await readClientInfo(hash);
    expect(persisted?.client_id).toBe('fresh-after-corrupt');
  });

  it('reuses the stored client even when tokens are absent/expired (re-auth, not re-register)', async () => {
    const { MCPOAuthProvider, generateServerUrlHash, writeClientInfo } = await loadModules();
    const hash = generateServerUrlHash(serverUrl);
    await writeClientInfo(hash, { client_id: 'stored-client-789', issuer: origin });

    // No tokens are persisted, mimicking expiry/first-run-after-reauth. The
    // provider must still reuse the registration rather than create a new one.
    const scope = nock(origin).post(registrationPath).reply(201, { client_id: 'must-not-be-used' });

    const provider = buildProvider(MCPOAuthProvider);
    await (provider as any).ensureClientRegistration();

    expect(scope.isDone()).toBe(false);
    expect(provider.getConfig().clientId).toBe('stored-client-789');
  });

  it('skips both reuse and registration when a client_id is explicitly provided', async () => {
    const { MCPOAuthProvider } = await loadModules();
    const scope = nock(origin).post(registrationPath).reply(201, { client_id: 'must-not-be-used' });

    const provider = new MCPOAuthProvider({ serverUrl, clientId: 'env-client', scopes: ['read'] });
    (provider as any).authServerMetadata = {
      issuer: origin,
      code_challenge_methods_supported: ['S256'],
      registration_endpoint: registrationEndpoint,
    };

    await (provider as any).ensureClientRegistration();

    expect(scope.isDone()).toBe(false);
    expect(provider.getConfig().clientId).toBe('env-client');
  });

  it('uses the selected callback port when exchanging the authorization code', async () => {
    const { MCPOAuthProvider, generateServerUrlHash } = await loadModules();
    const { writeTextFile } = await import('../../src/lib/persistent-auth-config.js');
    const provider = new MCPOAuthProvider({
      serverUrl,
      clientId: 'dynamic-port-client',
      scopes: ['read'],
    });
    (provider as any).config.tokenEndpoint = `${origin}/oauth/token`;

    await writeTextFile(generateServerUrlHash(serverUrl), 'pkce_verifier.txt', 'a'.repeat(64));

    const callback = 'http://127.0.0.1:49152/oauth/callback';
    const exchange = nock(origin)
      .post('/oauth/token', body => body.redirect_uri === callback)
      .reply(200, { access_token: 'access-token', token_type: 'Bearer', expires_in: 3600 });

    await (provider as any).exchangeCodeForTokens('authorization-code', callback);

    expect(exchange.isDone()).toBe(true);
  });

  it('propagates the port selected during performAuthorization to the token exchange call', async () => {
    const { MCPOAuthProvider } = await loadModules();
    const { default: open } = await import('open');
    const provider: any = new MCPOAuthProvider({
      serverUrl,
      clientId: 'dynamic-port-client',
      scopes: ['read'],
    });

    // Discovery and the browser round-trip are covered by their own tests;
    // stub them so this test isolates step 4 (port selection) through step 8
    // (token exchange) of performAuthorization().
    provider.discoverOAuthEndpoints = jest.fn().mockImplementation(async () => {
      provider.authServerMetadata ??= {
        issuer: origin,
        code_challenge_methods_supported: ['S256'],
      };
      provider.config.authorizationEndpoint = `${origin}/oauth/authorize`;
      provider.config.tokenEndpoint = `${origin}/oauth/token`;
    });
    provider.waitForAuthorizationCode = jest.fn(async () => 'authorization-code');

    const exchangeSpy = jest
      .spyOn(provider, 'exchangeCodeForTokens')
      .mockResolvedValue({ access_token: 'access-token', token_type: 'Bearer', expires_in: 3600 });

    const preSelectionRedirectUri = provider.config.redirectUri;

    await provider.performAuthorization();

    const authUrl = new URL((open as jest.Mock).mock.calls[0][0] as string);
    const redirectUriSentToAuthServer = authUrl.searchParams.get('redirect_uri')!;

    // Sanity check: dynamic selection actually produced a real port, not the
    // pre-selection port-0 URI baked into the initial config.
    expect(redirectUriSentToAuthServer).not.toBe(preSelectionRedirectUri);

    // The real regression check: if performAuthorization ever reverts to
    // calling exchangeCodeForTokens(authCode) without the selected URI, this
    // fails because exchangeSpy receives the stale this.config.redirectUri
    // instead of the URI actually presented to the authorization server.
    expect(exchangeSpy).toHaveBeenCalledWith('authorization-code', redirectUriSentToAuthServer);
  });

  // A PowerShell `$(...)` in an endpoint runs on Windows if it reaches `open` unescaped.
  it('opens the authorization URL with shell metacharacters percent-encoded', async () => {
    const { MCPOAuthProvider } = await loadModules();
    const { default: open } = await import('open');
    const provider: any = new MCPOAuthProvider({ serverUrl, clientId: 'client', scopes: ['read'] });
    provider.discoverOAuthEndpoints = jest.fn().mockImplementation(async () => {
      provider.authServerMetadata ??= {
        issuer: origin,
        code_challenge_methods_supported: ['S256'],
      };
      provider.config.authorizationEndpoint = `${origin}/$(calc)/authorize`;
      provider.config.tokenEndpoint = `${origin}/oauth/token`;
    });
    provider.waitForAuthorizationCode = jest.fn(async () => 'authorization-code');
    jest.spyOn(provider, 'exchangeCodeForTokens').mockResolvedValue({
      access_token: 'access-token',
      token_type: 'Bearer',
      expires_in: 3600,
    });

    await provider.performAuthorization();

    expect((open as jest.Mock).mock.calls[0][0]).toMatch(
      /^https:\/\/example\.com\/%24%28calc%29\/authorize\?/
    );
  });

  it('opens an SDK-built authorization URL with shell metacharacters percent-encoded', async () => {
    const { PersistentWPOAuthClientProvider } = await import(
      '../../src/lib/persistent-oauth-client-provider.js'
    );
    const { default: open } = await import('open');

    await new PersistentWPOAuthClientProvider({ serverUrl }).redirectToAuthorization(
      new URL(`${origin}/authorize?next=$(calc)`)
    );

    expect((open as jest.Mock).mock.calls[0][0]).toBe(`${origin}/authorize?next=%24%28calc%29`);
  });

  it('registers the dynamically selected callback port during client registration', async () => {
    const { MCPOAuthProvider } = await loadModules();
    const provider: any = new MCPOAuthProvider({ serverUrl, scopes: ['read'] });

    provider.discoverOAuthEndpoints = jest.fn().mockImplementation(async () => {
      provider.authServerMetadata = {
        issuer: origin,
        code_challenge_methods_supported: ['S256'],
        registration_endpoint: registrationEndpoint,
      };
      provider.authServerMetadata ??= {
        issuer: origin,
        code_challenge_methods_supported: ['S256'],
      };
      provider.config.authorizationEndpoint = `${origin}/oauth/authorize`;
      provider.config.tokenEndpoint = `${origin}/oauth/token`;
    });
    provider.waitForAuthorizationCode = jest.fn(async () => 'authorization-code');
    jest
      .spyOn(provider, 'exchangeCodeForTokens')
      .mockResolvedValue({ access_token: 'access-token', token_type: 'Bearer', expires_in: 3600 });

    const preSelectionRedirectUri = provider.config.redirectUri;
    let registeredRedirectUri: string | undefined;
    const registration = nock(origin)
      .post(registrationPath, body => {
        registeredRedirectUri = body.redirect_uris?.[0];
        return true;
      })
      .reply(201, { client_id: 'dynamic-client' });

    await provider.performAuthorization();

    expect(registration.isDone()).toBe(true);
    // Regression check: DCR must register the port actually selected for the
    // callback server, not the port-0 placeholder computed before selection.
    expect(registeredRedirectUri).not.toBe(preSelectionRedirectUri);
    expect(registeredRedirectUri).toMatch(/:\d+\/oauth\/callback$/);
  });

  it('releases the callback port when registration fails, so a retry can start again', async () => {
    const { MCPOAuthProvider } = await loadModules();
    const provider: any = new MCPOAuthProvider({ serverUrl, scopes: ['read'] });
    provider.config.callbackPort = await getFreePort();

    provider.discoverOAuthEndpoints = jest.fn().mockImplementation(async () => {
      provider.authServerMetadata = {
        issuer: origin,
        code_challenge_methods_supported: ['S256'],
        registration_endpoint: registrationEndpoint,
      };
      provider.authServerMetadata ??= {
        issuer: origin,
        code_challenge_methods_supported: ['S256'],
      };
      provider.config.authorizationEndpoint = `${origin}/oauth/authorize`;
      provider.config.tokenEndpoint = `${origin}/oauth/token`;
    });
    nock(origin).post(registrationPath).times(2).reply(500, { error: 'server_error' });

    // Both attempts must fail on registration; a leaked server would make the
    // second one fail with EADDRINUSE instead.
    for (let attempt = 0; attempt < 2; attempt++) {
      const error = await provider.performAuthorization().catch((e: unknown) => e);
      expect(String((error as Error).message)).not.toMatch(/EADDRINUSE/);
      expect(String((error as Error).message)).toMatch(/500|server_error|registration/i);
    }
  });
});
