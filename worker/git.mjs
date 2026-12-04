import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export function processRun(file, args, {
  cwd, env, signal, input, stdoutLimit = 240_000, onStderr,
} = {}) {
  return new Promise((done, bad) => {
    signal?.throwIfAborted();
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    function abort() {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGTERM'); } catch { return; }
      const timer = setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
      }, 2500);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
    }
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      truncated ||= stdout.length + chunk.length > stdoutLimit;
      stdout = (stdout + chunk).slice(-stdoutLimit);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-15_000);
      onStderr?.(chunk);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.once('error', bad);
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) bad(signal.reason);
      else done({ code, stdout, stderr, truncated });
    });
  });
}

export function childEnvironment(inference = false) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HH_') || /^(GH_TOKEN|GITHUB_TOKEN|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/.test(key)) delete env[key];
    if (!inference && /^(OPENAI|ANTHROPIC|NANOCODE|CODEX|GOOGLE|AWS|CLAUDE|AZURE)_/.test(key)) delete env[key];
  }
  return env;
}

function gitEnvironment() {
  const env = childEnvironment();
  // This trusted Git subprocess alone receives the repository credential.
  env.GH_TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = 'Helping Hands';
  env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = 'helping-hands@users.noreply.github.com';
  return env;
}

export async function checkout(root, task, signal, origin = 'https://github.com/' + task.repo + '.git') {
  await mkdir(root, { recursive: true });
  const home = await mkdtemp(resolve(root, 'attempt-'));
  const repo = join(home, 'repo');
  const cwd = join(home, 'worktree');
  const env = gitEnvironment();
  async function gitAt(directory, args, required = true) {
    const credential = env.GH_TOKEN ? ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'] : [];
    const usesRemote = ['fetch', 'push'].includes(args[0]);
    const safeEnv = usesRemote ? env : { ...env, GH_TOKEN: '' };
    const result = await processRun('git', ['-c', 'core.hooksPath=/dev/null', ...credential, ...args], {
      cwd: directory, env: safeEnv, signal, stdoutLimit: 2_000_000,
    });
    if (required && result.code !== 0) throw Error(result.stderr.trim().slice(-5000) || 'Git ' + args[0] + ' failed.');
    return result;
  }
  const git = (...args) => gitAt(cwd, args);
  const cleanup = () => rm(home, { recursive: true, force: true });
  try {
    await mkdir(repo);
    await gitAt(repo, ['init', '--quiet']);
    await gitAt(repo, ['remote', 'add', 'origin', origin]);
    await gitAt(repo, ['fetch', '--no-tags', 'origin', task.base]);
    for (const dependency of task.upstream) {
      const fetched = await gitAt(repo, ['fetch', '--no-tags', 'origin', 'refs/heads/' + dependency.branch]);
      if (fetched.code !== 0 || (await gitAt(repo, ['rev-parse', 'FETCH_HEAD'])).stdout.trim() !== dependency.commit) {
        throw Error('Accepted dependency branch moved: ' + dependency.key);
      }
    }
    if (task.phase === 'verify') {
      await gitAt(repo, ['fetch', '--no-tags', 'origin', 'refs/heads/' + task.result.branch]);
      if ((await gitAt(repo, ['rev-parse', 'FETCH_HEAD'])).stdout.trim() !== task.result.commit) {
        throw Error('Submitted branch does not point to its approved-for-verification commit.');
      }
    }
    await gitAt(repo, ['worktree', 'add', '--detach', cwd, task.base]);
    return { cwd, git, cleanup, testGit: (...args) => gitAt(cwd, args, false) };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function verify(task, worktree, signal) {
  const { git, cwd, testGit } = worktree;
  const requiredAncestors = [task.base, ...task.upstream.map((item) => item.commit)];
  for (const ancestor of requiredAncestors) {
    if ((await testGit('merge-base', '--is-ancestor', ancestor, task.result.commit)).code !== 0) {
      throw Error('Submitted commit does not include required ancestor ' + ancestor);
    }
  }
  let baseline = task.base;
  if (task.kind !== 'integration' && task.upstream.length) {
    for (const item of task.upstream) await git('merge', '--no-edit', item.commit);
    baseline = (await git('rev-parse', 'HEAD')).stdout.trim();
  }
  const changed = await git('diff', '--name-only', '-z', baseline, task.result.commit);
  if (changed.truncated) throw Error('The list of changed files exceeds the verifier limit.');
  const files = changed.stdout.split('\0').filter(Boolean);
  if (task.paths.length && task.steering === 'boundaries' && !task.deviation) {
    const outside = files.filter((file) => !task.paths.some((path) => file === path || file.startsWith(path + '/')));
    if (outside.length) throw Error('Changed files outside approved scope: ' + outside.join(', '));
  }
  await git('checkout', '--detach', task.result.commit);
  const checks = [];
  for (const argv of task.checks) {
    const result = await processRun(argv[0], argv.slice(1), {
      cwd, signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]), env: childEnvironment(),
    });
    const output = (result.stdout + '\n' + result.stderr).trim().slice(-6000);
    if (result.code !== 0) throw Error(argv.join(' ') + ' failed (exit ' + result.code + ').\n' + output);
    checks.push({ argv, exitCode: 0, output });
  }
  return { outcome: 'success', commit: task.result.commit, checks, files: files.slice(0, 500),
    summary: 'Validated the submitted Git commit and ran all approved acceptance checks.' };
}

export async function publish(task, signal) {
  const env = gitEnvironment();
  if (!env.GH_TOKEN) throw Error('Set GH_TOKEN with repository pull request permissions.');
  async function gh(...args) {
    const result = await processRun('gh', args, { env, signal });
    if (result.code !== 0) throw Error(result.stderr.trim().slice(-5000) || 'GitHub CLI failed.');
    return result.stdout.trim();
  }
  const repo = task.repo;
  const branch = task.result.branch;
  const remote = JSON.parse(await gh('api', 'repos/' + repo + '/git/ref/heads/' + branch));
  if (remote.object.sha !== task.result.commit) throw Error('The accepted GitHub branch has moved.');
  const existing = JSON.parse(await gh('pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'url,headRefOid'));
  let url = existing.find((item) => item.headRefOid === task.result.commit)?.url;
  if (!url) {
    url = await gh('pr', 'create', '--repo', repo, '--draft', '--head', branch, '--title', task.runTitle,
      '--body', 'Implementation approved in Helping Hands. Verified head commit: ' + task.result.commit + '.');
  }
  const verified = JSON.parse(await gh('pr', 'view', url, '--json', 'url,headRefOid'));
  if (verified.headRefOid !== task.result.commit) throw Error('Pull request does not reference the accepted commit.');
  return { outcome: 'success', commit: verified.headRefOid, url: verified.url, summary: 'GitHub draft pull request verified.' };
}
