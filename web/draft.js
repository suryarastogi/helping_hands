import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { api, listen } from './api';

function encode(bytes) {
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(parts.join(''));
}

function replaceText(text, next) {
  const current = text.toString();
  let start = 0;
  let end = 0;
  while (start < current.length && start < next.length && current[start] === next[start]) start++;
  while (end < current.length - start && end < next.length - start &&
    current[current.length - end - 1] === next[next.length - end - 1]) end++;
  text.delete(start, current.length - start - end);
  text.insert(start, next.slice(start, next.length - end));
}

export function useDraft(room) {
  const control = useRef(null);
  const [value, setValue] = useState({ plan: '', tasks: [], revision: 0, status: 'Connecting' });

  useEffect(() => {
    const doc = new Y.Doc();
    const text = doc.getText('plan');
    const tasks = doc.getMap('tasks');
    const cache = 'hh:draft:' + room;
    let revision = 0;
    let stopped = false;
    let timer;
    let inFlight;
    let updates = [];
    let status = 'Connecting';
    function snapshot() {
      if (!stopped) setValue({ plan: text.toString(), tasks: [...tasks.values()], revision, status });
    }
    function persist() {
      try {
        if (updates.length) localStorage.setItem(cache, encode(Y.mergeUpdates(updates)));
        else localStorage.removeItem(cache);
      } catch { /* In-memory sync continues when local storage is unavailable. */ }
    }
    function apply(value) {
      if (value.state) Y.applyUpdate(doc, Uint8Array.from(atob(value.state), (ch) => ch.charCodeAt(0)), 'server');
      revision = Math.max(revision, value.revision);
    }
    function schedule(delay = 250) {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(() => flush().catch(() => {}), delay);
    }
    async function flush() {
      if (inFlight) await inFlight;
      if (!updates.length) return revision;
      const batch = updates.slice();
      const send = api('/rooms/' + room + '/draft', { update: encode(Y.mergeUpdates(batch)) }).then((value) => {
        apply(value);
        updates.splice(0, batch.length);
        persist();
        status = updates.length ? 'Saving' : 'Live';
        snapshot();
      }).catch((error) => {
        status = error.status && error.status < 500 ? error.message : 'Offline · changes saved on this device';
        snapshot();
        if (!error.status || error.status >= 500) schedule(3000);
        throw error;
      });
      inFlight = send;
      try { await send; } finally { if (inFlight === send) inFlight = null; }
      if (updates.length) return flush();
      return revision;
    }
    async function sync() {
      try {
        const value = await api('/rooms/' + room + '/draft');
        if (stopped) return;
        apply(value);
        status = updates.length ? 'Saving' : 'Live';
        snapshot();
        if (updates.length) schedule();
      } catch (error) {
        status = error.message;
        snapshot();
      }
    }
    try {
      const cached = localStorage.getItem(cache);
      if (cached) {
        const bytes = Uint8Array.from(atob(cached), (ch) => ch.charCodeAt(0));
        updates.push(bytes);
        Y.applyUpdate(doc, bytes, 'cache');
      }
    } catch { /* Ignore an unreadable browser cache. */ }
    const off = listen(room, ({ topic }) => {
      if (topic === 'draft' || topic === 'connected') void sync();
    });
    doc.on('update', (update, origin) => {
      if (origin === 'server') return;
      updates.push(update);
      persist();
      status = 'Saving';
      snapshot();
      schedule();
    });
    control.current = {
      setPlan: (plan) => doc.transact(() => replaceText(text, plan)),
      setTask: (task) => tasks.set(task.key, task),
      removeTask: (key) => tasks.delete(key),
      flush,
    };
    void sync();
    return () => {
      stopped = true;
      off();
      clearTimeout(timer);
      control.current = null;
    };
  }, [room]);

  return { ...value, control };
}
