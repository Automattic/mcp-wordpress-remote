/**
 * The authorization URL carries the OAuth state, which lets whoever reads it
 * finish the sign-in with their own account. It must never reach LOG_FILE or
 * stderr, even at DEBUG. While a sign-in waits, the URL is in a private file
 * and the log names only that file.
 */

import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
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
  let launcher: 'starts' | 'is missing' | 'exits with an error';
  let savedAtLaunch: { file: string; url: string; mode: number }[];

  /** The sign-in URL files that exist right now. */
  const savedSignInUrls = () =>
    fs
      .readdirSync(tempDir, { recursive: true, encoding: 'utf-8' })
      .filter(name => name.endsWith('_authorization_url.txt'))
      .map(name => path.join(tempDir, name))
      .map(file => ({
        file,
        url: fs.readFileSync(file, 'utf-8'),
        mode: fs.statSync(file).mode & 0o777,
      }));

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
    savedAtLaunch = [];
    const { default: open } = await import('open');
    (open as unknown as jest.Mock<(url: string) => Promise<unknown>>).mockImplementation(
      async url => {
        savedAtLaunch.push(...savedSignInUrls());
        const child = new EventEmitter();
        // The error of a real failed spawn: `spawnargs` holds the URL.
        const failure = Object.assign(new Error('spawn xdg-open ENOENT'), {
          errno: -2,
          code: 'ENOENT',
          syscall: 'spawn xdg-open',
          path: 'xdg-open',
          spawnargs: [url],
        });
        process.nextTick(() => {
          if (launcher === 'is missing') {
            child.emit('error', failure);
            return;
          }
          child.emit('spawn');
          child.emit('exit', launcher === 'starts' ? 0 : 3);
        });
        return child;
      }
    );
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

  const expectSavedButNeverLogged = async () => {
    const { default: open } = await import('open');
    const url = (open as unknown as jest.Mock).mock.calls[0][0] as string;
    const state = new URL(url).searchParams.get('state')!;
    expect(state).toBeTruthy();
    expect(savedAtLaunch).toEqual([{ file: expect.any(String), url, mode: 0o600 }]);
    expect(savedSignInUrls()).toEqual([]);
    const log = fs.readFileSync(logFile, 'utf-8');
    const level = launcher === 'starts' ? 'INFO' : 'ERROR';
    const hint = log.split('\n').find(line => line.includes(savedAtLaunch[0].file));
    expect(hint).toContain(`[${level}]`);
    expect(log + stderr.join('')).not.toContain(state);
  };

  describe.each(['starts', 'is missing', 'exits with an error'] as const)(
    'when the browser launcher %s',
    outcome => {
      beforeEach(() => {
        launcher = outcome;
      });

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
        jest.spyOn(provider, 'exchangeCodeForTokens').mockResolvedValue({
          access_token: 'access-token',
          token_type: 'Bearer',
          expires_in: 3600,
        });

        await provider.performAuthorization();

        await expectSavedButNeverLogged();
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

        await expectSavedButNeverLogged();
      });
    }
  );

  it('SDK redirect to authorization', async () => {
    launcher = 'is missing';
    const { PersistentWPOAuthClientProvider } = await import(
      '../../src/lib/persistent-oauth-client-provider.js'
    );
    const provider = new PersistentWPOAuthClientProvider({ serverUrl: origin });

    await provider.redirectToAuthorization(
      new URL(`${origin}/oauth/authorize?state=sdk-state-value`)
    );

    const log = fs.readFileSync(logFile, 'utf-8');
    expect(log).toContain('OAUTH');
    expect(log + stderr.join('')).not.toContain('sdk-state-value');
  });

  it('a failed launch reports only the error code', async () => {
    launcher = 'is missing';
    const { openBrowser } = await import('../../src/lib/browser.js');

    const error = await openBrowser(`${origin}/oauth/authorize?state=secret`).catch(e => e);

    expect(error.message).toBe('Browser launcher failed: ENOENT');
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(['message', 'stack']);
  });

  it('still opens the browser when the sign-in URL cannot be saved', async () => {
    launcher = 'starts';
    const blocker = path.join(tempDir, 'not-a-directory');
    fs.writeFileSync(blocker, '');
    process.env.WP_MCP_CONFIG_DIR = blocker;
    jest.resetModules();
    const { default: open } = await import('open');
    const { openSignInUrl } = await import('../../src/lib/browser.js');

    await openSignInUrl('hash', `${origin}/oauth/authorize?state=secret`);

    expect(open).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(logFile, 'utf-8')).not.toContain('saved in');
  });
});
