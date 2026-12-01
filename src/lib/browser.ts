import open from 'open';
import { browserSafeUrl } from './oauth-http.js';

export async function openBrowser(url: string): Promise<void> {
  await open(browserSafeUrl(url));
}
