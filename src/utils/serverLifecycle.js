export function listen(server, port, host = '0.0.0.0') {
  return new Promise((resolve, reject) => {
    const failed = error => { server.off('listening', ready); reject(error); };
    const ready = () => { server.off('error', failed); resolve(server); };
    server.once('error', failed);
    server.once('listening', ready);
    server.listen(port, host);
  });
}

// Stop accepting requests, drain active requests, then close the database pool.
export function shutdownServer(server, closeDatabase, timeoutMs = 25000) {
  let timer;
  // A connection can become idle after close() starts (e.g. after a response flush).
  const idleSweep = setInterval(() => server.closeIdleConnections?.(), 50);
  idleSweep.unref();
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      server.closeAllConnections?.();
      reject(new Error('Graceful shutdown deadline exceeded'));
    }, timeoutMs);
  });
  const drain = new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeIdleConnections?.();
  }).then(closeDatabase);
  return Promise.race([drain, deadline]).finally(() => { clearTimeout(timer); clearInterval(idleSweep); });
}

export function serverPort(value = process.env.PORT) {
  if (value === undefined || value === '') return 3000;
  if (!/^\d+$/.test(String(value)) || !Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535');
  }
  return Number(value);
}
