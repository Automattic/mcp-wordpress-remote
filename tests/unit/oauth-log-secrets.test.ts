/**
 * The authorization URL carries the OAuth state, which lets whoever reads it
 * finish the sign-in with their own account. It must never reach LOG_FILE, even
 * at DEBUG; when no browser opens it is shown on stderr only.
 */

import { jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import tmp from 'tmp';
import { mockEnv } from '../utils/test-helpers.js';

jest.unstable_mockModule('open', () => ({ default: jest.fn() }));
jest.unstable_mockModule('../../src/lib/oauth-callback-server.js', () => ({
  setupWPOAuthCallbackServer: jest.fn(() => ({
    start: jest.fn(async () => {}),
    stop: jest.fn(async () => {}),
    getCallbackUrl: () => 'http://127.0.0.1:7665/oauth/callback',
  })),
}));

describe('OAuth secrets in logs', () => {
  const origin = 'https://example.com';
  let tempDir: string;
  let logFile: string;
  let restoreEnv: () => void;
  let stderr: string[];

  beforeEach(async () => {
    tempDir = tmp.dirSync({ unsafeCleanup: true }).name;
    logFile = path.join(tempDir, 'mcp.log');
    restoreEnv = mockEnv({
      WP_MCP_CONFIG_DIR: tempDir,
      WP_API_URL: `${origin}/`,
      OAUTH_ENABLED: 'true',
      LOG_FILE: logFile,
      LOG_LEVEL: '3',
      LOG_TO_STDERR: 'true',
    });
    jest.resetModules();
    const { default: open } = await import('open');
    (open as unknown as jest.Mock<() => Promise<void>>).mockRejectedValue(new Error('no browser'));
    stderr = [];
    jest.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const expectShownButNotLogged = async () => {
    const { default: open } = await import('open');
    const url = (open as unknown as jest.Mock).mock.calls[0][0] as string;
    const state = new URL(url).searchParams.get('state')!;
    expect(state).toBeTruthy();
    const log = fs.readFileSync(logFile, 'utf-8');
    expect(log).toContain('OAUTH');
    expect(log).not.toContain(state);
    const shown = stderr.filter(line => line.includes(state));
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain(url);
  };

  it('authorization code flow', async () => {
    const { MCPOAuthProvider } = await import('../../src/lib/mcp-oauth-provider.js');
    const provider: any = new MCPOAuthProvider({
      serverUrl: `${origin}/`,
      clientId: 'client',
      scopes: ['read'],
    });
    provider.discoverOAuthEndpoints = jest.fn(async () => {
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

    await provider.performAuthorization();

    await expectShownButNotLogged();
  });

  it('implicit flow', async () => {
    const { PersistentWPOAuthClientProvider } = await import(
      '../../src/lib/persistent-oauth-client-provider.js'
    );
    const provider: any = new PersistentWPOAuthClientProvider({
      serverUrl: origin,
      authorizeEndpoint: `${origin}/oauth/authorize`,
    });
    provider.waitForAuthorizationResult = jest.fn(async () => ({
      access_token: 'access-token',
      token_type: 'Bearer',
    }));

    await provider.performAuthorization();

    await expectShownButNotLogged();
  });

  it('SDK redirect to authorization', async () => {
    const { PersistentWPOAuthClientProvider } = await import(
      '../../src/lib/persistent-oauth-client-provider.js'
    );
    const provider = new PersistentWPOAuthClientProvider({ serverUrl: origin });

    await provider.redirectToAuthorization(
      new URL(`${origin}/oauth/authorize?state=sdk-state-value`)
    );

    await expectShownButNotLogged();
  });
});
