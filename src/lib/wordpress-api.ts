/**
 * External dependencies
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createParser } from 'eventsource-parser';
import { WordPressRequestParams, WordPressResponse } from './types.js';
import { logger } from './utils.js';
import { CONFIG, validateConfig, getCustomHeaders } from './config.js';
import { proxyFetch } from './fetch-utils.js';
import { WPTokens, AuthError, APIError, WWWAuthenticateHeader } from './oauth-types.js';
import {
  extractNetworkErrorCode,
  extractNetworkErrorMessage,
  getConnectionErrorHint,
} from './error-utils.js';
import { getValidTokens, generateServerUrlHash } from './persistent-auth-config.js';
import { MCPOAuthProvider } from './mcp-oauth-provider.js';
import { createLazyWPAuthCoordinator } from './coordination.js';

/**
 * WordPress API request function with OAuth, JWT, and Basic Auth support
 *
 * @param {Object} params - Query parameters for the request
 * @return {Promise<any>} API response as JSON
 */

// Global OAuth provider for WordPress API access
let mcpOAuthProvider: MCPOAuthProvider | null = null;
let authCoordinator: any = null;
let globalEvents: EventEmitter | null = null;

// Global session ID received from WordPress server
let globalSessionId: string | null = null;
let negotiatedProtocolVersion: string | null = null;
let lastInitializeRequest: any = null;
let sessionRefreshPromise: Promise<void> | null = null;

const WP_MCP_ENDPOINT = '/mcp/mcp-adapter-default-server';
const INVALID_SESSION_ERROR_CODES = new Set([-32602, -32005]);
const INVALID_SESSION_ERROR_MESSAGE = 'Invalid or expired session';
const SESSION_NOT_FOUND_ERROR_MESSAGE = 'Session not found';

function validateEnvironment() {
  const validation = validateConfig();
  if (!validation.isValid) {
    throw new AuthError(
      `Configuration validation failed: ${validation.errors.join(', ')}`,
      'CONFIG_VALIDATION'
    );
  }
}

function removeTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Parse an SSE (text/event-stream) response body and return the JSON payload
 * from the first "message" event.
 *
 * Delegates SSE framing to `eventsource-parser` — the same library the MCP SDK
 * uses in its Streamable HTTP transport — so edge cases (CRLF, multi-line data,
 * comments, unknown fields) match spec and the SDK's behavior.
 */
function parseSSEMessage(text: string): unknown {
  let result: unknown;
  let found = false;

  const parser = createParser({
    onEvent(event) {
      if (found) return;
      // Per the SSE spec, an event with no `event:` field is a default "message".
      // eventsource-parser leaves `event.event` as undefined in that case rather
      // than defaulting to "message" like the browser EventSource API.
      if (!event.event || event.event === 'message') {
        const message = JSON.parse(event.data);
        if (message.method) {
          // This one-shot helper cannot answer server requests or relay notifications.
          logger.warn(`Ignoring server message in standalone request: ${message.method}`, 'API');
          return;
        }
        result = message;
        found = true;
      }
    },
  });

  parser.feed(text);

  if (!found) {
    throw new Error('No "message" event with data found in SSE response');
  }

  return result;
}

/**
 * Determines if a URL has a custom path (beyond just domain) and constructs the final API URL
 * - If URL has no path (e.g., http://example.com or http://example.com/), use default REST route format
 * - If URL has a path (e.g., http://example.com/api/mcp), use the URL exactly as provided
 */
function constructApiUrl(baseUrl: string, defaultEndpoint: string): string {
  const cleanUrl = removeTrailingSlash(baseUrl);

  try {
    const urlObj = new URL(cleanUrl);
    const hasCustomPath = urlObj.pathname && urlObj.pathname !== '/' && urlObj.pathname.length > 0;
    const hasCustomQuery = urlObj.search && urlObj.search.length > 0;

    if (hasCustomPath || hasCustomQuery) {
      // URL has a custom path or query strings - use it exactly as provided
      return cleanUrl;
    } else {
      // Standard WordPress installation - use REST route format with default endpoint
      return new URL(`/?rest_route=${defaultEndpoint}`, cleanUrl).toString();
    }
  } catch (error) {
    // Fallback to original behavior if URL parsing fails
    return new URL(`/?rest_route=${defaultEndpoint}`, cleanUrl).toString();
  }
}

