export function workerClient(url, initialCredential) {
  const base = new URL(url);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw Error('HH_SERVER must be an HTTP(S) URL.');
  }
  let credential = initialCredential;
  async function call(path, input) {
    const headers = credential ? { Authorization: 'Bearer ' + credential } : {};
    const options = { headers, signal: AbortSignal.timeout(12000) };
    if (input !== undefined) {
      options.method = 'POST';
      options.body = JSON.stringify(input);
      headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(new URL('/api/worker/' + path, base), options);
    const value = await response.json();
    if (!response.ok) throw Object.assign(Error(value.error || 'Worker request failed.'), { status: response.status });
    return value;
  }
  return {
    call,
    async register(input) {
      const result = await call('register', input);
      credential = result.credential;
      return result;
    },
  };
}
