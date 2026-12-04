import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkout, processRun, verify } from '../worker/git.mjs';

test('verification fetches a real exact commit and enforces ancestry, scope, and checks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'helping-hands-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_EMAIL: 'test@example.com' };
  async function git(...args) {
    const result = await processRun('git', args, { cwd: root, env });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  }
  await git('init', '--quiet');
  await writeFile(join(root, 'app.txt'), 'before\n');
  await git('add', 'app.txt');
  await git('commit', '-m', 'Initial');
  const base = await git('rev-parse', 'HEAD');
  await writeFile(join(root, 'app.txt'), 'after\n');
  await git('commit', '-am', 'Change app');
  const commit = await git('rev-parse', 'HEAD');
  const branch = 'example-result';
  await git('branch', branch);
  const task = {
    base, phase: 'verify', kind: 'implementation', paths: ['app.txt'], steering: 'boundaries',
    upstream: [], result: { commit, branch },
    checks: [[process.execPath, '-e', 'if(require("fs").readFileSync("app.txt","utf8").trim()!=="after") process.exit(1)']],
  };
  const signal = new AbortController().signal;
  const worktree = await checkout(join(root, 'verifiers'), task, signal, root);
  try {
    await assert.rejects(verify({ ...task, paths: ['other.txt'] }, worktree, signal), /outside approved scope/);
    const result = await verify(task, worktree, signal);
    assert.deepEqual(result.files, ['app.txt']);
    assert.equal(result.commit, commit);
    assert.equal(result.checks[0].exitCode, 0);
  } finally {
    await worktree.cleanup();
  }
  await assert.rejects(checkout(join(root, 'verifiers'), {
    ...task, result: { ...task.result, commit: base },
  }, signal, root), /does not point/);
});
