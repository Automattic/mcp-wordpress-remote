import open from 'open';
import { browserSafeUrl } from './oauth-http.js';
import { deleteConfigFile, getConfigFilePath, writeTextFile } from './persistent-auth-config.js';
import { logger } from './utils.js';

const SIGN_IN_URL_FILE = 'authorization_url.txt';

export async function openBrowser(url: string): Promise<void> {
  const target = browserSafeUrl(url);
  try {
    // open() resolves once the launcher is spawned and never rejects for a
    // missing launcher: that arrives as the child's `error` event, which kills
    // the process when nobody listens. Node emits `spawn` and `error` on the
    // next tick, so spawn from inside a microtask to attach the listeners first.
    await null;
    const child = await open(target);
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  } catch (error) {
    // A spawn error carries the URL in `spawnargs`: pass on only its code.
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    throw new Error(`Browser launcher failed: ${code}`);
  }
}

/**
 * Open the browser for a sign-in. The authorization URL carries the OAuth
 * state, which lets whoever reads it finish the sign-in, so it never reaches
 * LOG_FILE or stderr. It is saved in a private file and the log names only that
 * file, so the user can open the URL by hand when no browser appears.
 */
export async function openSignInUrl(serverUrlHash: string, url: string): Promise<void> {
  await writeTextFile(serverUrlHash, SIGN_IN_URL_FILE, url);
  const hint = `open the sign-in URL saved in ${getConfigFilePath(serverUrlHash, SIGN_IN_URL_FILE)}`;
  try {
    await openBrowser(url);
    logger.oauth(`Browser launcher started. If no browser appeared, ${hint}`);
  } catch (error) {
    logger.error(`${(error as Error).message}. To sign in, ${hint}`, 'OAUTH');
  }
}

/** Remove the saved sign-in URL once the sign-in has ended. */
export async function forgetSignInUrl(serverUrlHash: string): Promise<void> {
  await deleteConfigFile(serverUrlHash, SIGN_IN_URL_FILE);
}
