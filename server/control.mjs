import { id, now } from './store.mjs';
import { checks, choice, fail, graph, list, sha, str } from './validation.mjs';
import { applyFacilitatorDraft, draftContent } from './drafts.mjs';

export const WORKSPACE = 'workspace';
export const LEASE_MS = 90_000;
const TERMINAL = ['accepted', 'cancelled'];

export function write(store, kind, scope, value) {
  return store.put(kind, value.id, scope, value);
}

export function requireRecord(store, kind, key) {
  const record = store.get(kind, key);
  if (!record) fail(404, 'Record not found.');
  return record;
}

export function changed(store, room, topic = 'room', data = {}) {
  store.event(room, topic, data);
  store.event(WORKSPACE, 'changed', { room });
}

export function canControl(store, user, owner) {
  if (store.get('settings', WORKSPACE)?.authorization === 'owner' && owner !== user.id && user.role !== 'admin') {
    fail(403, 'Only the owner or an administrator can control this run.');
  }
}

export function eligible(worker, repo) {
  return !worker.revoked && worker.repos.includes(repo);
}

export function publicWorker(worker) {
  const { credentialHash, ...visible } = worker;
  return { ...visible, online: !worker.revoked && worker.lastSeen + LEASE_MS > now() };
}

export function roomView(store, room) {
  const runs = store.list('run', room.id).map((run) => ({
    ...run, tasks: store.list('task', run.id),
  }));
  return {
    room, runs, messages: store.list('message', room.id),
    commands: store.list('command', room.id),
    activity: store.db.prepare(
      "SELECT seq,topic,data,time FROM events WHERE scope=? AND topic='activity' ORDER BY seq DESC LIMIT 100"
    ).all(room.id).reverse().map((row) => ({ ...row, data: JSON.parse(row.data) })),
  };
}

export function createRoom(store, user, input) {
  const repo = requireRecord(store, 'repo', input.repo);
  const kind = choice(input.kind, ['plan', 'session'], 'room type');
  const room = {
    id: id(), title: str(input.title, 'Title', 150), kind, repo: repo.id,
    owner: user.id, createdAt: now(), facilitator: null,
  };
  if (kind === 'session') {
    room.prompt = str(input.prompt, 'Session objective', 15000);
  }
  write(store, 'room', WORKSPACE, room);
  changed(store, room.id);
  return room;
}

export function addMessage(store, room, actor, role, text, task = null) {
  const message = {
    id: id(), role, author: actor.name, authorId: actor.id, content: str(text, 'Message', 15000),
    task, time: now(),
  };
  write(store, 'message', room.id, message);
  changed(store, room.id, 'message');
  return message;
}

export function startRun(store, room, user, input) {
  canControl(store, user, room.owner);
  const base = sha(input.base);
  const draft = draftContent(store, room.id);
  if (room.kind === 'plan' && input.revision !== draft.revision) fail(409, 'Draft changed. Review the latest version first.');
  const tasks = room.kind === 'plan' ? graph(draft.tasks) : graph([{
    key: 'session', title: room.title, prompt: room.prompt, checks: input.checks, paths: input.paths,
  }]);
  if (room.kind === 'plan') str(draft.plan, 'Plan', 100_000);
  const approval = {
    revision: draft.revision, plan: room.kind === 'plan' ? draft.plan : room.prompt, tasks,
    integrationChecks: checks(input.integrationChecks), base, actor: user.id, actorName: user.name, time: now(),
  };
  const run = {
    id: id(), room: room.id, repo: room.repo, owner: user.id, kind: room.kind, status: 'active', approval,
    disconnect: choice(input.disconnect ?? 'wait', ['wait', 'replace'], 'disconnect policy'),
    steering: choice(input.steering ?? 'boundaries', ['boundaries', 'local'], 'steering policy'),
    createdAt: now(), overlap: [],
  };
  const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
  for (const otherRoom of store.list('room', WORKSPACE).filter((r) => r.repo === room.repo)) {
    for (const other of store.list('run', otherRoom.id).filter((r) => ['active', 'paused'].includes(r.status))) {
      const paths = tasks.flatMap((task) => task.paths).filter((path) =>
        other.approval.tasks.some((task) => task.paths.some((otherPath) => overlaps(path, otherPath))));
      if (!paths.length) continue;
      run.overlap.push({ run: other.id, room: other.room, title: otherRoom.title, paths: [...new Set(paths)] });
      other.overlap.push({ run: run.id, room: room.id, title: room.title, paths: [...new Set(paths)] });
      write(store, 'run', other.room, other);
      changed(store, other.room);
    }
  }
  write(store, 'run', room.id, run);
  for (const spec of tasks) addTask(store, run, spec, 'implementation');
  if (room.kind === 'plan') {
    addTask(store, run, {
      key: 'integration', title: 'Integrate changes', prompt: 'Merge the accepted task commits and verify the combined changes.',
      needs: tasks.map((task) => task.key), checks: approval.integrationChecks, paths: [], review: false,
    }, 'integration');
  }
  changed(store, room.id);
  return run;
}

