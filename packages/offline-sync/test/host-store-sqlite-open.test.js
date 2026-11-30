// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase, createHostStorePort } from '../src/host-store/index.js';
import { identity } from './helpers/host-databases.js';

function nodeDriver({ failOpens = 0, openTransaction = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'host-store-open-'));
  const connection = new DatabaseSync(join(directory, 'store.sqlite'));
  if (openTransaction) connection.exec('BEGIN IMMEDIATE');
  let refusals = failOpens;
  const calls = { open: 0, close: 0 };
  return {
    calls,
    driver: {
      async open() {
        calls.open += 1;
        if (refusals > 0) { refusals -= 1; throw new Error('Connection tommy_host_store_v2 already exists'); }
      },
      async run(sql, args) { return connection.prepare(sql).run(...args); },
      async query(sql, args) { return connection.prepare(sql).all(...args); },
      async close() { calls.close += 1; },
    },
    dispose() { connection.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}
const openInput = {
  identity: identity({ mpId: 'forms' }), storeName: 'form_drafts', policy: 'authored', schemaVersion: 1,
  cacheFingerprint: null, limits: { maxRows: 100, maxAgeMs: null, maxBytes: null },
};

describe('SQLite engine connection set-up', () => {
  it('stores scoped postings without repeated row payloads and cleans them through legacy deletes', async () => {
    const native = nodeDriver();
    const database = createSqliteDatabase({ driver: {
      ...native.driver,
      async run(sql, params) {
        if (sql.startsWith('CREATE TRIGGER')) expect(sql).not.toContain(';\n');
        return native.driver.run(sql, params);
      },
    } });
    try {
      const firstAccount = ['owner-41', 'shifts', 0];
      const secondAccount = ['owner-42', 'shifts', 0];
      const ids = ['held-0', 'held-\u{1F31F}', 'held-\uE000'];
      const carryHead = 'carryByPerson:1:end00000000000001';
      await database.transaction('readwrite', async (tx) => {
        for (const scope of [firstAccount, secondAccount]) {
          await tx.put('stores', { key: scope.slice(0, 2) });
          for (const id of ids.toReversed()) {
            await tx.put('rows', { key: [...scope, 'm', id], id });
            await tx.put('rows', { key: [...scope, 'q', `byPerson\u0000s1\u0001n8000000000000000\u0000${id}`], target: id });
            await tx.put('rows', { key: [...scope, 'j', carryHead, `n8000000000000000\u0000${id}`], target: id });
          }
        }
      });
      const count = async (sql) => Number((await native.driver.query(sql, []))[0].count);
      expect(await count("SELECT count(*) AS count FROM rows WHERE kind IN ('q','j')")).toBe(0);
      expect(await count('SELECT count(*) AS count FROM host_scoped_postings')).toBe(12);
      await native.driver.run('DELETE FROM rows WHERE owner = ?', [firstAccount[0]]);
      expect(await count('SELECT count(*) AS count FROM host_scoped_postings')).toBe(6);
      await native.driver.run('DELETE FROM stores WHERE owner = ?', [firstAccount[0]]);
      expect(await count('SELECT count(*) AS count FROM host_scoped_stores')).toBe(1);
      await database.transaction('readonly', async (tx) => {
        const scope = [...secondAccount, 'q'];
        const first = await tx.scan('rows', scope, { limit: 2 });
        expect(first.map(({ target }) => target)).toEqual(ids.slice(0, 2));
        const rest = await tx.scan('rows', scope, { after: first.at(-1).key[4], limit: 2 });
        expect(rest.map(({ target }) => target)).toEqual(ids.slice(2));
        const carry = await tx.scan('rows', [...secondAccount, 'j', carryHead], { limit: 3 });
        expect(carry.map(({ target }) => target)).toEqual(ids);
      });
    } finally { native.dispose(); }
  });

  it('opens again after a refused open instead of failing every later call', async () => {
    const native = nodeDriver({ failOpens: 1 });
    try {
      const database = createSqliteDatabase({ driver: native.driver });
      await expect(database.transaction('readonly', async () => 'first')).rejects.toThrow(/already exists/);
      await expect(database.transaction('readonly', async () => 'second')).resolves.toBe('second');
      expect(native.calls.open).toBe(2);

      const port = createHostStorePort({ database, backend: 'capacitor_sqlite' });
      const handle = await port.open(openInput);
      const written = await port.commit({ handle: handle.handle, expectedEpoch: handle.epoch, expectedStoreRevision: handle.storeRevision,
        changes: [{ op: 'put', key: 'd1', value: { id: 'd1' } }] });
      expect(written).toMatchObject({ ok: true });
    } finally { native.dispose(); }
  });

  it('opens a connection a reloaded page left inside a transaction', async () => {
    const native = nodeDriver({ openTransaction: true });
    try {
      const database = createSqliteDatabase({ driver: native.driver });
      await expect(database.transaction('readwrite', async () => 'written')).resolves.toBe('written');
    } finally { native.dispose(); }
  });

  it('opens once for many transactions, and again after close', async () => {
    const native = nodeDriver();
    try {
      const database = createSqliteDatabase({ driver: native.driver });
      await Promise.all([1, 2, 3].map((n) => database.transaction('readonly', async () => n)));
      expect(native.calls.open).toBe(1);
      await database.close();
      expect(native.calls.close).toBe(1);
      await expect(database.transaction('readonly', async () => 'reopened')).resolves.toBe('reopened');
      expect(native.calls.open).toBe(2);
    } finally { native.dispose(); }
  });
});