function getMCPOAuthProvider(): MCPOAuthProvider {
  return (mcpOAuthProvider ??= new MCPOAuthProvider({
    serverUrl: getRequestUrl(),
    clientId: CONFIG.WP_OAUTH_CLIENT_ID,
  }));
}

async function getOAuthTokens(): Promise<WPTokens | null> {
  try {
    // Check if OAuth is enabled
    if (!CONFIG.OAUTH_ENABLED) {
      logger.debug('OAuth is disabled via configuration', 'AUTH');
      return null;
    }

    logger.auth('Attempting to get OAuth tokens for WordPress API (MCP-compliant)...');

    const serverUrl = getRequestUrl();
    const serverUrlHash = generateServerUrlHash(serverUrl);

    // Try to get existing valid tokens first
    const existingTokens = await getValidTokens(serverUrlHash);
    if (existingTokens) {
      logger.auth('Using existing valid tokens from persistent storage');
      return existingTokens;
    }

    logger.auth('No existing valid tokens found in persistent storage');
    logger.auth('Starting MCP-compliant OAuth 2.1 authentication flow');
    logger.auth('Your browser should open automatically for authentication');

    // Use MCP OAuth 2.1 provider for all sites
    if (CONFIG.OAUTH_FLOW_TYPE === 'authorization_code' && CONFIG.OAUTH_USE_PKCE) {
      // Use MCP-compliant OAuth 2.1 provider
      logger.auth('Using MCP-compliant OAuth 2.1 authorization code flow with PKCE');
      const provider = getMCPOAuthProvider();
      await provider.authorize();
      const tokens = await provider.tokens();

      if (tokens) {
        logger.auth('MCP OAuth 2.1 tokens obtained for WordPress API access');
        return tokens;
      } else {
        logger.warn('No tokens available after MCP OAuth 2.1 authentication', 'AUTH');
        return null;
      }
    } else {
      // Use legacy OAuth provider
      logger.warn('Using legacy OAuth provider. Consider enabling PKCE for MCP compliance', 'AUTH');

      // Initialize coordinator for legacy flow
      if (!authCoordinator) {
        if (!globalEvents) {
          globalEvents = new EventEmitter();
        }

        authCoordinator = createLazyWPAuthCoordinator(
          serverUrlHash,
          serverUrl,
          CONFIG.OAUTH_CALLBACK_PORT || 7665,
          globalEvents
        );
      }

      logger.auth('Starting legacy authentication via coordinator...');
      try {
        const tokens = await authCoordinator.waitForAuth();
        if (tokens) {
          logger.auth('Legacy tokens obtained for WordPress API access');
          return tokens;
        } else {
          logger.warn('No tokens available after legacy authentication', 'AUTH');
          return null;
        }
      } catch (authError) {
        logger.error('Legacy authentication via coordinator failed', 'AUTH', authError);
        throw authError;
      }
    }
  } catch (error) {
    logger.error('Error getting OAuth tokens', 'AUTH', error);
    return null;
  }
}

export async function recoverOAuthAuthorization(
  authorization: string | null,
  challenge?: WWWAuthenticateHeader,
  status: number = 401
): Promise<boolean> {
  if (
    !CONFIG.OAUTH_ENABLED ||
    CONFIG.JWT_TOKEN ||
    CONFIG.OAUTH_FLOW_TYPE !== 'authorization_code' ||
    !CONFIG.OAUTH_USE_PKCE
  )
    return false;
  if (authorization && !/^Bearer /i.test(authorization)) return false;
  const scopes =
    status === 401 || challenge?.error === 'insufficient_scope'
      ? challenge?.scope?.split(/\s+/).filter(Boolean)
      : undefined;
  if (status === 403 && !scopes?.length) return false;
  const current = await getValidTokens(generateServerUrlHash(getRequestUrl()));
  if (status === 403 && scopes?.every(scope => current?.scope?.split(' ').includes(scope)))
    return current?.access_token !== authorization?.slice(7);
  await getMCPOAuthProvider().authorize({
    rejectedToken: status === 401 ? authorization?.slice(7) : undefined,
    challenge,
    scopes,
  });
  return true;
}

