// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase, createHostStorePort } from '../src/host-store/index.js';
import { identity } from './helpers/host-databases.js';

function nodeDriver() {
  const directory = mkdtempSync(join(tmpdir(), 'host-store-exclusive-'));
  const connection = new DatabaseSync(join(directory, 'store.sqlite'));
  const statements = [];
  return {
    statements,
    driver: {
      async run(sql, args) { statements.push(sql); return connection.prepare(sql).run(...args); },
      async query(sql, args) { statements.push(sql); return connection.prepare(sql).all(...args); },
    },
    dispose() { connection.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}
const openInput = {
  identity: identity({ mpId: 'forms' }), storeName: 'form_drafts', policy: 'authored', schemaVersion: 1,
  cacheFingerprint: null, limits: { maxRows: 100, maxAgeMs: null, maxBytes: null },
};
const put = (id, value) => ({ op: 'put', key: id, value: { id, ...value } });

describe('exclusive SQLite database', () => {
  it('reads without a transaction of its own and answers owner and store rows from memory', async () => {
    const native = nodeDriver();
    try {
      const port = createHostStorePort({ database: createSqliteDatabase({ driver: native.driver, exclusive: true }), backend: 'capacitor_sqlite' });
      const handle = await port.open(openInput);
      await port.commit({ handle: handle.handle, expectedEpoch: handle.epoch, expectedStoreRevision: handle.storeRevision, changes: [put('d1', { title: 'One' })] });
      native.statements.length = 0;
      const answer = await port.read({ handle: handle.handle, expectedEpoch: handle.epoch, keys: ['d1'] });
      expect(answer.rows.map((row) => row.value.title)).toEqual(['One']);
      expect(native.statements.filter((sql) => /^(BEGIN|COMMIT)/.test(sql))).toEqual([]);
      expect(native.statements.filter((sql) => /FROM (owners|stores) WHERE key/.test(sql))).toEqual([]);
    } finally { native.dispose(); }
  });

  it.each([false, true])('batches old row metadata in SQLite commits (exclusive=%s)', async (exclusive) => {
    const native = nodeDriver();
    try {
      const database = createSqliteDatabase({ driver: native.driver, exclusive });
      const port = createHostStorePort({ database, backend: exclusive ? 'capacitor_sqlite' : 'electron_sqlite' });
      const handle = await port.open(openInput);
      const commit = (revision, changes) => port.commit({
        handle: handle.handle, expectedEpoch: handle.epoch, expectedStoreRevision: revision, changes,
      });
      const initial = await commit(handle.storeRevision, Array.from({ length: 100 }, (_, i) => put(`d${i}`, { title: 'Old' })));
      expect(initial.ok).toBe(true);

      native.statements.length = 0;
      const changes = Array.from({ length: 99 }, (_, i) => put(`d${i}`, { title: 'New' }));
      changes.push({ op: 'delete', key: 'd99' });
      const updated = await commit(initial.storeRevision, changes);
      expect(updated.ok).toBe(true);
      expect(native.statements.filter(sql => /^SELECT .* FROM rows WHERE key (?:=|IN)/.test(sql))).toHaveLength(1);
      const result = await port.read({ handle: handle.handle, expectedEpoch: handle.epoch, keys: ['d0', 'd98', 'd99'] });
      expect(result.rows.map(row => [row.key, row.value.title])).toEqual([['d0', 'New'], ['d98', 'New']]);
    } finally { native.dispose(); }
  });

  it('sees each committed write, and nothing of one rolled back', async () => {
    const native = nodeDriver();
    try {
      const database = createSqliteDatabase({ driver: native.driver, exclusive: true });
      const port = createHostStorePort({ database, backend: 'capacitor_sqlite' });
      const handle = await port.open(openInput);
      const first = await port.commit({ handle: handle.handle, expectedEpoch: handle.epoch, expectedStoreRevision: handle.storeRevision, changes: [put('d1', { title: 'One' })] });
      const second = await port.commit({ handle: handle.handle, expectedEpoch: handle.epoch, expectedStoreRevision: first.storeRevision, changes: [put('d1', { title: 'Two' })] });
      expect(second).toMatchObject({ ok: true });
      expect(await port.commit({ handle: handle.handle, expectedEpoch: handle.epoch, expectedStoreRevision: first.storeRevision, changes: [put('d1', { title: 'Stale' })] }))
        .toMatchObject({ ok: false, reason: 'conflict' });
      await expect(database.transaction('readwrite', async (tx) => {
        const store = (await tx.scan('stores', [JSON.parse(JSON.stringify((await tx.scan('owners', [], { limit: 1 }))[0].key))], { limit: 1 }))[0];
        await tx.put('stores', { ...store, revision: store.revision + 50 });
        throw new Error('undo');
      })).rejects.toThrow('undo');
      const read = await port.read({ handle: handle.handle, expectedEpoch: handle.epoch, keys: ['d1'] });
      expect(read.storeRevision).toBe(second.storeRevision);
      expect(read.rows[0].value.title).toBe('Two');
    } finally { native.dispose(); }
  });

  it('holds identical owner/namespace scans until that table commits, and forgets rollback reads', async () => {
    const native = nodeDriver();
    try {
      const database = createSqliteDatabase({ driver: native.driver, exclusive: true });
      await database.transaction('readwrite', tx => tx.put('stores', { key: ['owner', 'namespace'], revision: 1 }));
      const scan = () => database.transaction('readonly', tx => tx.scan('stores', ['owner'], { limit: 1001 }));
      await scan();
      native.statements.length = 0;
      expect((await scan())[0].revision).toBe(1);
      expect(native.statements).toEqual([]);
      await database.transaction('readwrite', tx => tx.put('stores', { key: ['owner', 'namespace'], revision: 2 }));
      expect((await scan())[0].revision).toBe(2);
      await expect(database.transaction('readwrite', async tx => {
        await tx.put('stores', { key: ['owner', 'namespace'], revision: 3 });
        expect((await tx.scan('stores', ['owner'], { limit: 1001 }))[0].revision).toBe(3);
        throw Error('rollback');
      })).rejects.toThrow('rollback');
      expect((await scan())[0].revision).toBe(2);
    } finally { native.dispose(); }
  });

  it('a database shared with other users keeps its transactions and reads every row', async () => {
    const native = nodeDriver();
    try {
      const port = createHostStorePort({ database: createSqliteDatabase({ driver: native.driver }), backend: 'electron_sqlite' });
      const handle = await port.open(openInput);
      native.statements.length = 0;
      await port.read({ handle: handle.handle, expectedEpoch: handle.epoch, keys: ['d1'] });
      expect(native.statements[0]).toBe('BEGIN');
      expect(native.statements.some((sql) => /FROM stores WHERE key/.test(sql))).toBe(true);
    } finally { native.dispose(); }
  });
});