function addTask(store, run, spec, kind) {
  return write(store, 'task', run.id, {
    ...spec, id: id(), run: run.id, kind, status: 'queued', phase: 'execute', assignment: null,
    attempt: null, result: null, repairs: 0,
  });
}

function dependencies(store, task) {
  const byKey = new Map(store.list('task', task.run).map((item) => [item.key, item]));
  return task.needs.map((key) => byKey.get(key));
}

function invalidateCommands(store, room, task) {
  for (const command of store.list('command', room)) {
    if (command.task === task.id && command.attempt === task.attempt?.id && command.status === 'queued') {
      command.status = 'expired';
      write(store, 'command', room, command);
    }
  }
}

function release(task) {
  task.attempt = null;
  task.assignment = null;
}

export function manageTask(store, user, task, input) {
  const run = requireRecord(store, 'run', task.run);
  canControl(store, user, run.owner);
  if (!['active', 'paused'].includes(run.status) && task.kind !== 'publish') fail(409, 'The run is no longer active.');
  if (input.action === 'assign') {
    if (task.status !== 'queued') fail(409, 'Only queued tasks can be assigned.');
    const worker = requireRecord(store, 'worker', input.worker);
    if (!eligible(worker, run.repo) || !supports(worker, task)) fail(400, 'Worker lacks the required scope or capability.');
    task.assignment = worker.id;
  } else if (input.action === 'retry') {
    if (!['blocked', 'disconnected'].includes(task.status)) fail(409, 'Task is not blocked or disconnected.');
    invalidateCommands(store, run.room, task);
    release(task);
    task.status = 'queued';
    task.repairs = 0;
  } else if (input.action === 'accept') {
    if (task.status !== 'review') fail(409, 'Task is not awaiting review.');
    task.status = 'accepted';
  } else if (input.action === 'cancel') {
    if (TERMINAL.includes(task.status)) fail(409, 'Task is already complete.');
    if (task.attempt) queueCommand(store, user, task, { type: 'stop', text: 'Task cancelled.' });
    task.status = 'cancelled';
    task.assignment = null;
  } else {
    fail(400, 'Unknown task action.');
  }
  saveTask(store, run, task);
  return task;
}

function saveTask(store, run, task) {
  write(store, 'task', run.id, task);
  const tasks = store.list('task', run.id);
  if (['active', 'paused'].includes(run.status) && tasks.every((item) => item.status === 'accepted')) {
    run.status = 'completed';
    run.completedAt = now();
    write(store, 'run', run.room, run);
  }
  changed(store, run.room, 'task', { id: task.id, status: task.status });
}

export function sweep(store) {
  for (const room of store.list('room', WORKSPACE)) {
    for (const run of store.list('run', room.id).filter((r) => ['active', 'completed', 'paused'].includes(r.status))) {
      for (const task of store.list('task', run.id)) {
        if (!['running', 'disconnected'].includes(task.status) || !task.attempt) continue;
        const worker = store.get('worker', task.attempt.worker);
        if (!worker?.revoked && task.attempt.expiresAt > now()) continue;
        if (run.disconnect === 'replace' || worker?.revoked) {
          invalidateCommands(store, room.id, task);
          release(task);
          task.status = 'queued';
        } else if (task.status === 'running') {
          task.status = 'disconnected';
        } else continue;
        saveTask(store, run, task);
      }
    }
  }
}

function supports(worker, task) {
  if (task.kind === 'publish') return worker.capabilities.includes('publish');
  if (task.phase === 'verify') return worker.capabilities.includes('verify');
  if (task.kind === 'integration') return worker.capabilities.includes('integrate');
  return worker.capabilities.includes('execute');
}

