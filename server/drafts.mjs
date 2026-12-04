import * as Y from 'yjs';
import { fail } from './validation.mjs';

function readDoc(row) {
  const doc = new Y.Doc();
  if (row) Y.applyUpdate(doc, row.state);
  return doc;
}

export function getDraft(store, room) {
  const row = store.getDraft.get(room);
  return { revision: row?.revision ?? 0, state: row ? Buffer.from(row.state).toString('base64') : null };
}

export function updateDraft(store, room, update) {
  if (typeof update !== 'string' || update.length > 400_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(update)) {
    fail(400, 'Invalid draft update.');
  }
  const row = store.getDraft.get(room);
  const doc = readDoc(row);
  try {
    Y.applyUpdate(doc, Buffer.from(update, 'base64'));
  } catch {
    fail(400, 'Invalid Yjs update.');
  }
  return saveDoc(store, room, doc, row);
}

export function applyFacilitatorDraft(store, room, revision, plan, tasks) {
  const row = store.getDraft.get(room);
  if ((row?.revision ?? 0) !== revision) fail(409, 'Draft changed. Read the current draft before proposing edits.');
  const doc = readDoc(row);
  doc.transact(() => {
    const text = doc.getText('plan');
    const previous = text.toString();
    if (plan !== undefined && plan !== previous) {
      let from = 0;
      let end = 0;
      while (from < previous.length && from < plan.length && previous[from] === plan[from]) from++;
      while (end < previous.length - from && end < plan.length - from &&
        previous[previous.length - end - 1] === plan[plan.length - end - 1]) end++;
      text.delete(from, previous.length - from - end);
      text.insert(from, plan.slice(from, plan.length - end));
    }
    if (tasks !== undefined) {
      const map = doc.getMap('tasks');
      const keys = new Set(tasks.map(({ key }) => key));
      for (const key of map.keys()) if (!keys.has(key)) map.delete(key);
      for (const task of tasks) map.set(task.key, task);
    }
  });
  return saveDoc(store, room, doc, row);
}

function saveDoc(store, room, doc, row) {
  const state = Buffer.from(Y.encodeStateAsUpdate(doc));
  if (state.length > 1_000_000) fail(413, 'Draft has reached its storage limit.');
  if ((!row && state.length === 2) || (row && Buffer.from(row.state).equals(state))) return getDraft(store, room);
  store.putDraft.run(room, state);
  store.event(room, 'draft', {});
  return getDraft(store, room);
}

export function draftContent(store, room) {
  const row = store.getDraft.get(room);
  try {
    const doc = readDoc(row);
    return {
      revision: row?.revision ?? 0,
      plan: doc.getText('plan').toString(),
      tasks: [...doc.getMap('tasks').values()],
    };
  } catch {
    fail(400, 'Invalid draft structure.');
  }
}
