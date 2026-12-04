import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { createApp } from '../server/index.mjs';
import { sweep } from '../server/control.mjs';

const base = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const repo = 'example/application';

async function harness(t) {
  const { server, store } = createApp({ database: ':memory:', bootstrapToken: 'initial-setup' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  function session() {
    let cookie;
    return async (route, value, bearer, status = 200) => {
      const headers = { 'X-Helping-Hands': '1' };
      if (cookie) headers.Cookie = cookie;
      if (bearer) headers.Authorization = 'Bearer ' + bearer;
      const options = { headers };
      if (value !== undefined) {
        options.method = 'POST';
        options.body = JSON.stringify(value);
        headers['Content-Type'] = 'application/json';
      }
      const response = await fetch(origin + '/api' + route, options);
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      const result = await response.json();
      assert.equal(response.status, status, route + ' ' + JSON.stringify(result));
      return result;
    };
  }
  const owner = session();
  const member = session();
  const guest = session();
  await owner('/setup', { token: 'initial-setup', name: 'Alice', email: 'alice@example.com', password: 'a-long-administrator-password' });
  const invite = await owner('/invites', { email: 'bob@example.com' });
  await member('/join', { token: invite.token, name: 'Bob', email: 'bob@example.com', password: 'a-long-collaborator-password' });
  await owner('/repos', { repo });
  async function worker(name, options = {}) {
    const registration = await owner('/workers/pair', { repos: [repo], auto: true, verifier: options.verifier, publisher: options.publisher });
    const request = { token: registration.token, name, auto: true, capabilities: options.capabilities ?? ['execute', 'plan'] };
    const enrolled = await guest('/worker/register', request);
    await guest('/worker/register', request, null, 401);
    return {
      id: enrolled.worker.id,
      invoke: (route, body, status) => guest('/worker/' + route, body, enrolled.credential, status),
    };
  }
  return { origin, store, owner, member, guest, worker };
}

function snapshot(doc) {
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
}

test('two collaborators merge drafts and approval freezes the exact graph before parallel execution', async (t) => {
  const { owner, member, guest, worker } = await harness(t);
  await guest('/workspace', undefined, null, 401);
  const { id } = await owner('/rooms', { title: 'Add authentication', repo, kind: 'plan' });
  const path = '/rooms/' + id;
  const alice = new Y.Doc();
  const bob = new Y.Doc();
  alice.getText('plan').insert(0, 'API design. ');
  bob.getText('plan').insert(0, 'UI design. ');
  alice.getMap('tasks').set('api', { key: 'api', title: 'API', prompt: 'Implement API', checks: [['node', '--version']] });
  bob.getMap('tasks').set('ui', { key: 'ui', title: 'UI', prompt: 'Implement UI' });
  await owner(path + '/draft', { update: snapshot(alice) });
  const merged = await member(path + '/draft', { update: snapshot(bob) });
  Y.applyUpdate(alice, Buffer.from(merged.state, 'base64'));
  assert.match(alice.getText('plan').toString(), /API design/);
  assert.match(alice.getText('plan').toString(), /UI design/);
  assert.equal(alice.getMap('tasks').size, 2);
  await owner(path + '/run', { revision: 1, base }, null, 409);
  const run = await owner(path + '/run', { revision: merged.revision, base });
  alice.getText('plan').insert(0, 'Later edit. ');
  await owner(path + '/draft', { update: snapshot(alice) });
  const details = await member(path);
  assert.equal(details.runs[0].id, run.id);
  assert.doesNotMatch(details.runs[0].approval.plan, /Later edit/);
  assert.equal(details.runs[0].tasks.length, 3);

  const a = await worker('Alice session');
  const b = await worker('Bob session');
  const verifier = await worker('Acceptance', { verifier: true, capabilities: ['verify', 'integrate'] });
  const [{ task: first }, { task: second }] = await Promise.all([a.invoke('claim', {}), b.invoke('claim', {})]);
  assert.deepEqual(new Set([first.key, second.key]), new Set(['api', 'ui']));
  assert.notEqual(first.branch, second.branch);
  const assignment = (task) => ({ task: task.id, attempt: task.attempt.id });
  await owner('/tasks/' + first.id + '/command', { type: 'steer', text: 'Check the interface.' });
  const live = await a.invoke('heartbeat', assignment(first));
  assert.equal(live.commands[0].status, 'queued');
  await a.invoke('report', { ...assignment(first), type: 'ack', status: 'applied', command: live.commands[0].id });

  for (const [client, task] of [[a, first], [b, second]]) {
    await client.invoke('finish', { ...assignment(task), outcome: 'success', summary: 'Implementation ready', commit, branch: task.branch });
  }
  assert.equal((await a.invoke('claim', {})).task, null);
  for (let index = 0; index < 2; index++) {
    const { task } = await verifier.invoke('claim', {});
    assert.equal(task.phase, 'verify');
    const evidence = { ...assignment(task), outcome: 'success', summary: 'Checks passed', commit,
      checks: task.checks.map((argv) => ({ argv, exitCode: 0, output: 'pass' })) };
    await verifier.invoke('finish', { ...evidence, commit: 'c'.repeat(40) }, 400);
    await verifier.invoke('finish', evidence);
  }
  const { task: integration } = await verifier.invoke('claim', {});
  assert.equal(integration.kind, 'integration');
  assert.equal(integration.upstream.length, 2);
  await verifier.invoke('finish', {
    ...assignment(integration), outcome: 'success', summary: 'Integrated', commit, branch: integration.branch,
  });
  const { task: check } = await verifier.invoke('claim', {});
  await verifier.invoke('finish', { ...assignment(check), outcome: 'success', summary: 'Verified', commit, checks: [] });
  assert.equal((await owner(path)).runs[0].status, 'completed');
  const publisher = await worker('Publisher', { publisher: true, capabilities: ['publish'] });
  const publication = await owner('/runs/' + run.id + '/pull-request', { publish: true });
  assert.equal(publication.kind, 'publish');
  assert.equal((await a.invoke('claim', {})).task, null);
  const { task: publish } = await publisher.invoke('claim', {});
  await publisher.invoke('finish', {
    ...assignment(publish), outcome: 'success', commit, url: 'https://github.com/example/application/pull/42',
    summary: 'Verified GitHub draft PR.',
  });
  assert.equal((await owner(path)).runs[0].pullRequestVerified, true);

});

test('disconnected local attempts can reconnect and replaced attempts cannot finish', async (t) => {
  const { owner, store, worker } = await harness(t);
  const a = await worker('Local A');
  const b = await worker('Local B');
  const { id } = await owner('/rooms', { title: 'Independent', repo, kind: 'session', prompt: 'Build a feature.' });
  const path = '/rooms/' + id;
  await owner(path + '/run', { base });
  const { task } = await a.invoke('claim', {});
  const attempt = { task: task.id, attempt: task.attempt.id };
  function timeOut(task) {
    const current = store.get('task', task.id);
    current.attempt.expiresAt = 1;
    store.put('task', current.id, current.run, current);
    store.tx(() => sweep(store));
  }
  timeOut(task);
  assert.equal((await owner(path)).runs[0].tasks[0].status, 'disconnected');
  assert.equal((await b.invoke('claim', {})).task, null);
  await a.invoke('heartbeat', attempt);
  assert.equal((await owner(path)).runs[0].tasks[0].status, 'running');
  timeOut(task);
  await owner('/tasks/' + task.id, { action: 'retry' });
  const { task: replacement } = await b.invoke('claim', {});
  assert.notEqual(replacement.attempt.id, task.attempt.id);
  await a.invoke('finish', { ...attempt, outcome: 'success', commit, branch: task.branch, summary: 'Stale' }, 409);
});

test('facilitator edits are revision checked and only authorized workers can verify', async (t) => {
  const { owner, member, worker } = await harness(t);
  const facilitator = await worker('Facilitator', { capabilities: ['plan', 'verify'] });
  const { id } = await owner('/rooms', { title: 'Collaborate', repo, kind: 'plan' });
  const path = '/rooms/' + id;
  await owner('/settings', { authorization: 'owner' });
  await member(path + '/facilitate', { worker: facilitator.id, prompt: 'Ask a question' }, null, 403);
  const turn = await owner(path + '/facilitate', { worker: facilitator.id, prompt: 'Ask a question' });
  await owner(path + '/facilitate', { worker: facilitator.id, prompt: 'Ask again' }, null, 409);
  await facilitator.invoke('planning/' + id, { turn: turn.id, revision: 30, plan: 'Stale advice.' }, 409);
  await facilitator.invoke('planning/' + id, { turn: turn.id, revision: 0, message: 'Which provider?', plan: 'Agree on a provider.', done: true });
  const room = await member(path);
  assert.equal(room.messages.at(-1).content, 'Which provider?');
  const workers = (await owner('/workspace')).workers;
  assert.deepEqual(workers.find((item) => item.id === facilitator.id).capabilities, ['plan']);
});

test('failed checks queue two repairs before asking for help', async (t) => {
  const { owner, worker } = await harness(t);
  const a = await worker('Author');
  const b = await worker('Verifier', { verifier: true, capabilities: ['verify'] });
  const { id } = await owner('/rooms', { title: 'Fix tests', repo, kind: 'session', prompt: 'Improve coverage.' });
  await owner('/rooms/' + id + '/run', { base });
  for (let index = 0; index < 3; index++) {
    const { task: run } = await a.invoke('claim', {});
    await a.invoke('finish', { task: run.id, attempt: run.attempt.id, outcome: 'success', summary: 'Ready.', commit, branch: run.branch });
    const { task: check } = await b.invoke('claim', {});
    await b.invoke('finish', { task: check.id, attempt: check.attempt.id, outcome: 'failed', summary: 'Check failed.' });
  }
  assert.equal((await owner('/rooms/' + id)).runs[0].tasks[0].status, 'blocked');
  assert.equal((await a.invoke('claim', {})).task, null);
});

test('SQLite persists collaborative drafts, queued work, and sign-in sessions across a server restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'helping-hands-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, 'workspace.sqlite');
  let app;
  let origin;
  let cookie;
  async function open() {
    app = createApp({ database, bootstrapToken: 'restart-test' });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    origin = 'http://127.0.0.1:' + app.server.address().port;
  }
  async function close() {
    if (!app?.server.listening) return;
    app.server.closeAllConnections();
    await new Promise((resolve) => app.server.close(resolve));
  }
  t.after(close);
  async function request(path, data) {
    const headers = { Cookie: cookie || '', 'X-Helping-Hands': '1' };
    const options = { headers };
    if (data !== undefined) {
      options.method = 'POST';
      options.body = JSON.stringify(data);
      headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(origin + '/api' + path, options);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return result;
  }
  await open();
  await request('/setup', { token: 'restart-test', name: 'Alice', email: 'alice@example.com', password: 'a-long-administrator-password' });
  await request('/repos', { repo });
  const room = await request('/rooms', { title: 'Persistent plan', kind: 'plan', repo });
  const doc = new Y.Doc();
  doc.getText('plan').insert(0, 'Make the change.');
  doc.getMap('tasks').set('work', { key: 'work', title: 'Work', prompt: 'Implement the change.' });
  const draft = await request('/rooms/' + room.id + '/draft', { update: snapshot(doc) });
  const run = await request('/rooms/' + room.id + '/run', { revision: draft.revision, base });
  await close();
  await open();
  assert.deepEqual(await request('/rooms/' + room.id + '/draft'), draft);
  const detail = await request('/rooms/' + room.id);
  assert.equal(detail.runs[0].id, run.id);
  assert.equal(detail.runs[0].approval.plan, 'Make the change.');
  assert.deepEqual(detail.runs[0].tasks.map((task) => task.status), ['queued', 'queued']);
});