export function claim(store, worker, requested) {
  const busy = planningInbox(store, worker).some(({ turn }) => turn.status === 'active') || store.list('room', WORKSPACE).some((room) =>
    store.list('run', room.id).some((run) => store.list('task', run.id).some((task) =>
      ['running', 'disconnected'].includes(task.status) && task.attempt?.worker === worker.id)));
  if (busy) return null;
  for (const room of store.list('room', WORKSPACE).filter((r) => eligible(worker, r.repo))) {
    for (const run of store.list('run', room.id).filter((r) => ['active', 'completed'].includes(r.status))) {
      for (const task of store.list('task', run.id)) {
        if (task.status !== 'queued' || !supports(worker, task) || (requested && requested !== task.id)) continue;
        const assigned = task.assignment === worker.id;
        if (task.assignment && !assigned) continue;
        if (!assigned && !worker.auto && !requested) continue;
        const upstream = dependencies(store, task);
        if (upstream.some((dep) => dep.status !== 'accepted')) continue;
        const attempt = { id: id(), worker: worker.id, expiresAt: now() + LEASE_MS };
        task.attempt = attempt;
        if (task.phase === 'execute' && task.kind !== 'publish') task.implementationWorker = worker.id;
        task.status = 'running';
        saveTask(store, run, task);
        return {
          ...task, repo: run.repo, runTitle: room.title, base: run.approval.base, plan: run.approval.plan, steering: run.steering,
          room: room.id, upstream: upstream.map(({ key, result }) => ({ key, ...result })),
          branch: 'helping-hands/' + run.id + '/' + task.key + '/' + attempt.id,
        };
      }
    }
  }
  return null;
}

export function attemptFor(store, worker, taskId, attemptId, { cancelled = false } = {}) {
  const task = requireRecord(store, 'task', taskId);
  const run = requireRecord(store, 'run', task.run);
  if (task.attempt?.worker !== worker.id || task.attempt.id !== attemptId ||
    !['running', 'disconnected', ...(cancelled ? ['cancelled'] : [])].includes(task.status)) {
    fail(409, 'Attempt has been superseded or is no longer active.');
  }
  return { task, run };
}

export function heartbeat(store, worker, input) {
  worker.lastSeen = now();
  write(store, 'worker', WORKSPACE, worker);
  if (!input.task) return { commands: [] };
  const { task, run } = attemptFor(store, worker, input.task, input.attempt, { cancelled: true });
  if (task.status !== 'cancelled') {
    task.attempt.expiresAt = now() + LEASE_MS;
    if (task.status === 'disconnected') {
      task.status = 'running';
      saveTask(store, run, task);
    } else write(store, 'task', run.id, task);
  }
  return {
    cancelled: task.status === 'cancelled',
    messages: store.list('message', run.room).filter((message) => message.task === task.id).slice(-30),
    commands: store.list('command', run.room).filter((command) =>
      command.task === task.id && command.attempt === input.attempt && command.status === 'queued'),
  };
}

export function queueCommand(store, user, task, input) {
  const run = requireRecord(store, 'run', task.run);
  canControl(store, user, run.owner);
  if (!task.attempt || !['running', 'disconnected'].includes(task.status)) fail(409, 'Task does not have an active worker.');
  const type = choice(input.type, ['steer', 'stop', 'compact', 'context-add', 'context-remove'], 'instruction type');
  const worker = requireRecord(store, 'worker', task.attempt.worker);
  if (!['steer', 'stop'].includes(type) && !worker.capabilities.includes(type)) fail(400, 'Worker does not support this control.');
  const command = {
    id: id(), task: task.id, attempt: task.attempt.id, type,
    text: str(input.text ?? '', 'Instruction', 4000, ['compact', 'stop'].includes(type) ? 0 : 1),
    status: 'queued', by: user.name, time: now(),
  };
  write(store, 'command', run.room, command);
  changed(store, run.room, 'instruction');
  return command;
}

export function report(store, worker, input) {
  const { task, run } = attemptFor(store, worker, input.task, input.attempt, { cancelled: input.type === 'ack' });
  const type = choice(input.type, ['progress', 'question', 'tool', 'context', 'compaction', 'deviation', 'ack'], 'report type');
  const text = str(input.text ?? '', 'Report', 10000, ['ack', 'context'].includes(type) ? 0 : 1);
  const data = { type, task: task.id, attempt: task.attempt.id, worker: worker.name, text };
  if (type === 'ack') {
    const command = requireRecord(store, 'command', input.command);
    if (command.task !== task.id || command.attempt !== task.attempt.id) fail(403, 'Instruction belongs to another attempt.');
    if (command.status !== 'queued') return command;
    command.status = choice(input.status, ['applied', 'rejected'], 'acknowledgment');
    command.receipt = text;
    write(store, 'command', run.room, command);
  }
  if (type === 'deviation' && input.material === true) {
    task.deviation = text;
    write(store, 'task', run.id, task);
  }
  if (type === 'context') {
    const used = Number(input.used);
    const limit = Number(input.limit);
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit <= 0) fail(400, 'Invalid context usage.');
    data.context = {
      used, limit, source: choice(input.source, ['measured', 'estimated'], 'measurement source'),
      entries: list(input.entries ?? [], 'context entries', 50).map((entry) => ({
        label: str(entry.label, 'Context entry', 200),
        tokens: Number.isSafeInteger(entry.tokens) && entry.tokens >= 0 ? entry.tokens : null,
      })),
    };
  }
  if (type === 'question') addMessage(store, requireRecord(store, 'room', run.room), worker, 'assistant', text, task.id);
  changed(store, run.room, 'activity', data);
  return data;
}

