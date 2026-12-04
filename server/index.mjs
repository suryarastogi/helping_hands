import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, digest, id, matchesPassword, now, passwordHash, secret } from './store.mjs';
import { choice, fail, list, repository, str } from './validation.mjs';
import { getDraft, updateDraft } from './drafts.mjs';
import {
  WORKSPACE, addMessage, canControl, changeRunStatus, changed, claim, createRoom, finish, heartbeat, manageTask,
  planningInbox, publicWorker, pullRequestUrl, queueCommand, report, requestFacilitation, requestPublication, requireRecord,
  respondPlanning, roomView, startRun, sweep, write,
} from './control.mjs';

const CAPABILITIES = ['plan', 'execute', 'integrate', 'verify', 'publish', 'compact', 'context-add', 'context-remove'];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const SESSION_MS = 14 * 24 * 60 * 60 * 1000;

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readInput(req) {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) fail(415, 'Send a JSON request.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 640_000) fail(413, 'Request is too large.');
    chunks.push(chunk);
  }
  try {
    const result = JSON.parse(Buffer.concat(chunks).toString());
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error();
    return result;
  } catch {
    fail(400, 'Invalid JSON object.');
  }
}

const safeUser = ({ id, name, email, role }) => ({ id, name, email, role });
const cookieToken = (req) => req.headers.cookie?.match(/(?:^|; )hh_session=([\w-]+)/)?.[1];
const bearerToken = (req) => req.headers.authorization?.match(/^Bearer ([\w-]+)$/)?.[1];

function sessionUser(store, req) {
  const token = cookieToken(req);
  const session = token && store.get('session', digest(token));
  return session?.expiresAt > now() ? store.get('user', session.user) : null;
}

function workerUser(store, req) {
  const token = bearerToken(req);
  const key = token && store.get('worker_key', digest(token));
  const worker = key && store.get('worker', key.worker);
  if (!worker || worker.revoked) fail(401, 'Invalid or revoked worker credential.');
  return worker;
}

