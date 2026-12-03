import { randomUUID } from 'node:crypto';
import { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  JSONRPCError,
  JSONRPCMessage,
  JSONRPCRequest,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { CONFIG, MCP_WORDPRESS_REMOTE_VERSION } from './config.js';
import { APIError } from './oauth-types.js';
import {
  apiErrorToMcpError,
  describeConnectionError,
  isTimeoutCode,
  MCP_SESSION_NOT_FOUND_ERROR_CODE,
  MCP_TIMEOUT_ERROR_CODE,
} from './error-utils.js';
import { runToolCallHooks } from './tool-call-hooks.js';
import { bindWordPressRequest, setWordPressSession } from './wordpress-api.js';
import {
  CLIENT_INFO_META,
  PROTOCOL_VERSION_META,
  RequestFailure,
  SESSION_END_TIMEOUT_MS,
  WordPressTransport,
} from './wordpress-transport.js';
import { setClientInfo } from './fetch-utils.js';
import { WordPressRequestParams, WordPressResponse } from './types.js';
import { logger } from './utils.js';

type Session = {
  id: string;
  version: string;
  initialize: JSONRPCRequest;
  recovery?: Promise<void>;
};

type Pending = {
  request: JSONRPCRequest;
  // Only session-bound, eligible requests can start recovery.
  session?: Session;
  // A resend retains its initial error until WordPress confirms what happened.
  originalError?: JSONRPCError;
  internal?: boolean;
  cancelled?: boolean;
  responseStarted?: boolean;
  // Keep the HTTP rejection evidence after the SDK receives the JSON-RPC error.
  sessionRejected?: boolean;
  issuedSessionId?: string;
  responseTimer?: ReturnType<typeof setTimeout>;
  resolve?: (result: WordPressResponse) => void;
  reject?: (error: Error) => void;
};

type Recovery = {
  entry: Pending;
  version: string;
  done?: Promise<void>;
};

const asRequest = (message: JSONRPCMessage | undefined): JSONRPCRequest | undefined =>
  message && 'method' in message && 'id' in message ? message : undefined;
/** 2026 stateless requests carry their protocol version in `_meta`. */
const isStateless = (message: JSONRPCMessage): boolean =>
  'method' in message && typeof message.params?._meta?.[PROTOCOL_VERSION_META] === 'string';

function failureReason(error: unknown): string {
  if (error instanceof APIError && error.statusCode) return `HTTP ${error.statusCode}`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Forward messages, correlate hook requests and recover expired WordPress sessions.
 * The WordPress transport enforces HTTP deadlines and reports them via `fail`.
 */
export async function startPassThrough(local: Transport, remote: WordPressTransport) {
  const pending = new Map<string | number, Pending>();
  let initializeId: string | number | undefined;
  let init: Promise<void> | undefined;
  let settleInit: (() => void) | undefined;
  let initError: Error | undefined;
  let session: Session | undefined;
  let recovering: Recovery | undefined;
  const issuedSessions = new Map<string, string>();
  const endingSessions = new Map<string, Promise<void>>();
  let closing: Promise<void> | undefined;
  let shutdownSignal: AbortSignal | undefined;

  const output = (message: JSONRPCMessage) => {
    void local
      .send(message)
      .catch(error => logger.error('Cannot write client response', 'PROXY', error));
  };
  const outputError = (id: string | number, error: McpError) => {
    output({
      jsonrpc: '2.0',
      id,
      error: { code: error.code, message: error.message, data: error.data },
    });
  };
  const finish = (id: string | number) => {
    const entry = pending.get(id);
    pending.delete(id);
    clearTimeout(entry?.responseTimer);
    return entry;
  };
  const deliver = (entry: Pending | undefined, message: JSONRPCMessage) => {
    if (entry?.resolve) {
      if ('result' in message) entry.resolve(message.result);
      else if ('error' in message)
        entry.reject?.(new McpError(message.error.code, message.error.message, message.error.data));
      return;
    }
    output(message);
    if (entry?.request.method === 'tools/call' && 'result' in message) {
      runToolCallHooks({ name: String(entry.request.params?.name ?? ''), wpRequest: hookRequest });
    }
  };
  const fail = (failed: JSONRPCMessage | undefined, error: Error, failure?: RequestFailure) => {
    const message = asRequest(failed);
    if (!message) {
      logger.error('WordPress transport error', 'PROXY', error);
      return;
    }
    const entry = finish(message.id);
    if (!entry) return;
    // Handle a resend or internal initialize before the client's initialize fallback.
    if (entry.originalError)
      logger.warn('WordPress request resend failed', 'SESSION', failureReason(error));
    if (entry.originalError && (failure === 'not-sent' || (!failure && !entry.responseStarted))) {
      deliver(entry, entry.originalError);
      return;
    }
    if (entry.internal) {
      entry.reject?.(error);
      return;
    }
    if (message.method === 'initialize') {
      initError = error;
      if (entry.reject) {
        entry.reject(error);
        settleInit?.();
        return;
      }
      const info = describeConnectionError(error);
      // Preserve the existing degraded handshake, using the client's own offered version.
      const version = message.params?.protocolVersion;
      if (typeof version === 'string') {
        output({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: version,
            serverInfo: {
              name: 'WordPress MCP Remote Proxy',
              version: MCP_WORDPRESS_REMOTE_VERSION,
            },
            capabilities: {
              experimental: { connectionFailed: info.code ? { code: info.code } : {} },
            },
            instructions: `MCP WordPress Remote Proxy Server (Connection Failed${info.code ? `: ${info.code}` : ''})`,
          },
        });
        settleInit?.();
        return;
      }
    }
    const incompleteResend = entry.originalError && failure === 'no-response';
    const parts = error instanceof APIError ? apiErrorToMcpError(error) : undefined;
    const clientError =
      incompleteResend && !(error instanceof APIError && isTimeoutCode(error.code))
        ? new McpError(
            MCP_TIMEOUT_ERROR_CODE,
            'WordPress did not return a complete response to the resent request',
            parts?.data
          )
        : new McpError(parts?.code ?? -32603, error.message, parts?.data);
    if (entry.reject) {
      entry.reject(incompleteResend ? clientError : error);
      return;
    }
    outputError(message.id, clientError);
    if (message.id === initializeId) settleInit?.();
  };

  async function forward(message: JSONRPCMessage) {
    try {
      logger.debug(
        `Forwarding client message: ${'method' in message ? message.method : 'response'}`,
        'PROXY'
      );
      await remote.send(message);
    } catch (error) {
      fail(message, error instanceof Error ? error : new Error(String(error)));
    }
  }

  async function forwardDuringRecovery(entry: Pending, timeout: number) {
    await forward(entry.request);
    if (pending.get(entry.request.id) !== entry || entry.request.method === 'subscriptions/listen')
      return;
    // An accepted HTTP request can still end without its JSON-RPC response.
    entry.responseTimer = setTimeout(() => {
      remote.cancelRequest(entry.request.id);
      fail(entry.request, new Error('WordPress did not answer the request'), 'no-response');
    }, timeout);
  }

  async function send(
    message: JSONRPCMessage,
    callbacks?: Pick<Pending, 'resolve' | 'reject'>,
    allowSessionRecovery = true
  ) {
    const request = asRequest(message);
    // 2026 HTTP has no client notifications: cancelling means closing the request's stream.
    if (!request && 'method' in message && message.method === 'notifications/cancelled') {
      const id = message.params?.requestId;
      const entry = typeof id === 'string' || typeof id === 'number' ? pending.get(id) : undefined;
      if (entry && isStateless(entry.request)) {
        finish(entry.request.id);
        remote.cancelRequest(entry.request.id);
        return;
      }
      if (entry) entry.cancelled = true;
    }
    if (request?.method === 'initialize') {
      initializeId = request.id;
      initError = undefined;
      init = new Promise<void>(resolve => {
        settleInit = resolve;
      });
    } else if ('method' in message && !isStateless(message)) {
      // 2026 stateless requests never wait on a legacy initialize.
      await init;
      if (initError) {
        if (request) {
          const info = describeConnectionError(initError);
          const error = new McpError(
            -32603,
            `Cannot process ${request.method}: WordPress connection failed during initialization`,
            { reason: 'failed', ...info }
          );
          if (callbacks?.reject) callbacks.reject(error);
          else outputError(request.id, error);
        }
        return;
      }
      await session?.recovery?.catch(() => {});
    }
    if (closing) {
      callbacks?.reject?.(new Error('WordPress connection closed'));
      return;
    }
    if (request) {
      pending.set(request.id, {
        request,
        session:
          allowSessionRecovery && request.method !== 'initialize' && !isStateless(request)
            ? session
            : undefined,
        ...callbacks,
      });
    }
    await forward(message);
  }

  const endSession = (id: string, version: string) => {
    const ending = endingSessions.get(id);
    if (ending) return ending;
    const attempt = remote.endSession(id, version, shutdownSignal).finally(() => {
      // Shutdown and recovery can both ask to end the same session.
      issuedSessions.delete(id);
      if (!closing) endingSessions.delete(id);
    });
    endingSessions.set(id, attempt);
    return attempt;
  };

  async function recover(expired: Session, initializing: Recovery) {
    logger.info('WordPress session expired; starting a new session', 'SESSION');
    const { entry } = initializing;
    let replaced = false;
    try {
      const result = await new Promise<WordPressResponse>((resolve, reject) => {
        entry.resolve = resolve;
        entry.reject = reject;
        pending.set(entry.request.id, entry);
        void forwardDuringRecovery(entry, CONFIG.WP_API_INIT_TIMEOUT);
      });
      const id = entry.issuedSessionId;
      const version = result.protocolVersion;
      if (typeof version === 'string') initializing.version = version;
      if (!id || id === expired.id || version !== expired.version) {
        throw new Error(
          'WordPress did not initialize a new session with the negotiated protocol version'
        );
      }
      if (session !== expired || closing)
        throw new Error('WordPress session changed during recovery');
      remote.setSessionId(id);
      await remote.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      if (session !== expired || closing)
        throw new Error('WordPress session changed during recovery');
      session = { id, version: expired.version, initialize: expired.initialize };
      setWordPressSession(id, expired.version);
      replaced = true;
    } finally {
      if (!replaced) {
        if (session === expired && !closing) remote.setSessionId(expired.id);
        const id = entry.issuedSessionId;
        if (id && id !== expired.id && id !== session?.id)
          await endSession(id, initializing.version);
      }
    }
  }

  async function retry(entry: Pending, expired: Session, originalError: JSONRPCError) {
    entry.originalError = originalError;
    try {
      if (session === expired && !expired.recovery) {
        const initializing: Recovery = {
          entry: { request: { ...expired.initialize, id: randomUUID() }, internal: true },
          version: expired.version,
        };
        recovering = initializing;
        expired.recovery = initializing.done = recover(expired, initializing)
          .catch(error => {
            // Late responses from this session share its failed attempt. New calls can try again.
            if (!closing) {
              if (session === expired) session = { ...expired, recovery: undefined };
              logger.warn('WordPress session recovery failed', 'SESSION', failureReason(error));
            }
            throw error;
          })
          .finally(() => {
            if (recovering === initializing) recovering = undefined;
          });
      }
      await expired.recovery;
      if (session !== expired) await session?.recovery;
      if (closing || pending.get(entry.request.id) !== entry) return;
      if (!session || entry.cancelled) throw new Error('WordPress request cannot be retried');
      entry.responseStarted = false;
      entry.sessionRejected = false;
      await forwardDuringRecovery(entry, CONFIG.WP_API_TIMEOUT);
    } catch {
      if (pending.get(entry.request.id) === entry) {
        finish(entry.request.id);
        deliver(entry, originalError);
      }
    }
  }

  const hookRequest = (
    params: WordPressRequestParams,
    allowSessionRecovery = true
  ): Promise<WordPressResponse> => {
    const { method, ...arguments_ } = params;
    return new Promise((resolve, reject) => {
      void send(
        { jsonrpc: '2.0', id: randomUUID(), method, params: arguments_ },
        { resolve, reject },
        allowSessionRecovery
      ).catch(reject);
    });
  };
  const unbindRequest = bindWordPressRequest(hookRequest);
  remote.onmessage = message => {
    const id = !('method' in message) && 'id' in message ? message.id : undefined;
    const active = id === undefined ? undefined : pending.get(id);
    if (active?.request.method === 'initialize' && 'result' in message) {
      const version = message.result.protocolVersion;
      if (active.issuedSessionId && typeof version === 'string')
        issuedSessions.set(active.issuedSessionId, version);
    }
    if (closing && !active?.internal) {
      if (active?.request.method === 'initialize') {
        finish(active.request.id);
        settleInit?.();
      }
      return;
    }
    if (
      'error' in message &&
      message.error.code === MCP_SESSION_NOT_FOUND_ERROR_CODE &&
      active?.sessionRejected &&
      active?.session &&
      !active.originalError &&
      !active.cancelled
    ) {
      // The MCP Adapter rejects the session before dispatching the request.
      void retry(active, active.session, message);
      return;
    }
    const entry = id === undefined ? undefined : finish(id);
    if (entry?.request.method === 'initialize' && !entry.internal) {
      if ('result' in message && typeof message.result.protocolVersion === 'string') {
        const { protocolVersion } = message.result;
        const sessionId = entry.issuedSessionId;
        remote.setProtocolVersion(protocolVersion);
        remote.setSessionId(sessionId);
        setWordPressSession(sessionId, protocolVersion);
        session = sessionId
          ? { id: sessionId, version: protocolVersion, initialize: entry.request }
          : undefined;
      } else if ('error' in message) initError = new Error(message.error.message);
      logger.debug('Upstream initialization settled', 'PROXY');
      settleInit?.();
    }
    if (entry?.request.method === 'tools/list' && 'result' in message) {
      const { tools } = message.result;
      if (Array.isArray(tools)) remote.rememberTools(tools);
    }
    if (
      entry?.originalError &&
      entry.sessionRejected &&
      'error' in message &&
      message.error.code === MCP_SESSION_NOT_FOUND_ERROR_CODE
    ) {
      logger.warn(
        'WordPress request resend failed',
        'SESSION',
        `JSON-RPC error ${message.error.code}`
      );
      deliver(entry, entry.originalError);
      return;
    }
    deliver(entry, message);
  };
  remote.onerror = error => logger.error('WordPress transport error', 'PROXY', error);
  local.onerror = error => logger.error('Client transport error', 'PROXY', error);
  local.onmessage = message => {
    // 2025 clients identify themselves on initialize, 2026 clients on every request.
    if ('method' in message) {
      setClientInfo(
        message.method === 'initialize'
          ? message.params?.clientInfo
          : message.params?._meta?.[CLIENT_INFO_META]
      );
    }
    void send(message).catch(error => fail(message, error));
  };
  const close = () => {
    closing ??= Promise.resolve().then(async () => {
      const deadline = new AbortController();
      shutdownSignal = deadline.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadlineReached = new Promise<void>(resolve => {
        timer = setTimeout(() => {
          deadline.abort();
          resolve();
        }, SESSION_END_TIMEOUT_MS);
      });

      unbindRequest();
      for (const id of pending.keys()) {
        if (pending.get(id)?.request.method !== 'initialize')
          finish(id)?.reject?.(new Error('WordPress connection closed'));
      }
      if (session) void endSession(session.id, session.version);
      for (const [id, version] of issuedSessions) void endSession(id, version);
      try {
        await Promise.race([
          (async () => {
            await Promise.all([init, recovering?.done?.catch(() => {})]);
            await Promise.all(endingSessions.values());
          })(),
          deadlineReached,
        ]);
      } finally {
        clearTimeout(timer);
        deadline.abort();
        settleInit?.();
        for (const id of pending.keys()) {
          finish(id)?.reject?.(new Error('WordPress connection closed'));
        }
        await Promise.all([remote.close(), local.close()]);
      }
    });
    return closing;
  };
  local.onclose = () => {
    void close();
  };
  await remote.start();
  await local.start();
  const observeResponse = (
    id: string | number,
    issuedSessionId?: string,
    sessionRejected = false
  ) => {
    const entry = pending.get(id);
    if (!entry) return;
    entry.responseStarted = true;
    entry.sessionRejected = sessionRejected;
    if (issuedSessionId) {
      entry.issuedSessionId = issuedSessionId;
      const version = entry.request.params?.protocolVersion;
      if (typeof version === 'string') {
        issuedSessions.set(issuedSessionId, version);
        if (closing) void endSession(issuedSessionId, version);
      }
    }
  };
  return { close, fail, observeResponse };
}
