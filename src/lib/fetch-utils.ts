/**
 * Fetch API utilities for MCP WordPress Remote
 *
 * Provides fetch polyfill setup for Node.js environments that don't have native fetch
 * and proxy-aware fetch for routing through system proxies (PAC files, env-based SOCKS/HTTP proxies)
 */

import type { RequestInit as NodeFetchRequestInit } from 'node-fetch';
import type { Agent } from 'http';
import type { Readable } from 'node:stream';
import { logger } from './utils.js';
import { MCP_WORDPRESS_REMOTE_VERSION } from './config.js';
import { initializeProxy, getAgentForUrl, isProxyConfigured, getProxyType } from './proxy-utils.js';
import { nodeReadableToWeb } from './node-web-stream.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const PROXY_PRODUCT = `mcp-wordpress-remote/${MCP_WORDPRESS_REMOTE_VERSION}`;
let clientProduct: string | undefined;

/** Keep only RFC 9110 token characters so client-supplied names form a valid product. */
const toToken = (value: unknown): string =>
  typeof value === 'string'
    ? value
        .trim()
        .replace(/[^!#$%&'*+\-.^_`|~0-9A-Za-z]+/g, '-')
        .replace(/^-+|-+$/g, '')
    : '';

/**
 * Record the MCP client this proxy acts for, from its `clientInfo`, so outbound
 * requests identify that client first and this proxy second.
 */
export function setClientInfo(clientInfo: unknown): void {
  if (!clientInfo || typeof clientInfo !== 'object') return;
  const { name, version } = clientInfo as { name?: unknown; version?: unknown };
  const product = toToken(name);
  if (!product) return;
  const productVersion = toToken(version);
  clientProduct = productVersion ? `${product}/${productVersion}` : product;
}

/**
 * Extended RequestInit that includes the agent property for proxy support
 */
interface ProxyRequestInit extends NodeFetchRequestInit {
  agent?: Agent;
}

/**
 * Setup fetch polyfill for Node.js 18+ compatibility
 *
 * Checks if native fetch is available and loads node-fetch polyfill if needed.
 * This ensures compatibility across different Node.js versions.
 * Also initializes proxy support for system proxies (PAC files, env vars).
 */
export async function setupFetchPolyfill(): Promise<void> {
  if (typeof globalThis.fetch !== 'function') {
    logger.info('Native fetch not available, loading node-fetch polyfill...', 'SYSTEM');
    try {
      const { default: nodeFetch } = await import('node-fetch');
      (globalThis as any).fetch = nodeFetch;
      logger.info('Successfully loaded node-fetch polyfill', 'SYSTEM');
    } catch (error) {
      logger.error(
        'Failed to load node-fetch polyfill. Please install node-fetch: npm install node-fetch',
        'SYSTEM'
      );
      logger.error(`Error: ${error instanceof Error ? error.message : String(error)}`, 'SYSTEM');
      process.exit(1);
    }
  } else {
    logger.info('Using native fetch API', 'SYSTEM');
  }

  // Env proxies always apply; USE_SYSTEM_PROXY adds macOS PAC and system SOCKS detection
  await initializeProxy();
}

/**
 * Proxy-aware fetch that routes requests through system proxies when configured
 *
 * Uses SOCKS_PROXY, HTTPS_PROXY, ALL_PROXY or HTTP_PROXY when set
 * With USE_SYSTEM_PROXY=true on macOS: Evaluates the system PAC file or SOCKS proxy
 * Falls back to direct connection if no proxy is configured or NO_PROXY matches
 *
 * @param url - The URL to fetch
 * @param init - Optional fetch init options
 * @returns Promise resolving to the Response
 */
export async function proxyFetch(url: string, init?: RequestInit): Promise<Response> {
  // fetch follows redirects to any host by default, so a site could send our
  // headers and body to loopback or LAN services. Follow only same-origin ones,
  // including when a caller asks for 'follow' explicitly.
  if (init?.redirect && init.redirect !== 'follow') return fetchOnce(url, init);

  const origin = new URL(url).origin;
  let current = url;
  let request: RequestInit = { ...init, redirect: 'manual' };
  for (let hops = 0; ; hops++) {
    const response = await fetchOnce(current, request);
    if (!REDIRECT_STATUSES.has(response.status)) return response;

    await response.body?.cancel();
    const location = response.headers.get('Location');
    const target = location ? new URL(location, current) : null;
    if (!target || target.origin !== origin) {
      throw new Error(
        `Refused a redirect from ${origin} to ${target?.origin ?? 'an invalid location'}; check WP_API_URL`
      );
    }
    if (hops >= MAX_REDIRECTS) throw new Error(`Too many redirects from ${origin}`);

    const method = (request.method ?? 'GET').toUpperCase();
    if (
      (response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    ) {
      const headers = new Headers(request.headers);
      headers.delete('Content-Type');
      headers.delete('Content-Length');
      request = { ...request, method: 'GET', body: undefined, headers };
    }
    current = target.toString();
  }
}

async function fetchOnce(url: string, init?: RequestInit): Promise<Response> {
  // Identify the MCP client and this proxy to firewalls and security plugins;
  // CUSTOM_HEADERS can override it.
  const headers = new Headers(init?.headers);
  if (!headers.has('User-Agent')) {
    headers.set('User-Agent', clientProduct ? `${clientProduct} ${PROXY_PRODUCT}` : PROXY_PRODUCT);
  }
  init = { ...init, headers };

  const agent = await getAgentForUrl(url);

  if (agent) {
    // Use node-fetch with agent for SOCKS/HTTP proxy support
    const nodeFetch = (await import('node-fetch')).default;
    const response = await nodeFetch(url, { ...init, agent } as ProxyRequestInit);
    // The MCP SDK checks `instanceof Response` (e.g. to read an OAuth error body),
    // which node-fetch's Response fails, so rebuild it as a native one. The native
    // constructor rejects a body on null-body statuses, where node-fetch still sets one.
    const body =
      response.body && ![204, 205, 304].includes(response.status)
        ? nodeReadableToWeb(response.body as unknown as Readable)
        : null;
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
    });
  }

  // Direct connection (no proxy configured or PAC returned DIRECT)
  return fetch(url, init);
}

/**
 * Get proxy status information for logging/debugging
 */
export function getProxyInfo() {
  return {
    configured: isProxyConfigured(),
    type: getProxyType(),
  };
}

/**
 * Check if fetch is available (either native or polyfilled)
 *
 * @returns true if fetch is available, false otherwise
 */
export function isFetchAvailable(): boolean {
  return typeof globalThis.fetch === 'function';
}

/**
 * Get information about the current fetch implementation
 *
 * @returns Object with details about fetch availability and type
 */
export function getFetchInfo() {
  const isAvailable = isFetchAvailable();
  const isNative = isAvailable && globalThis.fetch.toString().includes('[native code]');

  return {
    available: isAvailable,
    native: isNative,
    polyfilled: isAvailable && !isNative,
  };
}