function emailAddress(input) {
  const email = str(input, 'Email address', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Invalid email address.');
  return email;
}

function setSession(store, res, user, secure) {
  const token = secret();
  store.put('session', digest(token), user.id, { user: user.id, expiresAt: now() + SESSION_MS });
  res.setHeader('Set-Cookie', `hh_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure ? '; Secure' : ''}`);
}

function admin(user) {
  if (user.role !== 'admin') fail(403, 'Administrator access required.');
}

function stream(store, req, res, user, scope, url) {
  const raw = req.headers['last-event-id'] ?? url.searchParams.get('after');
  let cursor = raw === null || raw === undefined ? Math.max(store.latestEvent.get(scope).seq, store.latestEvent.get(WORKSPACE).seq) : Number(raw);
  if (!Number.isSafeInteger(cursor) || cursor < 0) fail(400, 'Invalid event cursor.');
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.write(`id: ${cursor}\ndata: {"topic":"connected"}\n\n`);
  let lastPing = now();
  const timer = setInterval(() => {
    if (sessionUser(store, req)?.id !== user.id) return res.end();
    if (res.writableLength > 256_000) return res.end();
    for (const event of store.events(scope, WORKSPACE, cursor)) {
      cursor = event.seq;
      res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    if (now() - lastPing > 15_000) {
      res.write(': heartbeat\n\n');
      lastPing = now();
    }
  }, 350);
  timer.unref();
  res.on('close', () => clearInterval(timer));
}

function enroll(store, input) {
  const token = str(input.token, 'Registration token', 100);
  const hash = digest(token);
  const registration = store.get('registration', hash);
  if (!registration || registration.expiresAt <= now()) fail(401, 'Registration token expired or already used.');
  const caps = list(input.capabilities ?? ['plan', 'execute'], 'capabilities', CAPABILITIES.length)
    .map((value) => choice(value, CAPABILITIES, 'capability'));
  const credential = secret();
  const worker = {
    id: id(), owner: registration.owner, name: str(input.name, 'Worker name', 100),
    kind: registration.kind, repos: registration.repos, auto: registration.auto && input.auto === true,
    capabilities: [...new Set(caps.filter((cap) => (cap !== 'verify' || registration.verifier) && (cap !== 'publish' || registration.publisher)))],
    lastSeen: now(), revoked: false,
  };
  write(store, 'worker', WORKSPACE, worker);
  store.put('worker_key', digest(credential), worker.id, { worker: worker.id });
  store.remove('registration', hash);
  store.event(WORKSPACE, 'changed', {});
  return { worker: publicWorker(worker), credential };
}

function workerApi(store, req, method, path, input) {
  if (method === 'POST' && path === '/api/worker/register') return enroll(store, input);
  const worker = workerUser(store, req);
  if (method === 'POST' && path === '/api/worker/heartbeat') return heartbeat(store, worker, input);
  if (method === 'POST' && path === '/api/worker/claim') {
    heartbeat(store, worker, {});
    return { task: claim(store, worker, input.task) };
  }
  if (method === 'POST' && path === '/api/worker/report') return report(store, worker, input);
  if (method === 'POST' && path === '/api/worker/finish') return finish(store, worker, input);
  if (method === 'GET' && path === '/api/worker/planning') return { rooms: planningInbox(store, worker) };
  const match = path.match(/^\/api\/worker\/planning\/([\w-]+)$/);
  if (method === 'POST' && match) return respondPlanning(store, worker, requireRecord(store, 'room', match[1]), input);
  fail(404, 'Worker operation not found.');
}

export function createApp({
  database = process.env.HH_DATABASE || './data/helping-hands.sqlite',
  dist = resolve('dist'),
  bootstrapToken = process.env.HH_BOOTSTRAP_TOKEN,
  secureCookie = process.env.HH_SECURE_COOKIE === '1',
  announce = console.info,
} = {}) {
  if (database !== ':memory:') mkdirSync(dirname(database), { recursive: true });
  const store = new Store(database);
  if (!store.list('user', WORKSPACE).length && (bootstrapToken || !store.get('bootstrap', WORKSPACE))) {
    const token = bootstrapToken || secret();
    store.put('bootstrap', WORKSPACE, WORKSPACE, { hash: digest(token) });
    if (!bootstrapToken) announce(`Helping Hands first-run setup code: ${token}`);
  }

  const loginAttempts = new Map();
  const presence = new Map();
  function account(req, res, path, input) {
    const key = req.socket.remoteAddress;
    const interval = Math.floor(now() / 60_000);
    const prior = loginAttempts.get(key);
    const count = prior?.interval === interval ? prior.count + 1 : 1;
    if (loginAttempts.size > 10_000) loginAttempts.clear();
    loginAttempts.set(key, { interval, count });
    if (count > 20) fail(429, 'Too many sign-in attempts. Try again in a minute.');
    const password = str(input.password, 'Password', 256, path === '/api/login' ? 1 : 12);
    const email = emailAddress(input.email);
    const user = store.tx(() => {
      const existing = store.get('email', email);
      if (path === '/api/login') {
        const record = existing && store.get('user', existing.user);
        if (!record || !matchesPassword(password, record.password)) fail(401, 'Invalid email or password.');
        return record;
      }
      if (existing) fail(409, 'Account already exists.');
      const token = digest(str(input.token, 'Setup or invitation code', 100));
      const setup = path === '/api/setup';
      if (setup) {
        if (store.list('user', WORKSPACE).length || store.get('bootstrap', WORKSPACE)?.hash !== token) {
          fail(403, 'Invalid setup code or setup already completed.');
        }
        store.remove('bootstrap', WORKSPACE);
      } else {
        const invite = store.get('invite', token);
        if (!invite || invite.email !== email || invite.expiresAt <= now()) fail(403, 'Invalid or expired invitation.');
        store.remove('invite', token);
      }
      const record = {
        id: id(), email, name: str(input.name, 'Name', 100),
        role: setup ? 'admin' : 'member', password: passwordHash(password),
      };
      write(store, 'user', WORKSPACE, record);
      store.put('email', email, WORKSPACE, { user: record.id });
      return record;
    });
    setSession(store, res, user, secureCookie);
    return { user: safeUser(user) };
  }

  function humanApi(user, req, res, url, input) {
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && path === '/api/workspace') {
      const rooms = store.list('room', WORKSPACE).map((room) => ({
        ...room,
        runs: store.list('run', room.id).map((run) => {
          const tasks = store.list('task', run.id);
          return {
            id: run.id, status: run.status, overlap: run.overlap, createdAt: run.createdAt,
            attention: tasks.filter((task) => ['review', 'blocked', 'disconnected'].includes(task.status)).length,
            accepted: tasks.filter((task) => task.status === 'accepted').length, total: tasks.length,
          };
        }),
      }));
      return {
        user: safeUser(user), rooms, repos: store.list('repo', WORKSPACE),
        workers: store.list('worker', WORKSPACE).map(publicWorker),
        settings: store.get('settings', WORKSPACE) ?? { authorization: 'member' },
      };
    }
    if (method === 'GET' && path === '/api/events') {
      const scope = url.searchParams.get('room') || WORKSPACE;
      if (scope !== WORKSPACE) requireRecord(store, 'room', scope);
      stream(store, req, res, user, scope, url);
      if (scope !== WORKSPACE) {
        const connections = presence.get(scope) ?? new Map();
        const entries = connections.get(user.id) ?? { name: user.name, count: 0 };
        if (!entries.count) store.event(scope, 'presence', {});
        entries.count++;
        connections.set(user.id, entries);
        presence.set(scope, connections);
        res.once('close', () => {
          entries.count--;
          if (entries.count) return;
          connections.delete(user.id);
          if (!connections.size) presence.delete(scope);
          store.event(scope, 'presence', {});
        });
      }
      return;
    }
    if (method === 'POST' && path === '/api/logout') {
      store.remove('session', digest(cookieToken(req)));
      res.setHeader('Set-Cookie', 'hh_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
      return {};
    }
    if (method === 'POST' && path === '/api/invites') {
      admin(user);
      const email = emailAddress(input.email);
      const token = secret();
      store.put('invite', digest(token), WORKSPACE, { email, expiresAt: now() + 48 * 60 * 60 * 1000 });
      return { token };
    }
    if (method === 'POST' && path === '/api/settings') {
      admin(user);
      return store.put('settings', WORKSPACE, WORKSPACE, {
        authorization: choice(input.authorization, ['member', 'owner'], 'authorization policy'),
      });
    }
    if (method === 'POST' && path === '/api/repos') {
      const repo = repository(input.repo);
      const record = { id: repo, name: repo, url: `https://github.com/${repo}` };
      store.event(WORKSPACE, 'changed', {});
      return write(store, 'repo', WORKSPACE, record);
    }
    if (method === 'POST' && path === '/api/workers/pair') {
      const repos = [...new Set(list(input.repos, 'worker repositories').map(repository))];
      if (!repos.length) fail(400, 'Select at least one repository.');
      for (const repo of repos) requireRecord(store, 'repo', repo);
      if (input.verifier === true || input.publisher === true) admin(user);
      const token = secret();
      const expiresAt = now() + 10 * 60 * 1000;
      store.put('registration', digest(token), WORKSPACE, {
        owner: user.id, repos, expiresAt, auto: input.auto === true, verifier: input.verifier === true, publisher: input.publisher === true,
        kind: choice(input.kind ?? 'session', ['session', 'persistent'], 'worker type'),
      });
      return { token, expiresAt };
    }
    const workerMatch = path.match(/^\/api\/workers\/([\w-]+)$/);
    if (method === 'POST' && workerMatch) {
      const worker = requireRecord(store, 'worker', workerMatch[1]);
      if (worker.owner !== user.id && user.role !== 'admin') fail(403, 'Only the worker owner can manage it.');
      if (input.revoke === true) worker.revoked = true;
      if (typeof input.auto === 'boolean') worker.auto = input.auto;
      write(store, 'worker', WORKSPACE, worker);
      store.event(WORKSPACE, 'changed', {});
      return publicWorker(worker);
    }
    if (method === 'POST' && path === '/api/rooms') return createRoom(store, user, input);
    const roomMatch = path.match(/^\/api\/rooms\/([\w-]+)(?:\/(draft|message|run|facilitate))?$/);
    if (roomMatch) {
      const room = requireRecord(store, 'room', roomMatch[1]);
      const part = roomMatch[2];
      if (method === 'GET' && !part) return {
        ...roomView(store, room), presence: [...(presence.get(room.id)?.values() ?? [])].map(({ name }) => name),
      };
      if (method === 'GET' && part === 'draft') return getDraft(store, room.id);
      if (method === 'POST' && part === 'draft') return updateDraft(store, room.id, input.update);
      if (method === 'POST' && part === 'run') return startRun(store, room, user, input);
      if (method === 'POST' && part === 'facilitate') return requestFacilitation(store, room, user, input);
      if (method === 'POST' && part === 'message') {
        const task = input.task ? requireRecord(store, 'task', input.task) : null;
        if (task && requireRecord(store, 'run', task.run).room !== room.id) fail(404, 'Task not found in this room.');
        return addMessage(store, room, user, 'user', input.text, task?.id);
      }
    }
    const taskMatch = path.match(/^\/api\/tasks\/([\w-]+)(?:\/(command))?$/);
    if (method === 'POST' && taskMatch) {
      const task = requireRecord(store, 'task', taskMatch[1]);
      return taskMatch[2] ? queueCommand(store, user, task, input) : manageTask(store, user, task, input);
    }
    const controlMatch = path.match(/^\/api\/runs\/([\w-]+)\/control$/);
    if (method === 'POST' && controlMatch) return changeRunStatus(store, user, requireRecord(store, 'run', controlMatch[1]), input.action);
    const runMatch = path.match(/^\/api\/runs\/([\w-]+)\/pull-request$/);
    if (method === 'POST' && runMatch) {
      const run = requireRecord(store, 'run', runMatch[1]);
      canControl(store, user, run.owner);
      if (run.status !== 'completed') fail(409, 'Complete acceptance before recording the review PR.');
      if (input.publish === true) return requestPublication(store, run, user);
      run.pullRequest = pullRequestUrl(run, input.url);
      run.pullRequestVerified = false;
      write(store, 'run', run.room, run);
      changed(store, run.room);
      return run;
    }
    fail(404, 'Operation not found.');
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method;
      if (path === '/worker-protocol' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return createReadStream(new URL('../docs/worker-protocol.md', import.meta.url)).pipe(res);
      }
      if (path === '/api/health' && method === 'GET') return json(res, { ok: true });
      if (!path.startsWith('/api/')) {
        if (!['GET', 'HEAD'].includes(method)) fail(405, 'Method not allowed.');
        const file = resolve(dist, '.' + decodeURIComponent(path));
        if (!file.startsWith(dist + sep) && file !== dist) fail(404, 'File not found.');
        const target = existsSync(file) && statSync(file).isFile() ? file : resolve(dist, 'index.html');
        if (!existsSync(target)) fail(404, 'Build the UI with npm run build, or use the Vite dev server.');
        res.writeHead(200, { 'Content-Type': TYPES[extname(target)] ?? 'application/octet-stream' });
        if (method === 'HEAD') return res.end();
        return createReadStream(target).pipe(res);
      }
      if (path === '/api/bootstrap' && method === 'GET') {
        const user = sessionUser(store, req);
        return json(res, { setup: !store.list('user', WORKSPACE).length, user: user ? safeUser(user) : null });
      }
      if (!['GET', 'POST'].includes(method)) fail(405, 'Method not allowed.');
      const isWorker = path.startsWith('/api/worker/');
      if (method === 'POST' && !isWorker && req.headers['x-helping-hands'] !== '1') fail(403, 'Missing request header.');
      const input = method === 'POST' ? await readInput(req) : {};
      if (isWorker) return json(res, store.tx(() => workerApi(store, req, method, path, input)));
      if (method === 'POST' && ['/api/setup', '/api/join', '/api/login'].includes(path)) {
        return json(res, account(req, res, path, input));
      }
      const user = sessionUser(store, req);
      if (!user) fail(401, 'Sign in to continue.');
      const action = () => humanApi(user, req, res, url, input);
      const result = method === 'POST' ? store.tx(action) : action();
      if (result !== undefined) json(res, result);
    } catch (error) {
      if (!error.status) console.error(error);
      if (!res.headersSent) json(res, { error: error.status ? error.message : 'Internal server error.' }, error.status || 500);
      else res.end();
    }
  });
  const maintenance = setInterval(() => {
    try { store.tx(() => sweep(store)); }
    catch (error) { console.error('Lease maintenance failed', error); }
  }, 2000);
  maintenance.unref();
  server.on('close', () => {
    clearInterval(maintenance);
    store.close();
  });
  return { server, store };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { server } = createApp();
  const port = Number(process.env.PORT || 8080);
  server.listen(port, process.env.HOST || '127.0.0.1', () => console.info(`Helping Hands listening on port ${port}`));
}