/**
 * Get the current session ID
 */
export function getSessionId(): string | null {
  return globalSessionId;
}

function getCurrentApiUrl(): string {
  return process.env.WP_API_URL || CONFIG.WP_API_URL;
}

export function getRequestUrl(): string {
  return constructApiUrl(getCurrentApiUrl(), WP_MCP_ENDPOINT);
}

export function setWordPressSession(
  sessionId: string | undefined,
  version: string | undefined
): void {
  globalSessionId = sessionId ?? null;
  negotiatedProtocolVersion = version ?? null;
}

const LIVE_REQUEST_KEY = Symbol.for('@automattic/mcp-wordpress-remote:live-request');
type LiveRequest = (
  params: WordPressRequestParams,
  allowSessionRecovery: boolean
) => Promise<WordPressResponse>;

/** Share the active connection with consumers of the separate /lib bundle. */
export function bindWordPressRequest(request: LiveRequest): () => void {
  const shared = globalThis as Record<PropertyKey, unknown>;
  shared[LIVE_REQUEST_KEY] = request;
  return () => {
    if (shared[LIVE_REQUEST_KEY] === request) delete shared[LIVE_REQUEST_KEY];
  };
}

function cloneRequestData<T>(requestData: T): T {
  return JSON.parse(JSON.stringify(requestData)) as T;
}

function isInitializeRequest(requestData: any): boolean {
  return requestData?.method === 'initialize';
}

function recordProtocolVersion(requestData: any, result: any): void {
  if (!isInitializeRequest(requestData)) return;

  const version = result?.protocolVersion;
  if (typeof version !== 'string' || !version) return;
  if (negotiatedProtocolVersion && negotiatedProtocolVersion !== version) {
    throw new APIError(
      'WordPress changed the negotiated MCP protocol version; reconnect the client',
      0,
      getRequestUrl()
    );
  }
  negotiatedProtocolVersion = version;
}

function cacheInitializeRequest(requestData: any): void {
  lastInitializeRequest = cloneRequestData(requestData);
}

function parseApiErrorResponse(error: APIError): any {
  if (!error.response) {
    return null;
  }

  if (typeof error.response === 'string') {
    try {
      return JSON.parse(error.response);
    } catch {
      return null;
    }
  }

  return error.response;
}

function isInvalidSessionError(error: APIError): boolean {
  const errorResponse = parseApiErrorResponse(error);
  const jsonRpcError =
    errorResponse?.error && typeof errorResponse.error === 'object'
      ? errorResponse.error
      : errorResponse;
  const code = typeof jsonRpcError?.code === 'number' ? jsonRpcError.code : null;
  const message = typeof jsonRpcError?.message === 'string' ? jsonRpcError.message : '';

  return (
    code !== null &&
    INVALID_SESSION_ERROR_CODES.has(code) &&
    (message === INVALID_SESSION_ERROR_MESSAGE ||
      message.includes(SESSION_NOT_FOUND_ERROR_MESSAGE) ||
      message.includes(INVALID_SESSION_ERROR_MESSAGE))
  );
}

function updateSessionId(sessionId: string): void {
  if (globalSessionId === sessionId) {
    return;
  }

  globalSessionId = sessionId;
  logger.info(`Session ID received from WordPress: ${globalSessionId}`, 'SESSION');
}

interface RequestExecutionResult {
  responseData: WordPressResponse;
  sessionIdUsed: string | null;
}

/**
 * @param options.allowUnauthenticated With OAuth enabled, permit missing credentials so
 * the server can issue a challenge; without a configured username, use cached tokens only.
 * @param options.interactiveAuth Set false to use only valid cached OAuth tokens, without
 * refresh or browser authorization. Configured JWT and Basic authentication still apply.
 */
