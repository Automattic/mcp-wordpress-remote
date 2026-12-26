import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { JSONRPCMessage, JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CONFIG } from './config.js';
import { proxyFetch } from './fetch-utils.js';
import { recoverOAuthAuthorization, getRequestUrl, getWordPressHeaders } from './wordpress-api.js';
import { parseWWWAuthenticateHeader } from './mcp-oauth-utils.js';
import { APIError } from './oauth-types.js';
import {
  extractNetworkErrorCode,
  extractNetworkErrorMessage,
  MCP_SESSION_NOT_FOUND_ERROR_CODE,
} from './error-utils.js';
import { logger } from './utils.js';

/** Request `_meta` key that carries the protocol version on 2026 stateless requests. */
export const PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion';
/** Request `_meta` key that identifies the client on 2026 stateless requests. */
export const CLIENT_INFO_META = 'io.modelcontextprotocol/clientInfo';

/** Methods whose 2026 HTTP requests carry an `Mcp-Name` header. */
const NAMED_METHODS = new Set(['tools/call', 'resources/read', 'prompts/get']);
const SESSION_HEADER = 'Mcp-Session-Id';
export const SESSION_END_TIMEOUT_MS = 1500;
const CONNECTION_SETUP_ERRORS = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

/**
 * `not-sent` permits returning the original rejection after a failed resend;
 * `no-response` means execution is uncertain or the response was incomplete;
 * `response` means an HTTP response arrived before the failure.
 */
export type RequestFailure = 'not-sent' | 'no-response' | 'response';

/** A tool argument that a 2026 server asks to be mirrored into an `Mcp-Param-*` header. */
interface HeaderParam {
  header: string;
  path: string[];
}

export type WordPressTransport = StreamableHTTPClientTransport & {
  /** Set the session ID used for subsequent HTTP requests. */
  setSessionId(id: string | undefined): void;
  /** Try DELETE until the supplied deadline, or for up to 1.5 seconds by default. Warn on failure without rejecting. */
  endSession(id: string, version: string, deadline?: AbortSignal): Promise<void>;
  /** Abandon an in-flight request by closing its response stream (2026 HTTP cancellation). */
  cancelRequest(id: string | number): void;
  /** Learn `x-mcp-header` annotations from a `tools/list` result. */
  rememberTools(tools: unknown[]): void;
};

/** Encode a header value, using the Base64 sentinel when it is not plain, trimmed ASCII. */
function headerValue(value: string): string {
  const safe =
    /^[\x20-\x7e]*$/.test(value) && value.trim() === value && !/^=\?base64\?.*\?=$/.test(value);
  return safe ? value : `=?base64?${Buffer.from(value).toString('base64')}?=`;
}

/** Collect annotations reachable from the schema root through `properties` keys only. */
function collectHeaderParams(schema: unknown, path: string[] = []): HeaderParam[] {
  const properties = (schema as { properties?: unknown } | null)?.properties;
  if (!properties || typeof properties !== 'object') return [];
  return Object.entries(properties).flatMap(([key, child]) => {
    const name = (child as Record<string, unknown> | null)?.['x-mcp-header'];
    const own =
      typeof name === 'string' ? [{ header: `Mcp-Param-${name}`, path: [...path, key] }] : [];
    return [...own, ...collectHeaderParams(child, [...path, key])];
  });
}

/**
 * Whether a 401 refused the bearer token. A challenge for another scheme, such as
 * HTTP Basic in front of the site, is not a rejected token. WordPress core sends
 * no challenge at all, so a missing header counts as a bearer rejection.
 */
function isBearerChallenge(challenge: string | null): boolean {
  return challenge === null || parseWWWAuthenticateHeader(challenge).scheme === 'Bearer';
}

function valueAtPath(value: unknown, path: string[]): unknown {
  return path.reduce<unknown>(
    (node, key) =>
      node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined,
    value
  );
}

