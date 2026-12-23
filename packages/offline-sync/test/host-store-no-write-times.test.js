// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { createHostStorePort } from '../src/host-store/index.js';
import { DATABASES, identity } from './helpers/host-databases.js';

const CLOCK = 1803852000000;
const SELECTOR = { authorityOrigin: 'https://api.example.test', viewerId: '7' };
const authored = (extra = {}) => ({ identity: identity(), storeName: 'sealed', policy: 'authored', schemaVersion: 1,
  cacheFingerprint: null, limits: { maxRows: 100, maxAgeMs: null, maxBytes: null, ...extra } });

describe.each(DATABASES)('an authored store declared without write times (%s)', (_name, create) => {
  const open = (database) => createHostStorePort({ database, backend: database.kind === 'sqlite' ? 'electron_sqlite' : 'indexeddb', now: () => CLOCK });

  it('keeps no clock reading on the store or its rows, through open, write, removal and purge', async () => {
    const database = create();
    try {
      const port = open(database);
      const opened = await port.open(authored({ writeTimes: false }));
      const touched = async () => (await port.inspect({ op: 'stores', selector: SELECTOR })).stores[0].touchedAt;
      expect(await touched()).toBe(0);
      const put = await port.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: opened.storeRevision,
        changes: [{ op: 'put', key: 'a', value: { key: 'a', sealed: 'AAAA' } }, { op: 'put', key: 'b', value: { key: 'b', sealed: 'BBBB' } }] });
      expect(put).toMatchObject({ ok: true });
      const read = await port.read({ handle: opened.handle, expectedEpoch: opened.epoch, keys: ['a'] });
      const listed = await port.inspect({ op: 'rows', selector: SELECTOR, store: (await port.inspect({ op: 'stores', selector: SELECTOR })).stores[0].id });
      expect(listed.rows.map((row) => row.updatedAt)).toEqual([0, 0]);
      expect(await touched()).toBe(0);
      const removed = await port.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: read.storeRevision,
        changes: [{ op: 'delete', key: 'a' }] });
      expect(removed).toMatchObject({ ok: true });
      expect(await touched()).toBe(0);
      const [row] = (await port.inspect({ op: 'stores', selector: SELECTOR })).stores;
      await port.purge({ selector: SELECTOR, store: row.id, force: true });
      expect(await touched()).toBe(0);
      expect(JSON.stringify(await port.inspect({ op: 'stores', selector: SELECTOR }))).not.toContain(String(CLOCK));
    } finally { await database.close(); }
  });

  it('every other store still records when it was written', async () => {
    const database = create();
    try {
      const port = open(database);
      const opened = await port.open(authored());
      await port.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: opened.storeRevision,
        changes: [{ op: 'put', key: 'a', value: { key: 'a' } }] });
      const [store] = (await port.inspect({ op: 'stores', selector: SELECTOR })).stores;
      expect(store.touchedAt).toBe(CLOCK);
      expect((await port.inspect({ op: 'rows', selector: SELECTOR, store: store.id })).rows[0].updatedAt).toBe(CLOCK);
    } finally { await database.close(); }
  });

  it('refuses the declaration on a cache, and any value but false', async () => {
    const database = create();
    try {
      const port = open(database);
      await expect(port.open({ ...authored({ writeTimes: false, maxAgeMs: 1000 }), policy: 'cache', cacheFingerprint: 'fp' })).rejects.toMatchObject({ reason: 'unserializable' });
      await expect(port.open(authored({ writeTimes: true }))).rejects.toMatchObject({ reason: 'unserializable' });
    } finally { await database.close(); }
  });
});