export async function getWordPressHeaders(
  requestData: any,
  options: { allowUnauthenticated?: boolean; interactiveAuth?: boolean } = {}
): Promise<Record<string, string>> {
  validateEnvironment();
  // Prepare authorization header - try authentication methods in order of priority
  let authHeader: string = '';

  // 1. JWT Token (highest priority)
  if (CONFIG.JWT_TOKEN) {
    authHeader = `Bearer ${CONFIG.JWT_TOKEN}`;
    logger.auth('Using JWT token authentication');
    logger.debug(`Token length: ${CONFIG.JWT_TOKEN.length}`, 'AUTH');
  }
  // 2. OAuth (if enabled and no JWT)
  else if (CONFIG.OAUTH_ENABLED) {
    logger.auth('OAuth is the primary authentication method - attempting to get tokens...');
    const oauthTokens =
      options.interactiveAuth === false || (options.allowUnauthenticated && !CONFIG.WP_API_USERNAME)
        ? await getValidTokens(generateServerUrlHash(getRequestUrl()))
        : await getOAuthTokens();
    if (oauthTokens) {
      authHeader = `Bearer ${oauthTokens.access_token}`;
      logger.auth('Using OAuth token authentication for WordPress API');
      logger.debug(`Token length: ${oauthTokens.access_token.length}`, 'AUTH');
    } else {
      // OAuth failed but it's the primary method, try fallback to Basic Auth
      logger.warn('OAuth authentication failed, trying Basic Auth fallback', 'AUTH');
    }
  }

  // 3. Basic Auth (fallback or when OAuth is disabled)
  if (!authHeader && CONFIG.WP_API_USERNAME && CONFIG.WP_API_PASSWORD) {
    // Determine which credentials to use based on the method and params
    let username: string;
    let password: string;

    const method = requestData?.method;
    const toolName = requestData?.params?.name || requestData?.params?.tool;

    if (method === 'tools/call' && toolName && toolName.startsWith('wc_reports_')) {
      // Use WooCommerce credentials for WooCommerce report tools
      username = CONFIG.WOO_CUSTOMER_KEY!;
      password = CONFIG.WOO_CUSTOMER_SECRET!;

      logger.auth(`Using WooCommerce credentials for tool: ${toolName}`);

      // Validate WooCommerce credentials
      if (!username || !password) {
        throw new AuthError(
          'Missing WooCommerce credentials. Please set WOO_CUSTOMER_KEY and WOO_CUSTOMER_SECRET environment variables.',
          'WOOCOMMERCE_CREDENTIALS'
        );
      }
    } else {
      // Use standard WordPress credentials for other methods
      username = CONFIG.WP_API_USERNAME!;
      password = CONFIG.WP_API_PASSWORD!;

      logger.auth(`Using WordPress Basic Auth for method: ${method || 'unknown'}`);
    }

    // Log credential information (without exposing the actual values)
    logger.debug(`Username length: ${username ? username.length : 0}`, 'AUTH');
    logger.debug(`Password length: ${password ? password.length : 0}`, 'AUTH');

    // Prepare Basic auth header
    const auth = Buffer.from(`${username}:${password}`).toString('base64');
    authHeader = `Basic ${auth}`;
    logger.debug(`Auth header length: ${auth.length}`, 'AUTH');
  }

  // Get custom headers early to check if they can serve as authentication
  const customHeaders = getCustomHeaders();
  // Header names are case-insensitive; configuration cannot override negotiation.
  for (const name of Object.keys(customHeaders)) {
    if (name.toLowerCase() === 'mcp-protocol-version') delete customHeaders[name];
  }
  const hasCustomHeaders = Object.keys(customHeaders).length > 0;

  // Ensure we have an authorization header OR custom headers for authentication
  if (!authHeader && !hasCustomHeaders && !(options.allowUnauthenticated && CONFIG.OAUTH_ENABLED)) {
    throw new AuthError(
      'No authentication method available. Please configure JWT_TOKEN, OAuth, Basic Auth (WP_API_USERNAME+WP_API_PASSWORD), or CUSTOM_HEADERS.',
      'NO_AUTH_METHOD'
    );
  }

  if (authHeader) {
    for (const name of Object.keys(customHeaders)) {
      if (name.toLowerCase() === 'authorization') delete customHeaders[name];
    }
    customHeaders.Authorization = authHeader;
  }
  return customHeaders;
}