export function finish(store, worker, input) {
  const { task, run } = attemptFor(store, worker, input.task, input.attempt);
  const outcome = choice(input.outcome, ['success', 'failed', 'stopped'], 'outcome');
  const summary = str(input.summary, 'Result summary', 12000);
  invalidateCommands(store, run.room, task);
  if (outcome === 'stopped') {
    task.failure = summary;
    task.status = 'blocked';
    release(task);
  } else if (outcome === 'failed') {
    task.failure = summary;
    task.status = task.repairs < 2 ? 'queued' : 'blocked';
    if (task.repairs < 2) task.repairs++;
    if (task.phase === 'verify') task.phase = 'execute';
    const preferred = store.get('worker', task.implementationWorker || worker.id);
    release(task);
    if (task.status === 'queued' && preferred && eligible(preferred, run.repo) && supports(preferred, task)) {
      task.assignment = preferred.id;
    }
  } else if (task.kind === 'publish') {
    if (sha(input.commit) !== task.result.commit) fail(400, 'Pull request must reference the accepted commit.');
    run.pullRequest = pullRequestUrl(run, input.url);
    run.pullRequestVerified = true;
    task.status = 'accepted';
    release(task);
    write(store, 'run', run.room, run);
  } else if (task.phase === 'verify') {
    if (!worker.capabilities.includes('verify')) fail(403, 'Verification requires a verifier credential.');
    const results = list(input.checks ?? [], 'check results', 12);
    if (sha(input.commit) !== task.result.commit || results.length !== task.checks.length ||
      results.some((result, i) => result?.exitCode !== 0 || JSON.stringify(result.argv) !== JSON.stringify(task.checks[i]))) {
      fail(400, 'Verification must match the submitted commit and every approved check.');
    }
    task.result.verified = { by: worker.id, time: now(), checks: results.map((result) => ({
      argv: result.argv, exitCode: result.exitCode, output: str(result.output ?? '', 'Check output', 6000, 0),
    })) };
    const files = list(input.files ?? [], 'changed files', 500).map((file) => str(file, 'Changed file', 1000));
    task.result.files = files;
    warnOverlappingFiles(store, run, files);
    task.status = task.review || (task.deviation && run.steering === 'boundaries') ? 'review' : 'accepted';
    release(task);
  } else {
    const commit = sha(input.commit);
    const branch = 'helping-hands/' + run.id + '/' + task.key + '/' + task.attempt.id;
    if (input.branch !== branch) fail(400, 'Push the result to the branch assigned to this attempt.');
    task.result = { commit, branch, summary };
    task.phase = 'verify';
    task.status = 'queued';
    release(task);
  }
  saveTask(store, run, task);
  return task;
}

function warnOverlappingFiles(store, run, files) {
  if (!files.length) return;
  for (const room of store.list('room', WORKSPACE).filter((item) => item.repo === run.repo)) {
    for (const other of store.list('run', room.id).filter((item) => item.id !== run.id && ['active', 'paused'].includes(item.status))) {
      const seen = new Set(store.list('task', other.id).flatMap((task) => task.result?.files ?? []));
      const common = files.filter((file) => seen.has(file));
      if (!common.length) continue;
      const first = requireRecord(store, 'room', run.room);
      for (const [target, source, title] of [[run, other, room.title], [other, run, first.title]]) {
        const old = target.overlap.find((item) => item.run === source.id);
        const paths = [...new Set([...(old?.paths ?? []), ...common])];
        target.overlap = [...target.overlap.filter((item) => item.run !== source.id), {
          run: source.id, room: source.room, title, paths,
        }];
        write(store, 'run', target.room, target);
        if (target.id !== run.id) changed(store, target.room);
      }
    }
  }
}