/** Keep auth and HTTP framing outside the messages being forwarded. */
export function createWordPressTransport(
  onFailure: (message: JSONRPCMessage | undefined, error: Error, failure: RequestFailure) => void,
  onResponse?: (id: string | number, issuedSessionId?: string, sessionRejected?: boolean) => void
): WordPressTransport {
  const inflight = new Map<string | number, () => void>();
  const toolHeaders = new Map<string, HeaderParam[]>();
  const scopeAttempts = new Set<string>();
  const scopeCounts = new Map<string, number>();
  // The SDK applies requestInit.headers after its stored session ID. Use the ID accepted by the bridge.
  const sessionHeaders = new Headers({ [SESSION_HEADER]: '' });
  const requestHeaders = async (
    message: JSONRPCMessage | undefined,
    init: RequestInit | undefined,
    options: { allowUnauthenticated: boolean; interactiveAuth?: boolean }
  ) => {
    const headers = new Headers(await getWordPressHeaders(message, options));
    // The transport owns session/framing headers; configuration cannot replace them.
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
    if (
      !headers.get(SESSION_HEADER) ||
      (message && 'method' in message && message.method === 'initialize')
    ) {
      headers.delete(SESSION_HEADER);
    }
    return headers;
  };
  const send = async (
    url: string | URL,
    init: RequestInit | undefined,
    retried: boolean
  ): Promise<Response> => {
    const message: JSONRPCMessage | undefined =
      typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const request = message && 'method' in message && 'id' in message ? message : undefined;
    const controller = new AbortController();
    // Cancellation by the client and abort by the SDK both mean the request was abandoned.
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      controller.abort();
    };
    if (request) inflight.set(request.id, cancel);
    init?.signal?.addEventListener('abort', cancel, { once: true });
    if (init?.signal?.aborted) cancel();
    const timeoutMs =
      message && 'method' in message && message.method === 'initialize'
        ? CONFIG.WP_API_INIT_TIMEOUT
        : CONFIG.WP_API_TIMEOUT;
    let timedOut = false;
    let attemptingRequest = false;
    let receivedResponse = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      init?.signal?.removeEventListener('abort', cancel);
      if (request && inflight.get(request.id) === cancel) inflight.delete(request.id);
    };
    const failure = (error: unknown, streamFailed = false): APIError => {
      cleanup();
      const apiError =
        error instanceof APIError
          ? error
          : new APIError(
              timedOut
                ? `WordPress API request timed out after ${timeoutMs}ms`
                : extractNetworkErrorMessage(error),
              0,
              String(url),
              undefined,
              timedOut ? 'ETIMEDOUT' : extractNetworkErrorCode(error)
            );
      let outcome: RequestFailure = 'not-sent';
      if (streamFailed || timedOut) outcome = 'no-response';
      else if (receivedResponse) outcome = 'response';
      // Some connection failures happen after WordPress may already have received the request.
      else if (attemptingRequest && !CONNECTION_SETUP_ERRORS.has(apiError.code ?? ''))
        outcome = 'no-response';
      onFailure(message, apiError, outcome);
      return apiError;
    };

    try {
      const headers = await requestHeaders(message, init, { allowUnauthenticated: !retried });
      // Start the deadline after authentication: an interactive OAuth login must not
      // count against it. The GET stream and subscriptions/listen are long-lived by design.
      if (init?.method !== 'GET' && request?.method !== 'subscriptions/listen') {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      }
      const params = message && 'params' in message ? message.params : undefined;
      const metadataVersion = params?._meta?.[PROTOCOL_VERSION_META];
      const version =
        metadataVersion ??
        (message && 'method' in message && message.method === 'initialize'
          ? params?.protocolVersion
          : undefined);
      if (typeof version === 'string') headers.set('MCP-Protocol-Version', version);
      if (typeof metadataVersion === 'string' && message && 'method' in message) {
        headers.set('Mcp-Method', message.method);
        const name = message.method === 'resources/read' ? params?.uri : params?.name;
        if (NAMED_METHODS.has(message.method) && typeof name === 'string') {
          headers.set('Mcp-Name', headerValue(name));
        }
        if (message.method === 'tools/call' && typeof name === 'string') {
          for (const { header, path } of toolHeaders.get(name) ?? []) {
            const value = valueAtPath(params?.arguments, path);
            if (['string', 'number', 'boolean'].includes(typeof value)) {
              headers.set(header, headerValue(String(value)));
            }
          }
        }
      }
      if (controller.signal.aborted) throw new Error('WordPress request aborted');
      attemptingRequest = true;
      const response = await proxyFetch(String(url), {
        ...init,
        headers,
        signal: controller.signal,
      });
      receivedResponse = true;
      if (request) {
        const issuedSessionId =
          request.method === 'initialize' && response.ok
            ? (response.headers.get(SESSION_HEADER) ?? undefined)
            : undefined;
        onResponse?.(request.id, issuedSessionId);
      }
      const challenge = parseWWWAuthenticateHeader(response.headers.get('WWW-Authenticate') ?? '');
      const operationKey = JSON.stringify([
        request?.method,
        request?.params?.name ?? request?.params?.uri,
      ]);
      const scopeKey = JSON.stringify([
        request?.method,
        request?.params?.name,
        challenge.scope?.split(/\s+/).sort(),
      ]);
      const canRecover =
        !retried &&
        ((response.status === 401 && isBearerChallenge(response.headers.get('WWW-Authenticate'))) ||
          (response.status === 403 &&
            challenge.error === 'insufficient_scope' &&
            !!challenge.scope &&
            !scopeAttempts.has(scopeKey) &&
            (scopeCounts.get(operationKey) ?? 0) < 2));
      if (canRecover) {
        if (response.status === 403) {
          scopeAttempts.add(scopeKey);
          scopeCounts.set(operationKey, (scopeCounts.get(operationKey) ?? 0) + 1);
        }
        // Keep cancellation registered while consent is pending, but pause the HTTP deadline.
        clearTimeout(timer);
        const recovered = await recoverOAuthAuthorization(
          headers.get('Authorization'),
          challenge,
          response.status
        );
        if (recovered) {
          await response.body?.cancel();
          cleanup();
          if (cancelled) return new Response(null, { status: 202 });
          return send(url, init, true);
        }
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      }
      const reader = response.body?.getReader();
      // The SDK releases bodies it does not read (202, 405). The pull pending since
      // construction then resumes on a closed controller and must stay quiet.
      let released = false;
      const stream = reader
        ? new ReadableStream<Uint8Array>({
            async pull(output) {
              try {
                const { value, done } = await reader.read();
                if (released) return;
                if (done) {
                  cleanup();
                  output.close();
                } else output.enqueue(value);
              } catch (error) {
                if (released) return;
                if (cancelled) {
                  cleanup();
                  output.close();
                } else output.error(failure(error, true));
              }
            },
            async cancel(reason) {
              released = true;
              cleanup();
              await reader.cancel(reason);
            },
          })
        : null;
      if (!stream) cleanup();
      const wrapped = new Response(stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
      // The SDK must inspect manual redirects before enforcing its origin policy.
      const sdkRedirect =
        init?.redirect === 'manual' && [301, 302, 303, 307, 308].includes(response.status);
      if (!response.ok && init?.method === 'POST' && !sdkRedirect) {
        const text = await wrapped.text();
        let rpc: JSONRPCMessage | undefined;
        try {
          rpc = JSONRPCMessageSchema.parse(JSON.parse(text));
        } catch {}
        // The SDK otherwise discards JSON-RPC errors carried by non-2xx HTTP statuses.
        if (rpc && 'error' in rpc) {
          if (
            request &&
            rpc.id === request.id &&
            rpc.error.code === MCP_SESSION_NOT_FOUND_ERROR_CODE &&
            headers.has(SESSION_HEADER)
          ) {
            onResponse?.(request.id, undefined, true);
          }
          return new Response(JSON.stringify(rpc), {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new APIError(
          `WordPress API error (${response.status}): ${text}`,
          response.status,
          String(url),
          text
        );
      }
      return wrapped;
    } catch (error) {
      // A cancelled request ends quietly; the client already abandoned it.
      if (cancelled) {
        cleanup();
        return new Response(null, { status: 202 });
      }
      throw failure(error);
    }
  };
  const deleteFetch: FetchLike = async (url, init) => {
    const headers = await requestHeaders(undefined, init, {
      allowUnauthenticated: true,
      interactiveAuth: false,
    });
    init?.signal?.throwIfAborted();
    return proxyFetch(String(url), { ...init, headers });
  };
  const endpoint = new URL(getRequestUrl());
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: (url, init) => send(url, init, false),
    requestInit: { headers: sessionHeaders },
  });
  return Object.assign(transport, {
    setSessionId(id: string | undefined) {
      sessionHeaders.set(SESSION_HEADER, id ?? '');
    },
    async endSession(id: string, version: string, deadline?: AbortSignal) {
      const signal = deadline ?? AbortSignal.timeout(SESSION_END_TIMEOUT_MS);
      if (signal.aborted) return;
      // An abandoned session can end while the bridge is still using another session.
      const cleanup = new StreamableHTTPClientTransport(endpoint, {
        sessionId: id,
        fetch: deleteFetch,
      });
      cleanup.setProtocolVersion(version);
      await cleanup.start();
      let abort: (() => void) | undefined;
      try {
        const ended = await Promise.race([
          cleanup.terminateSession().then(
            () => true,
            () => false
          ),
          new Promise<false>(resolve => {
            abort = () => resolve(false);
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
          }),
        ]);
        if (!ended) logger.warn('WordPress session could not be ended', 'SESSION');
      } finally {
        if (abort) signal.removeEventListener('abort', abort);
        await cleanup.close();
      }
    },
    cancelRequest(id: string | number) {
      inflight.get(id)?.();
    },
    rememberTools(tools: unknown[]) {
      for (const tool of tools) {
        const { name, inputSchema } = (tool ?? {}) as { name?: unknown; inputSchema?: unknown };
        if (typeof name === 'string') toolHeaders.set(name, collectHeaderParams(inputSchema));
      }
    },
  });
}