async function executeWordPressRequest(
  requestData: any,
  sessionIdUsed: string | null
): Promise<RequestExecutionResult> {
  const url = getRequestUrl();

  const method = 'POST';

  logger.api(`Request method: ${requestData.method || 'unknown'} (JSON-RPC)`);
  const headers: Record<string, string> = {
    ...(await getWordPressHeaders(requestData)),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const version = isInitializeRequest(requestData)
    ? requestData.params?.protocolVersion
    : negotiatedProtocolVersion;
  if (typeof version === 'string' && version) headers['MCP-Protocol-Version'] = version;
  if (sessionIdUsed) headers['Mcp-Session-Id'] = sessionIdUsed;

  // Bound the request so a stalled upstream fails fast with a clear error
  // instead of hanging until the OS TCP timeout. The initialize handshake —
  // what the MCP client waits on at startup — gets the tighter budget.
  const timeoutMs = isInitializeRequest(requestData)
    ? CONFIG.WP_API_INIT_TIMEOUT
    : CONFIG.WP_API_TIMEOUT;

  const fetchOptions: RequestInit = {
    method,
    headers,
    body: JSON.stringify(requestData),
    signal: AbortSignal.timeout(timeoutMs),
  };

  try {
    logger.api('Sending request to WordPress API...');
    logger.debug(`Request URL: ${url}`, 'API');
    logger.debug(`Request method: ${method} (timeout ${timeoutMs}ms)`, 'API');
    const response = await proxyFetch(url, fetchOptions);
    logger.debug(`Response status: ${response.status}`, 'API');

    const rawBody = await response.text();

    // Handle error responses
    if (!response.ok) {
      logger.error(`API error response: ${rawBody}`, 'API');
      throw new APIError(
        `WordPress API error (${response.status}): ${rawBody}`,
        response.status,
        url,
        rawBody
      );
    }

    // MCP Streamable HTTP transport may respond with either application/json
    // (single-shot) or text/event-stream (SSE frames). Branch on Content-Type.
    const contentType = response.headers.get('content-type') ?? '';
    let responseData: unknown;
    if (contentType.includes('text/event-stream')) {
      responseData = parseSSEMessage(rawBody);
      logger.debug('Parsed text/event-stream response body', 'API');
    } else {
      responseData = JSON.parse(rawBody);
    }

    // Accept session updates whenever WordPress provides one.
    const sessionIdHeader = response.headers.get('Mcp-Session-Id');
    if (sessionIdHeader) {
      updateSessionId(sessionIdHeader);
    }

    logger.api('Response received successfully');
    logger.debug(`Response data: ${JSON.stringify(responseData)}`, 'API');

    // Handle response format based on transport type
    if (responseData && typeof responseData === 'object') {
      const jsonrpcResponse = responseData as any; // Type assertion for JSON-RPC response
      // Check if this is a JSON-RPC response
      if (jsonrpcResponse.jsonrpc === '2.0') {
        if (jsonrpcResponse.error) {
          // Handle JSON-RPC error response
          logger.error(`JSON-RPC error response: ${JSON.stringify(jsonrpcResponse.error)}`, 'API');
          throw new APIError(
            `WordPress JSON-RPC error: ${jsonrpcResponse.error.message}`,
            jsonrpcResponse.error.code || 500,
            url,
            jsonrpcResponse.error
          );
        } else if (jsonrpcResponse.result !== undefined) {
          recordProtocolVersion(requestData, jsonrpcResponse.result);
          // Extract result from JSON-RPC response
          return {
            responseData: jsonrpcResponse.result as WordPressResponse,
            sessionIdUsed,
          };
        }
      }
    }

    // Preserve the library helper response contract for non-JSON-RPC replies.
    recordProtocolVersion(requestData, responseData);
    return {
      responseData: responseData as WordPressResponse,
      sessionIdUsed,
    };
  } catch (error) {
    if (error instanceof APIError) {
      throw error;
    }

    // Below-HTTP failure (TLS, DNS, refused, timeout). Surface the underlying
    // code and an actionable hint so the cause is never swallowed.
    // AbortSignal.timeout rejects with a DOMException named "TimeoutError"
    // (node-fetch uses "AbortError"). DOMException is not `instanceof Error` in
    // Node, so match on the name directly. Normalize to ETIMEDOUT so it carries
    // a meaningful code and hint.
    const errorName = (error as { name?: unknown })?.name;
    const isTimeout = errorName === 'TimeoutError' || errorName === 'AbortError';
    const code = isTimeout ? 'ETIMEDOUT' : extractNetworkErrorCode(error);
    const hint = getConnectionErrorHint(code);
    // Prefer the deepest cause message so a TLS detail ("unable to verify the
    // first certificate") survives instead of undici's generic "fetch failed".
    const errorMessage = isTimeout
      ? `WordPress API request timed out after ${timeoutMs}ms`
      : extractNetworkErrorMessage(error);
    logger.error(`Error in wpRequest: ${errorMessage}${code ? ` (${code})` : ''}`, 'API');
    if (hint) {
      logger.error(hint, 'API');
    }
    throw new APIError(errorMessage, 0, url, undefined, code);
  }
}

async function refreshSession(failedSessionId: string | null): Promise<void> {
  if (failedSessionId && globalSessionId && globalSessionId !== failedSessionId) {
    logger.info(
      'Detected newer session while handling invalid-session error; skipping refresh',
      'SESSION'
    );
    return;
  }

  if (sessionRefreshPromise) {
    logger.info('Waiting for in-flight WordPress session refresh', 'SESSION');
    await sessionRefreshPromise;
    return;
  }

  if (!lastInitializeRequest) {
    throw new APIError(
      'Cannot refresh WordPress session before initialize has completed',
      0,
      getRequestUrl()
    );
  }

  sessionRefreshPromise = (async () => {
    logger.warn('WordPress session rejected; refreshing session via initialize', 'SESSION');
    globalSessionId = null;

    await executeWordPressRequest(lastInitializeRequest, null);

    if (!globalSessionId) {
      throw new APIError(
        'WordPress initialize did not return a session ID during refresh',
        0,
        getRequestUrl()
      );
    }
  })();

  try {
    await sessionRefreshPromise;
  } finally {
    sessionRefreshPromise = null;
  }
}

/**
 * Send one request to WordPress. While the proxy is running, the request rides its live
 * connection and uses the proxy's session recovery by default.
 *
 * @param useJsonRpc Deprecated and ignored; requests are always sent as JSON-RPC.
 * @param options.allowSessionRecovery Set false to return session rejections without
 * recovery or replay, on both the live proxy connection and standalone requests.
 */
export async function wpRequest(
  requestData: any,
  useJsonRpc: boolean = true,
  options: { allowSessionRecovery?: boolean } = {}
): Promise<WordPressResponse> {
  // Accept both existing helper argument shapes, but always send standard JSON-RPC.
  if (requestData.jsonrpc !== '2.0') {
    const { method, id, params, ...arguments_ } = requestData;
    requestData = { jsonrpc: '2.0', id: id ?? randomUUID(), method, params: params ?? arguments_ };
  }
  const liveRequest = (globalThis as Record<PropertyKey, unknown>)[LIVE_REQUEST_KEY] as
    | LiveRequest
    | undefined;
  const allowSessionRecovery = options.allowSessionRecovery !== false;
  if (liveRequest) {
    return liveRequest({ method: requestData.method, ...requestData.params }, allowSessionRecovery);
  }

  // Validate environment variables first
  validateEnvironment();

  if (isInitializeRequest(requestData)) {
    cacheInitializeRequest(requestData);
  }

  const sessionIdUsed = globalSessionId;

  try {
    const result = await executeWordPressRequest(requestData, sessionIdUsed);
    return result.responseData;
  } catch (error) {
    if (
      error instanceof APIError &&
      allowSessionRecovery &&
      !isInitializeRequest(requestData) &&
      isInvalidSessionError(error)
    ) {
      logger.warn('WordPress session expired; attempting one-time recovery', 'SESSION', {
        method: requestData?.method || 'unknown',
        sessionIdUsed: sessionIdUsed || 'none',
      });

      await refreshSession(sessionIdUsed);

      const retriedResult = await executeWordPressRequest(requestData, globalSessionId);
      return retriedResult.responseData;
    }

    if (error instanceof APIError) {
      throw error;
    }

    const code = extractNetworkErrorCode(error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error(`Error in wpRequest: ${errorMessage}${code ? ` (${code})` : ''}`, 'API');
    throw new APIError(errorMessage, 0, getRequestUrl(), undefined, code);
  }
}
