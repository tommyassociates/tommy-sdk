import { describe, it, expect } from 'vitest';
import { createHostStoreQueue } from '../src/index.js';

const copy = (v) => JSON.parse(JSON.stringify(v));
function device() {
  let revision = 0;
  const rows = new Map();
  const backend = {
    async page() { return { epoch: 1, storeRevision: revision, rows: [...rows].map(([key, value]) => ({ key, value: copy(value) })), nextKey: null }; },
    async snapshot(keys) { return { epoch: 1, storeRevision: revision, rows: keys.filter((k) => rows.has(k)).map((key) => ({ key, value: copy(rows.get(key)) })) }; },
    async commit(snapshot, changes) {
      if (snapshot.storeRevision !== revision) return { ok: false, reason: 'conflict' };
      changes.forEach(({ op, key, value }) => { if (op === 'delete') rows.delete(key); else rows.set(key, copy(value)); });
      revision += 1;
      return { ok: true, storeRevision: revision };
    },
  };
  return { backend, rows };
}
const write = {
  sourceMpId: 'assets', envelope: { activity: 'assets.custody_event' },
  owner: { tenantId: 'team-4' }, bytes: 12, durable: true, subject: 'asset:3',
};
describe('durable equipment writes', () => {
  it('keeps repeated subjects across reload and import while expiring ordinary writes', async () => {
    const { backend } = device();
    const queue = createHostStoreQueue({ backend, now: () => 1 });
    await queue.push(write);
    await queue.push(write);
    await queue.push({ ...write, durable: false, subject: 'asset:4' });
    const restored = createHostStoreQueue({ backend, now: () => 8 * 86400000 });
    await restored.ready();
    expect(restored.expiredOnLoad()).toBe(1);
    expect(restored.all().map((row) => row.subject)).toEqual(['asset:3', 'asset:3']);
    await restored.importRow({ ...write, id: 'older', queuedAt: 1 });
    expect(restored.all()).toHaveLength(3);
  });

  it('isolates ordinary writes and enforces the shared durable byte limit per account without eviction', async () => {
    const { backend } = device();
    const queue = createHostStoreQueue({ backend });
    await queue.push({ ...write, durable: false, bytes: 5 * 1024 * 1024 });
    await queue.push({ ...write, bytes: 20 * 1024 * 1024 });
    await expect(queue.push({ ...write, sourceMpId: 'timeclock' })).rejects.toMatchObject({ name: 'QueueNotKept' });
    await queue.push({ ...write, owner: { tenantId: 'team-5' } });
    expect(queue.all()).toHaveLength(3);
  });
});

it('refuses the next durable write after two thousand entries without displacing any', async () => {
  const { backend, rows } = device();
  for (let seq = 1; seq <= 2000; seq += 1) {
    const id = String(seq);
    rows.set(id, { ...write, id, seq, queuedAt: 1, sourceMpId: seq % 2 ? 'timeclock' : 'assets' });
  }
  const queue = createHostStoreQueue({ backend });
  await expect(queue.push(write)).rejects.toMatchObject({ name: 'QueueNotKept' });
  expect(rows.size).toBe(2000);
  expect(rows.has('1')).toBe(true);
});
