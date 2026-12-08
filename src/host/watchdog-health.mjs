import { get } from 'node:http';

export function readWatchdogHealth(port, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
  return new Promise(resolve => {
    const request = get({
      hostname: '127.0.0.1', port, path: '/healthz', agent: false, signal: deadline,
      headers: { Accept: 'application/json' },
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        resolve(null);
        return;
      }
      const chunks = [];
      let total = 0;
      response.on('data', chunk => {
        total += chunk.length;
        if (total > 4096) {
          response.destroy();
          resolve(null);
        } else chunks.push(chunk);
      });
      response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      response.once('error', () => resolve(null));
      response.once('close', () => resolve(null));
    });
    request.once('error', () => resolve(null));
  });
}
