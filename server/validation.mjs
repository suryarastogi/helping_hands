export function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function str(value, label, max = 200, min = 1) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) {
    fail(400, `${label} must contain ${min}–${max} characters.`);
  }
  return value.trim();
}

export function choice(value, allowed, label) {
  if (!allowed.includes(value)) fail(400, `Invalid ${label}.`);
  return value;
}

export function list(value, label, max = 40) {
  if (!Array.isArray(value) || value.length > max) fail(400, `Invalid ${label}.`);
  return value;
}

export function repository(value) {
  const name = str(value, 'GitHub repository');
  if (!/^[\w.-]+\/[\w.-]+$/.test(name) || name.split('/').some((part) => /^\.{1,2}$/.test(part))) {
    fail(400, 'Use a GitHub repository in owner/name format.');
  }
  return name.toLowerCase();
}

export function sha(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) fail(400, 'Use a full Git commit SHA.');
  return value;
}

export function checks(value = []) {
  return list(value, 'acceptance checks', 12).map((command) => {
    const argv = list(command, 'check arguments', 40);
    if (!argv.length) fail(400, 'Each check needs a command.');
    return argv.map((arg) => str(arg, 'check argument', 500));
  });
}

export function graph(value) {
  const tasks = list(value, 'task graph').map((task) => {
    if (!task || typeof task !== 'object') fail(400, 'Each task must be an object.');
    const key = str(task.key, 'Task key', 50);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(key) || key === 'integration') fail(400, 'Invalid task key.');
    return {
      key,
      title: str(task.title, 'Task title', 150),
      prompt: str(task.prompt, 'Task instructions', 15_000),
      needs: [...new Set(list(task.needs ?? [], 'dependencies').map((need) => str(need, 'Dependency', 50)))],
      paths: list(task.paths ?? [], 'file scope').map((p) => {
        const path = str(p, 'File scope', 300).replace(/\/$/, '');
        if (path.startsWith('/') || path.split('/').includes('..')) fail(400, 'Use repository-relative paths.');
        return path;
      }),
      checks: checks(task.checks),
      review: task.review === true,
    };
  });
  const byKey = new Map(tasks.map((task) => [task.key, task]));
  if (!tasks.length || byKey.size !== tasks.length) fail(400, 'Provide at least one task with unique keys.');
  const done = new Set();
  const active = new Set();
  function visit(key) {
    if (done.has(key)) return;
    if (active.has(key)) fail(400, 'Task dependencies contain a cycle.');
    const task = byKey.get(key);
    if (!task) fail(400, `Unknown dependency: ${key}.`);
    active.add(key);
    task.needs.forEach(visit);
    active.delete(key);
    done.add(key);
  }
  for (const task of tasks) visit(task.key);
  return tasks;
}