export function changeRunStatus(store, user, run, action) {
  canControl(store, user, run.owner);
  if (action === 'pause' && run.status === 'active') run.status = 'paused';
  else if (action === 'resume' && run.status === 'paused') run.status = 'active';
  else fail(409, 'This run cannot make the requested transition.');
  write(store, 'run', run.room, run);
  changed(store, run.room);
  return run;
}

export function pullRequestUrl(run, value) {
  value = str(value, 'GitHub pull request URL', 300);
  const root = 'https://github.com/' + run.repo + '/pull/';
  if (!value.toLowerCase().startsWith(root) || !/^\d+$/.test(value.slice(root.length))) {
    fail(400, 'Use a pull request URL from this run’s repository.');
  }
  return value;
}

export function requestPublication(store, run, user) {
  canControl(store, user, run.owner);
  if (run.status !== 'completed' || run.pullRequest) fail(409, 'This run is not awaiting a review pull request.');
  const tasks = store.list('task', run.id);
  const existing = tasks.find((item) => item.kind === 'publish');
  if (existing) fail(409, 'Publication already requested. Check its task in the graph.');
  if (!store.list('worker', WORKSPACE).some((worker) => eligible(worker, run.repo) && worker.capabilities.includes('publish'))) {
    fail(409, 'Connect a worker with permission to publish a review pull request.');
  }
  const result = tasks.find((item) => item.kind === 'integration' || item.key === 'session')?.result;
  if (!result?.verified) fail(409, 'No verified result is available to publish.');
  const task = addTask(store, run, {
    key: 'publish', title: 'Open review pull request', prompt: 'Open a draft pull request for the accepted result.',
    needs: [], checks: [], paths: [],
  }, 'publish');
  task.result = { commit: result.commit, branch: result.branch, summary: result.summary };
  saveTask(store, run, task);
  return task;
}

export function requestFacilitation(store, room, user, input) {
  canControl(store, user, room.owner);
  if (input.cancel === true) {
    if (room.facilitator) room.facilitator.status = 'cancelled';
    write(store, 'room', WORKSPACE, room);
    changed(store, room.id);
    return room.facilitator;
  }
  if (room.kind !== 'plan') fail(400, 'Only planning rooms can request facilitation.');
  const worker = requireRecord(store, 'worker', input.worker);
  if (!eligible(worker, room.repo) || !worker.capabilities.includes('plan')) fail(400, 'Worker cannot facilitate this room.');
  if (room.facilitator && ['queued', 'active'].includes(room.facilitator.status)) fail(409, 'A facilitator already has a turn.');
  room.facilitator = { id: id(), worker: worker.id, status: 'queued', prompt: str(input.prompt, 'Facilitation request', 5000) };
  write(store, 'room', WORKSPACE, room);
  changed(store, room.id);
  return room.facilitator;
}

export function planningInbox(store, worker) {
  return store.list('room', WORKSPACE).filter((room) =>
    eligible(worker, room.repo) && room.facilitator?.worker === worker.id &&
    ['queued', 'active'].includes(room.facilitator.status)).map((room) => ({
    id: room.id, title: room.title, repo: room.repo, turn: room.facilitator, draft: draftContent(store, room.id),
    messages: store.list('message', room.id).filter((message) => !message.task).slice(-30),
  }));
}

export function respondPlanning(store, worker, room, input) {
  const turn = room.facilitator;
  const otherActive = planningInbox(store, worker).some(({ turn: other }) => other.id !== turn?.id && other.status === 'active');
  if (otherActive) fail(409, 'Finish the active planning turn first.');
  if (store.list('room', WORKSPACE).some((item) => store.list('run', item.id).some((run) =>
    store.list('task', run.id).some((task) => ['running', 'disconnected'].includes(task.status) && task.attempt?.worker === worker.id)))) {
    fail(409, 'Finish the active task before facilitating a room.');
  }
  if (!eligible(worker, room.repo) || !turn || turn.worker !== worker.id || turn.id !== input.turn ||
    !['queued', 'active'].includes(turn.status)) fail(409, 'Facilitator turn is no longer active.');
  if (input.plan !== undefined || input.tasks !== undefined) {
    applyFacilitatorDraft(store, room.id, input.revision,
      input.plan === undefined ? undefined : str(input.plan, 'Plan', 100000, 0),
      input.tasks === undefined ? undefined : graph(input.tasks));
  }
  if (input.message) addMessage(store, room, worker, 'assistant', input.message);
  turn.status = input.done === true ? 'done' : 'active';
  write(store, 'room', WORKSPACE, room);
  changed(store, room.id);
  return { turn, draft: draftContent(store, room.id) };
}
