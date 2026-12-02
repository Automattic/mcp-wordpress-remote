import { EventEmitter } from 'node:events';

function launchedChild(): EventEmitter {
  const child = new EventEmitter();
  process.nextTick(() => {
    child.emit('spawn');
    child.emit('exit', 0);
  });
  return child;
}

export default async function open(url: string): Promise<EventEmitter> {
  const authorization = new URL(url);
  process.send?.({ kind: 'browser', scope: authorization.searchParams.get('scope') });
  if (process.env.OAUTH_FIXTURE_IGNORE === 'true') return launchedChild();
  setTimeout(() => {
    void fetch(authorization.searchParams.get('redirect_uri')!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(process.env.OAUTH_FIXTURE_DENY === 'true'
          ? { error: 'access_denied' }
          : { code: 'fixture-code' }),
        iss: authorization.origin,
        state: authorization.searchParams.get('state'),
      }),
    }).catch(error => {
      throw error;
    });
  }, 400);
  return launchedChild();
}
