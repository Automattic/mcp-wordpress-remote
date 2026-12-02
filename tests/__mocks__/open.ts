/**
 * Mock for the 'open' module
 * This module is used to open URLs in the browser during OAuth flows
 */

import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';

/** The child `open` resolves with once the browser launcher has started. */
export function launchedChild(): EventEmitter {
  const child = new EventEmitter();
  process.nextTick(() => {
    child.emit('spawn');
    child.emit('exit', 0);
  });
  return child;
}

export default jest.fn(async () => launchedChild());
