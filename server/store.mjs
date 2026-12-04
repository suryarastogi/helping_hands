import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';

export const id = randomUUID;
export const secret = () => randomBytes(32).toString('base64url');
export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const now = () => Date.now();

export function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}

export function matchesPassword(password, hash) {
  const [salt, stored] = hash.split(':');
  return timingSafeEqual(scryptSync(password, salt, 64), Buffer.from(stored, 'hex'));
}

export class Store {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS records (
        kind TEXT NOT NULL, id TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (kind, id)
      );
      CREATE INDEX IF NOT EXISTS records_scope ON records (kind, scope);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL,
        topic TEXT NOT NULL, data TEXT NOT NULL, time INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_scope ON events (scope, seq);
      CREATE TABLE IF NOT EXISTS drafts (
        room TEXT PRIMARY KEY, state BLOB NOT NULL, revision INTEGER NOT NULL
      );
    `);
    this.getRecord = this.db.prepare('SELECT data FROM records WHERE kind=? AND id=?');
    this.putRecord = this.db.prepare(`
      INSERT INTO records VALUES (?, ?, ?, ?) ON CONFLICT(kind,id)
      DO UPDATE SET scope=excluded.scope, data=excluded.data
    `);
    this.scopedRecords = this.db.prepare('SELECT data FROM records WHERE kind=? AND scope=? ORDER BY rowid');
    this.removeRecord = this.db.prepare('DELETE FROM records WHERE kind=? AND id=?');
    this.appendEvent = this.db.prepare('INSERT INTO events(scope,topic,data,time) VALUES (?, ?, ?, ?)');
    this.readEvents = this.db.prepare(
      'SELECT seq,scope,topic,data,time FROM events WHERE scope IN (?,?) AND seq>? ORDER BY seq LIMIT 100'
    );
    this.latestEvent = this.db.prepare('SELECT coalesce(max(seq),0) AS seq FROM events WHERE scope=?');
    this.getDraft = this.db.prepare('SELECT state,revision FROM drafts WHERE room=?');
    this.putDraft = this.db.prepare(`
      INSERT INTO drafts VALUES (?, ?, 1) ON CONFLICT(room)
      DO UPDATE SET state=excluded.state, revision=drafts.revision+1
    `);
  }

  get(kind, key) {
    const row = this.getRecord.get(kind, key);
    return row ? JSON.parse(row.data) : null;
  }

  list(kind, scope) {
    return this.scopedRecords.all(kind, scope).map(({ data }) => JSON.parse(data));
  }

  put(kind, key, scope, value) {
    this.putRecord.run(kind, key, scope, JSON.stringify(value));
    return value;
  }

  remove(kind, key) {
    this.removeRecord.run(kind, key);
  }

  event(scope, topic, data) {
    this.appendEvent.run(scope, topic, JSON.stringify(data), now());
  }

  events(scope, workspace, after) {
    return this.readEvents.all(scope, workspace, after).map((event) => ({
      ...event, data: JSON.parse(event.data),
    }));
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.db.close();
  }
}
