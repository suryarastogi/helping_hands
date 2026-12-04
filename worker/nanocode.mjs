import { mkdir, mkdtemp, readFile, rm, writeFile, rename, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { workerClient } from './client.mjs';
import { checkout, childEnvironment, processRun, publish, verify } from './git.mjs';

const stateDirectory = resolve(process.env.HH_WORKER_STATE || './data/worker');
const configuredCredential = process.env.HH_WORKER_CREDENTIAL;
const server = process.env.HH_SERVER || 'http://localhost:8080';
const binary = process.env.HH_NANOCODE || 'nanocode';
const end = new AbortController();
process.on('SIGINT', () => end.abort(Error('Worker is shutting down.')));
process.on('SIGTERM', () => end.abort(Error('Worker is shutting down.')));

async function persist(name, value) {
  const file = resolve(stateDirectory, name);
  await writeFile(file + '.next', JSON.stringify(value), { mode: 0o600 });
  await rename(file + '.next', file);
}

async function load(name) {
  try { return JSON.parse(await readFile(resolve(stateDirectory, name), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function invocation(prompt, cwd, signal, continuation = false, onStderr) {
  const args = ['exec', '--no-tempo-tools', '--cd', cwd];
  if (continuation) args.push('--continue');
  if (process.env.HH_NANOCODE_HARNESS) args.push('--harness', process.env.HH_NANOCODE_HARNESS);
  if (process.env.HH_NANOCODE_MODEL) args.push('--model', process.env.HH_NANOCODE_MODEL);
  return processRun(binary, args, { cwd, input: prompt, signal, env: childEnvironment(true), onStderr });
}

async function agent(prompt, cwd, signal, continuation, report) {
  let pending = '';
  let reports = Promise.resolve();
  let emitted = 0;
  function onStderr(chunk) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop().slice(-1024);
    for (const line of lines) {
      // The pinned CLI prints tool names as notices on stderr.
      const tool = line.match(/^· ([A-Za-z0-9_.:-]{1,90})\s*$/)?.[1];
      if (!tool || emitted >= 100) continue;
      emitted++;
      reports = reports.then(() => report('tool', { text: tool + ' started' })).catch((error) => {
        console.warn('Tool report:', error.message);
      });
    }
  }
  try {
    const result = await invocation(prompt, cwd, signal, continuation, report ? onStderr : undefined);
    if (result.code !== 0) throw Error(result.stderr.trim().slice(-6500) || 'nanocode exited with status ' + result.code);
    return result.stdout.trim();
  } finally {
    await reports;
  }
}

async function facilitator(client, room) {
  const turn = room.turn.id;
  const destination = 'planning/' + room.id;
  await client.call(destination, { turn });
  const scratch = await mkdtemp(resolve(stateDirectory, 'planning-'));
  try {
    const output = await agent([
      'You are facilitating a shared project plan. Do not edit files or execute implementation.',
      'Ask one specific question or propose a concrete revision. Return a single JSON object with a string message and optional plan (full Markdown) and tasks (full list).',
      'Tasks use key, title, prompt, needs (task keys), paths (repo-relative), checks (arrays of command arguments), and review (boolean).',
      'Latest human request: ' + room.turn.prompt,
      'Current draft: ' + JSON.stringify(room.draft),
      'Conversation: ' + JSON.stringify(room.messages),
    ].join('\n\n'), scratch, AbortSignal.any([end.signal, AbortSignal.timeout(600_000)]));
    let proposal;
    try { proposal = JSON.parse(output.replace(/^```(?:json)?\s*|\s*```$/g, '')); }
    catch { proposal = { message: output.slice(0, 15000) || 'The facilitator returned an empty response.' }; }
    await client.call(destination, { ...proposal, turn, revision: room.draft.revision, done: true });
  } catch (error) {
    if (!end.signal.aborted) {
      await client.call(destination, { turn, message: 'Facilitation paused: ' + error.message.slice(0, 5000), done: true })
        .catch((problem) => console.warn(problem.message));
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function execute(client, task) {
  const attempt = { task: task.id, attempt: task.attempt.id };
  const stopped = new AbortController();
  const signal = AbortSignal.any([end.signal, stopped.signal, AbortSignal.timeout(3_600_000)]);
  const report = (type, data) => client.call('report', { ...attempt, type, ...data });
  const instructions = new Map();
  const handled = new Set();
  let cancelled = false;
  let interrupted = false;
  let busy = false;
  let worktree;
  let messages = [];

  async function renew() {
    if (busy) return;
    busy = true;
    try {
      const live = await client.call('heartbeat', attempt);
      cancelled = live.cancelled === true;
      messages = live.messages ?? [];
      for (const command of live.commands) {
        if (handled.has(command.id)) continue;
        if (command.type === 'stop') {
          interrupted = true;
          stopped.abort(Error('Stopped by the workspace.'));
          await report('ack', { command: command.id, status: 'applied', text: 'Worker stopped this attempt.' });
        } else if (command.type === 'steer' && task.phase !== 'verify' && task.kind !== 'publish') {
          instructions.set(command.id, command);
        } else {
          await report('ack', { command: command.id, status: 'rejected', text: 'This phase does not support that operation.' });
        }
      }
      if (cancelled) stopped.abort(Error('Task cancelled.'));
    } catch (error) {
      if (error.status === 409 || error.status === 401) {
        cancelled = true;
        stopped.abort(error);
      } else console.warn('Heartbeat:', error.message);
    } finally { busy = false; }
  }

  await renew();
  const timer = setInterval(renew, 8000);
  try {
    signal.throwIfAborted();
    if (task.kind === 'publish') {
      await report('progress', { text: 'Opening the approved draft pull request.' });
      await client.call('finish', { ...attempt, ...await publish(task, signal) });
      return;
    }
    await report('progress', { text: task.phase === 'verify' ? 'Checking out the submitted commit.' : 'Preparing an isolated worktree.' });
    worktree = await checkout(resolve(stateDirectory, 'attempts'), task, signal);
    let result;
    if (task.phase === 'verify') {
      result = await verify(task, worktree, signal);
    } else {
      const { git, cwd } = worktree;
      let conflict;
      for (const upstream of task.upstream) {
        try { await git('merge', '--no-edit', upstream.commit); }
        catch (error) {
          if (task.kind !== 'integration') throw error;
          conflict = 'Resolve the current merge conflict, complete the merge, then merge these remaining commits in order: ' +
            task.upstream.slice(task.upstream.indexOf(upstream) + 1).map((item) => item.commit).join(', ');
          break;
        }
      }
      const buildPrompt = [
        'Complete the assigned coding task in the current isolated Git worktree. The control plane handles pushing and publication.',
        'Follow the approved contract and file scope. Work only on this task. Do not push or open a PR. If blocked, state the issue in the final reply.',
        'Plan: ' + task.plan,
        'Task: ' + task.prompt,
        'Declared file scope: ' + JSON.stringify(task.paths),
        'Acceptance checks: ' + JSON.stringify(task.checks),
        task.failure ? 'Previous failure to repair: ' + task.failure : '',
        messages.length ? 'Task conversation: ' + JSON.stringify(messages.slice(-15)) : '',
        conflict || '',
      ].filter(Boolean).join('\n\n');
      const limit = Number(process.env.HH_CONTEXT_LIMIT || 0);
      if (Number.isSafeInteger(limit) && limit > 0) {
        const estimate = Math.ceil(buildPrompt.length / 4);
        await report('context', { used: estimate, limit, source: 'estimated', entries: [{ label: 'Task prompt only', tokens: estimate }] });
      }
      await report('progress', { text: task.kind === 'integration' ? 'Integrating accepted task commits.' : 'Running nanocode in the task worktree.' });
      let summary = task.kind === 'integration' && !conflict ? 'Merged accepted task commits.' : await agent(buildPrompt, cwd, signal, false, report);
      for (let round = 0; round < 5; round++) {
        await renew();
        if (!instructions.size) break;
        const pending = [...instructions.values()];
        for (const command of pending) {
          handled.add(command.id);
          instructions.delete(command.id);
        }
        summary = await agent(
          'Apply these workspace instructions within the approved task contract and file scope. If outside scope, report the deviation instead.\n' +
          pending.map((command) => command.text).join('\n'), cwd, signal, task.kind !== 'integration' || !!conflict || round > 0, report,
        );
        for (const command of pending) await report('ack', { command: command.id, status: 'applied', text: 'Delivered to nanocode in a follow-up turn.' });
      }
      await git('add', '--all');
      const staged = await worktree.testGit('diff', '--cached', '--quiet');
      if (staged.code === 1) await git('commit', '-m', task.title);
      else if (staged.code !== 0) throw Error('Could not check staged changes.');
      const commit = (await git('rev-parse', 'HEAD')).stdout.trim();
      if (task.kind !== 'integration' && commit === task.base) throw Error(summary || 'The agent did not produce a change.');
      signal.throwIfAborted();
      await renew();
      signal.throwIfAborted();
      await git('push', 'origin', commit + ':refs/heads/' + task.branch);
      result = { outcome: 'success', summary: summary.slice(0, 12000) || 'Changes submitted for verification.', commit, branch: task.branch };
    }
    signal.throwIfAborted();
    await client.call('finish', { ...attempt, ...result });
  } catch (error) {
    if (!cancelled && !end.signal.aborted) {
      await client.call('finish', {
        ...attempt, outcome: interrupted ? 'stopped' : 'failed', summary: error.message.slice(0, 12000),
      }).catch((failure) => {
        if (failure.status !== 409) throw failure;
      });
    }
  } finally {
    clearInterval(timer);
    await worktree?.cleanup();
  }
}

await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
const remembered = await load('credential.json');
const client = workerClient(server, configuredCredential || remembered?.credential);
if (!configuredCredential && !remembered) {
  const token = process.env.HH_WORKER_TOKEN;
  if (!token) throw Error('Set HH_WORKER_TOKEN to a registration code from the workspace.');
  const { credential } = await client.register({
    token, name: process.env.HH_WORKER_NAME || 'nanocode worker',
    auto: process.env.HH_WORKER_AUTO === '1', capabilities: ['plan', 'execute', 'integrate', 'verify', 'publish'],
  });
  await persist('credential.json', { credential });
}
console.info('Helping Hands nanocode worker connected to ' + new URL(server).origin);
while (!end.signal.aborted) {
  try {
    await client.call('heartbeat', {});
    const saved = await load('active.json');
    if (saved) {
      await execute(client, saved);
      if (!end.signal.aborted) await unlink(resolve(stateDirectory, 'active.json'));
      continue;
    }
    const { rooms } = await client.call('planning');
    if (rooms.length) await facilitator(client, rooms.find((room) => room.turn.status === 'active') || rooms[0]);
    const { task } = await client.call('claim', {});
    if (task) {
      await persist('active.json', task);
      await execute(client, task);
      if (!end.signal.aborted) await unlink(resolve(stateDirectory, 'active.json'));
      continue;
    }
  } catch (error) {
    if (error.status === 401) throw error;
    console.warn(error.message);
  }
  await wait(3000, undefined, { signal: end.signal }).catch(() => {});
}
