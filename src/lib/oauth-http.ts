import { CONFIG, getCustomHeaders } from './config.js';
import { proxyFetch } from './fetch-utils.js';
import { OAuthError } from './oauth-types.js';

export function validateOAuthUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OAuthError('Invalid OAuth URL', 'INVALID_OAUTH_URL');
  }
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new OAuthError(
      'OAuth URLs require HTTPS (HTTP is allowed only on loopback)',
      'INSECURE_OAUTH_URL'
    );
  }
  return url;
}

// `open` hands Windows URLs to PowerShell inside double quotes, where `$(...)` and backticks
// still run, and the URL parser leaves those characters in paths and queries. `&` stays in
// the query, where it separates parameters.
const PATH_SPECIAL = /[$`'"(){};|&<>\s]/g;
const QUERY_SPECIAL = /[$`'"(){};|<>\s]/g;
const PLAIN_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.?$|^\[[0-9a-f:.]+\]$/i;

const percentEncode = (part: string, special: RegExp) =>
  part.replace(special, c => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

/**
 * Returns the URL to hand to a browser launcher, with shell metacharacters percent-encoded.
 * Throws unless it is an http(s) URL on a plain DNS name or IP, without userinfo or fragment.
 */
export function browserSafeUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OAuthError('Invalid OAuth URL', 'INVALID_OAUTH_URL');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !PLAIN_HOST.test(url.hostname) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new OAuthError('This URL cannot be opened in a browser', 'INVALID_OAUTH_URL');
  return `${url.protocol}//${url.host}${percentEncode(url.pathname, PATH_SPECIAL)}${percentEncode(url.search, QUERY_SPECIAL)}`;
}

/**
 * Rejects an authorization endpoint that would only open after re-encoding, so a server
 * advertising shell metacharacters fails at discovery instead of at the browser launch.
 */
export function validateAuthorizationEndpoint(value: string): URL {
  const url = validateOAuthUrl(value);
  const { protocol, host, pathname, search } = url;
  if (browserSafeUrl(value) !== `${protocol}//${host}${pathname}${search}`)
    throw new OAuthError(
      'Authorization endpoint contains characters that are not allowed',
      'INVALID_OAUTH_URL'
    );
  return url;
}

export async function oauthFetch(value: string, init: RequestInit = {}): Promise<Response> {
  const url = validateOAuthUrl(value);
  const headers = new Headers(
    url.origin === new URL(CONFIG.WP_API_URL).origin ? getCustomHeaders() : {}
  );
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  const response = await proxyFetch(url.toString(), {
    ...init,
    headers,
    redirect: 'error',
    signal: init.signal ?? AbortSignal.timeout(CONFIG.OAUTH_TIMEOUT),
  });
  if (response.status >= 300 && response.status < 400)
    throw new OAuthError('OAuth endpoint redirects are not accepted', 'OAUTH_REDIRECT');
  return response;
}
