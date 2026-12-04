export async function api(path, data) {
  const response = await fetch('/api' + path, data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Helping-Hands': '1' },
    body: JSON.stringify(data),
  });
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error || 'Request failed.'), { status: response.status });
  return value;
}

const listeners = new Set();
let source;
let sourceRoom;

function updateSource() {
  const room = [...listeners].findLast((item) => item.room)?.room ?? null;
  if (source && listeners.size && sourceRoom === room) return;
  source?.close();
  source = undefined;
  sourceRoom = room;
  if (!listeners.size) return;
  source = new EventSource('/api/events' + (room ? '?room=' + encodeURIComponent(room) : ''));
  source.onmessage = (message) => {
    const event = JSON.parse(message.data);
    for (const subscriber of listeners) {
      if (event.topic === 'connected' || event.scope === (subscriber.room ?? 'workspace')) subscriber.onChange(event);
    }
  };
}

export function listen(room, onChange) {
  const subscription = { room, onChange };
  listeners.add(subscription);
  updateSource();
  return () => {
    listeners.delete(subscription);
    updateSource();
  };
}

export function parseChecks(value) {
  if (!value?.trim()) return [];
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.some((command) =>
    !Array.isArray(command) || !command.length || command.some((arg) => typeof arg !== 'string'))) {
    throw Error('Use a JSON list of command argument lists, such as [["npm","test"]].');
  }
  return parsed;
}

export const date = (time) => new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const names = {
  queued: 'Queued', running: 'Running', accepted: 'Accepted', review: 'Needs review', blocked: 'Needs help',
  disconnected: 'Disconnected', cancelled: 'Cancelled', active: 'Active', completed: 'Complete', paused: 'Paused',
};
