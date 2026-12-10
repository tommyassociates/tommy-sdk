// @vitest-environment node
import { afterAll, describe, it, expect } from 'vitest';
import {
  createHostStorePort, retireHostStorePrincipal, createHostStoreChangeFeed, observeHostStorePort,
  HOST_DATA_MP_ID, collectionName, storeNameValid,
} from '../src/host-store/index.js';
import { MIGRATION_LEASE_MS } from '../src/host-store/port.js';
import { HOST_STORE_FEATURES, validateOpen } from '../src/host-store/protocol.js';
import { DATABASES, identity, createChannelBus } from './helpers/host-databases.js';

const SELECTOR = { authorityOrigin: 'https://api.example.test', viewerId: '7' };
const testDatabases = [];
afterAll(async () => { await Promise.all(testDatabases.map(database => database.close())); });
function openInput({
  storeName = 'chats.rows', policy = 'cache', schemaVersion = 1, indexes, dateIndexes, limits = {}, who = identity(), schemaFingerprint, preserveCacheIndexes,
  carryInIndex, scopedCarryInIndexes, sparseIndexes, lookupIndexes, membershipIndexes,
} = {}) {
  return {
    identity: who, storeName, policy, schemaVersion,
    cacheFingerprint: policy === 'authored' ? null : 'fp-1',
    limits: { maxRows: 1000, maxAgeMs: policy === 'authored' ? null : 86400000, maxBytes: null, ...limits },
    ...(indexes ? { indexes } : {}),
    ...(preserveCacheIndexes ? { preserveCacheIndexes } : {}),
    ...(dateIndexes ? { dateIndexes } : {}),
    ...(carryInIndex ? { carryInIndex } : {}),
    ...(scopedCarryInIndexes ? { scopedCarryInIndexes } : {}),
    ...(sparseIndexes ? { sparseIndexes } : {}),
    ...(lookupIndexes ? { lookupIndexes } : {}),
    ...(membershipIndexes ? { membershipIndexes } : {}),
    ...(schemaFingerprint !== undefined ? { schemaFingerprint } : {}),
  };
}
async function setup(create) {
  let clock = 1000;
  const database = create();
  const port = createHostStorePort({ database, backend: database.kind === 'sqlite' ? 'electron_sqlite' : 'indexeddb', now: () => clock });
  async function open(options) {
    const opened = await port.open(openInput(options));
    let revision = opened.storeRevision;
    return {
      ...opened,
      async put(rows, extra = {}) {
        const result = await port.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: revision,
          changes: rows.map((value) => ({ op: 'put', key: String(value.id), value })), ...extra });
        if (result.ok) revision = result.storeRevision;
        clock += 10;
        return result;
      },
      async remove(keys) {
        const result = await port.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: revision,
          changes: keys.map((key) => ({ op: 'delete', key })) });
        if (result.ok) revision = result.storeRevision;
        return result;
      },
      async all() {
        const page = await port.read({ handle: opened.handle, expectedEpoch: opened.epoch, afterKey: null, limit: 100 });
        return page.rows.map((row) => row.value);
      },
      query: (input) => port.query({ handle: opened.handle, expectedEpoch: opened.epoch, limit: 100, ...input }),
      refresh(result) { revision = result.storeRevision; },
    };
  }
  const stores = async () => (await port.inspect({ op: 'stores', selector: SELECTOR })).stores;
  return { port, open, stores, database, tick: (ms) => { clock += ms; } };
}

describe.each(DATABASES)('host store collections on %s', (_name, create) => {
  it('lists each subject copy of a store with its subject, so Settings can tell view copies apart', async () => {
    const { open, stores, database } = await setup(create);
    testDatabases.push(database);
    const view = (segment) => JSON.stringify(['location-view-v1', 'TeamMember:90', segment]);
    const member = { ...identity({ accountType: 'TeamMember', accountId: '90', tenantId: 'team-3' }), subjectKey: view('member') };
    const manager = { ...member, subjectKey: view('lm:41') };
    await open({ storeName: 'workforce.members', who: member });
    await open({ storeName: 'workforce.members', who: manager });
    await open({ storeName: 'chats.rows' });
    const listed = (await stores()).map(({ label, subjectKey }) => ({ label, subjectKey }));
    expect(listed).toEqual(expect.arrayContaining([
      { label: 'workforce.members', subjectKey: view('member') },
      { label: 'workforce.members', subjectKey: view('lm:41') },
      { label: 'chats.rows', subjectKey: null },
    ]));
  });

  it('maintains nested membership postings when a large assignment changes', async () => {
    const { open, database } = await setup(create);
    testDatabases.push(database);
    const storeName = 'workforce.locations';
    const membershipIndexes = { byManagerTag: ['manager_permission', 'permission_tag_ids'] };
    const location = (id, tags) => ({ id, manager_permission: { permission_tag_ids: tags } });
    const old = await open({ storeName });
    await old.put([location('1', [17, '17', 31]), location('2', ['17']), location('3', [145])]);
    const indexed = await open({ storeName, membershipIndexes });
    const query = (value) => indexed.query({ index: 'byManagerTag', equals: [value] });
    const keys = (answer) => answer.rows.map(({ key }) => key);
    const first = await query('17');
    expect(keys(first)).toEqual(['1', '2']);
    expect(keys(await query(31))).toEqual(['1']);
    old.refresh(first);
    expect((await old.put([location('1', ['31'])])).ok).toBe(true);
    expect(keys(await query(17))).toEqual(['2']);
    expect(keys(await query(31))).toEqual(['1']);

    const overflow = location('4', Array.from({ length: 65 }, (_, index) => index + 50));
    expect((await old.put([overflow])).ok).toBe(true);
    expect(keys(await query(114))).toEqual(['4']);
    expect((await old.remove(['4'])).ok).toBe(true);
    expect(keys(await query('114'))).toEqual([]);
  });

  it('pages exact membership matches across oversized candidates, even through an empty page', async () => {
    const bodyReads = [];
    const { open, database } = await setup(() => {
      const db = create();
      return { ...db, transaction: (mode, work) => db.transaction(mode, (tx) => work({
        ...tx,
        getMany(table, keys) {
          if (table === 'rows' && keys[0]?.[3] === 'b') bodyReads.push(keys.length);
          return typeof tx.getMany === 'function' ? tx.getMany(table, keys) : Promise.all(keys.map((key) => tx.get(table, key)));
        },
      })) };
    });
    testDatabases.push(database);
    const indexed = await open({
      storeName: 'workforce.locations', membershipIndexes: { byManagerTag: ['manager_permission', 'permission_tag_ids'] },
    });
    const location = (id, tags) => ({ id, manager_permission: { permission_tag_ids: tags } });
    const tags = Array.from({ length: 65 }, (_, index) => 1000 + index);
    const overflow = Array.from({ length: 20 }, (_, index) => location(String(3000 + index), index === 17 ? [...tags, '17'] : tags));
    expect((await indexed.put([location('1000', [17]), ...overflow, location('9000', ['17'])])).ok).toBe(true);
    const query = (afterKey) => indexed.query({ index: 'byManagerTag', equals: ['17'], limit: 2, afterKey });
    const first = await query(null);
    expect(first.rows.map(({ key }) => key)).toEqual(['1000']);
    expect(first.nextKey).not.toBeNull();
    const empty = await query(first.nextKey);
    expect(empty.rows).toEqual([]);
    expect(empty.nextKey).not.toBeNull();
    expect(empty.nextKey).not.toBe(first.nextKey);
    const last = await query(empty.nextKey);
    expect(last.rows.map(({ key }) => key)).toEqual(['3017', '9000']);
    expect(last.nextKey).toBeNull();
    expect([empty.storeRevision, last.storeRevision]).toEqual([first.storeRevision, first.storeRevision]);
    expect(bodyReads).toEqual([8, 1, 8, 4, 1]);
  });

  it('builds a compound exact lookup without mixing tenants or ID representations', async () => {
    const { open, database } = await setup(create);
    testDatabases.push(database);
    const storeName = 'invitations.items';
    const lookupIndexes = { byTeamFriend: ['team_id', 'friend_id'] };
    const old = await open({ storeName });
    const foreign = Array.from({ length: 105 }, (_, index) => ({ id: String(100 + index), team_id: 45, friend_id: 502 }));
    const local = { id: '2', team_id: 44, friend_id: '502' };
    expect((await old.put([...foreign, local, { id: '3', team_id: 44, friend_id: null }])).ok).toBe(true);

    const indexed = await open({ storeName, lookupIndexes });
    const query = (range) => indexed.query({ index: 'byTeamFriend', ...range });
    await expect(query({ prefix: ['44'] })).resolves.toEqual({ ok: false, reason: 'unserializable' });
    await expect(query({ equals: ['44', '502'] })).resolves.toEqual({ ok: false, reason: 'index-building' });
    const found = await query({ equals: ['44', 502] });
    expect(found.rows.map(({ value }) => value)).toEqual([local]);
    expect(found.nextKey).toBeNull();
    old.refresh(found);
    expect((await old.put([{ ...local, team_id: '46' }])).ok).toBe(true);
    await expect(query({ equals: [44, 502] })).resolves.toMatchObject({ rows: [], nextKey: null });
    await expect(query({ equals: [46, '502'] })).resolves.toMatchObject({ rows: [{ key: '2' }], nextKey: null });

    const { owner, namespace } = validateOpen(openInput({ storeName }));
    await database.transaction('readwrite', async (tx) => {
      const store = await tx.get('stores', [owner, namespace]);
      const revision = store.revision + 1;
      // A single-field engine advances the store revision and any single-field lookup it maintains.
      const lookupIndexRevision = store.lookupIndexRevision === store.revision ? revision : store.lookupIndexRevision;
      await tx.put('stores', { ...store, revision, ...(lookupIndexRevision === undefined ? {} : { lookupIndexRevision }) });
    });
    await expect(query({ equals: [46, '502'] })).resolves.toEqual({ ok: false, reason: 'index-building' });
  });

  it('builds an exact ID lookup in bounded pages while older declarations keep writing', async () => {
    const bodyReads = [];
    const { open, port, database } = await setup(() => {
      const db = create();
      return { ...db, transaction: (mode, work) => db.transaction(mode, (tx) => work({
        ...tx,
        getMany(table, keys) {
          if (table === 'rows' && keys[0]?.[3] === 'b') bodyReads.push(keys.length);
          return typeof tx.getMany === 'function' ? tx.getMany(table, keys) : Promise.all(keys.map((key) => tx.get(table, key)));
        },
      })) };
    });
    testDatabases.push(database);
    const storeName = 'workforce.members';
    const lookupIndexes = { byUserId: 'user_id' };
    const old = await open({ storeName });
    const members = Array.from({ length: 205 }, (_, i) => ({ id: String(i + 100), user_id: i + 500 }));
    expect((await old.put(members.slice(0, 200))).ok).toBe(true);
    expect((await old.put(members.slice(200))).ok).toBe(true);
    const indexed = await open({ storeName, lookupIndexes });
    const query = (value, options) => indexed.query({ index: 'byUserId', equals: [value], ...options });
    await expect(indexed.query({ index: 'byUserId', prefix: ['70'] })).resolves.toEqual({ ok: false, reason: 'unserializable' });
    await expect(query('704')).resolves.toEqual({ ok: false, reason: 'index-building' });
    expect(bodyReads.splice(0)).toEqual([100]);

    const moved = { id: '100', user_id: '704', _dirty: true };
    expect((await old.put([moved])).ok).toBe(true);
    await expect(query('704')).resolves.toEqual({ ok: false, reason: 'index-building' });
    expect(bodyReads.splice(0)).toEqual([100]);
    const first = await query(704, { limit: 1 });
    expect(bodyReads.splice(0)).toEqual([5, 1]);
    expect(first.rows.map(({ value }) => value)).toEqual([moved]);
    const next = await query('704', { limit: 1, afterKey: first.nextKey });
    expect(next.rows.map(({ value }) => value)).toEqual([members.at(-1)]);
    expect(next.nextKey).toBeNull();

    old.refresh(next);
    expect((await old.remove(['304'])).ok).toBe(true);
    await expect(query('704')).resolves.toMatchObject({ rows: [{ value: moved }], nextKey: null });
    await expect(query('500')).resolves.toMatchObject({ rows: [], nextKey: null });
    const other = await open({ storeName, lookupIndexes, who: identity({ accountId: '99' }) });
    await expect(other.query({ index: 'byUserId', equals: ['704'] })).resolves.toMatchObject({ rows: [] });
    await expect(port.open(openInput({ storeName, lookupIndexes, who: identity({ mpId: 'scheduling' }) })))
      .rejects.toMatchObject({ reason: 'unserializable' });
  });

  it('builds a sparse recurring parent index in bounded batches and reads only members', async () => {
    const bodyReads = [];
    const { open, port, database } = await setup(() => {
      const db = create();
      return { ...db, transaction: (mode, work) => db.transaction(mode, (tx) => work({
        ...tx,
        getMany(table, keys) {
          if (table === 'rows' && keys[0]?.[3] === 'b') bodyReads.push(keys.length);
          return typeof tx.getMany === 'function' ? tx.getMany(table, keys) : Promise.all(keys.map((key) => tx.get(table, key)));
        },
      })) };
    });
    testDatabases.push(database);
    const storeName = 'workforce.shifts';
    const sparseIndexes = { recurringParents: { field: 'repeat', values: ['daily', 'weekly', 'monthly', 'yearly'], emptyField: 'parent_id' } };
    const old = await open({ storeName });
    const ordinary = Array.from({ length: 205 }, (_, i) => ({ id: String(i + 100), repeat: 'none', parent_id: null }));
    const parent = { id: '400', repeat: 'weekly', parent_id: null, start_at: '2020-01-01T08:00:00Z', _dirty: true };
    const child = { ...parent, id: '401', parent_id: '400' };
    expect((await old.put(ordinary.slice(0, 200))).ok).toBe(true);
    expect((await old.put([...ordinary.slice(200), parent, child])).ok).toBe(true);
    await expect(port.open(openInput({ storeName, sparseIndexes, who: identity({ mpId: 'scheduling' }) })))
      .rejects.toMatchObject({ reason: 'unserializable' });
    const indexed = await open({ storeName, sparseIndexes });
    const query = (options) => indexed.query({ index: 'recurringParents', ...options });
    await expect(query({ prefix: [true] })).resolves.toEqual({ ok: false, reason: 'unserializable' });
    await expect(query()).resolves.toEqual({ ok: false, reason: 'index-building' });
    expect(bodyReads.splice(0)).toEqual([100]);
    const moved = { id: '100', repeat: 'daily' };
    expect((await old.put([moved])).ok).toBe(true);
    bodyReads.length = 0;
    await expect(query()).resolves.toEqual({ ok: false, reason: 'index-building' });
    expect(bodyReads.splice(0)).toEqual([100]);
    const first = await query({ limit: 1 });
    expect(first.rows.map(({ value }) => value)).toEqual([moved]);
    const next = await query({ limit: 1, afterKey: first.nextKey });
    expect(next.rows.map(({ value }) => value)).toEqual([parent]);
    expect(next.nextKey).toBeNull();
    old.refresh(next);
    expect((await old.put([{ ...moved, repeat: 'none' }])).ok).toBe(true);
    bodyReads.length = 0;
    await expect(query()).resolves.toMatchObject({ rows: [{ value: parent }], nextKey: null });
    expect(bodyReads).toEqual([1]);
  });

  it('seeks sparse window starts and carry-in without loading assigned or draft shifts', async () => {
    const bodyReads = [];
    const { open, port, database } = await setup(() => {
      const db = create();
      return { ...db, transaction: (mode, work) => db.transaction(mode, (tx) => work({
        ...tx,
        getMany(table, keys) {
          if (table === 'rows' && keys[0]?.[3] === 'b') bodyReads.push(...keys.map((key) => key[4]));
          return typeof tx.getMany === 'function' ? tx.getMany(table, keys) : Promise.all(keys.map((key) => tx.get(table, key)));
        },
      })) };
    });
    testDatabases.push(database);
    const storeName = 'workforce.shifts';
    const start = '2026-11-24T10:00:00Z';
    const end = '2026-11-24T12:00:00Z';
    const openRule = {
      field: 'status', emptyField: 'assignee_id', values: ['published', 'open'],
      window: { start: 'start_at', end: 'end_at', carryIn: 'openCarryIn' },
    };
    const sparseIndexes = { openByStart: openRule };
    const old = await open({ storeName });
    const assigned = Array.from({ length: 205 }, (_, i) => ({
      id: String(100 + i), status: 'published', assignee_id: 12, start_at: start, end_at: end,
    }));
    const openShift = { id: '400', status: 'published', assignee_id: null, start_at: start, end_at: end };
    const carry = { ...openShift, id: '401', start_at: '2026-11-24T09:00:00Z' };
    const draft = { ...openShift, id: '402', status: 'draft' };
    const nextDay = { ...openShift, id: '403', start_at: '2026-11-25T10:00:00Z', end_at: '2026-11-25T12:00:00Z' };
    expect((await old.put(assigned.slice(0, 200))).ok).toBe(true);
    expect((await old.put([...assigned.slice(200), openShift, carry, draft, nextDay])).ok).toBe(true);
    await expect(port.open(openInput({ storeName, sparseIndexes, who: identity({ mpId: 'scheduling' }) })))
      .rejects.toMatchObject({ reason: 'unserializable' });
    await expect(port.open(openInput({ storeName, sparseIndexes, dateIndexes: { openCarryIn: 'end_at' } })))
      .rejects.toMatchObject({ reason: 'unserializable' });
    const indexed = await open({ storeName, sparseIndexes });
    const lower = Date.parse(start);
    const starts = () => indexed.query({ index: 'openByStart', lower, upper: Date.parse(end), limit: 4 });
    const carries = () => indexed.query({ index: 'openCarryIn', lower, limit: 4 });
    for (const read of [starts, carries]) {
      await expect(read()).resolves.toMatchObject({ ok: false, reason: 'index-building' });
      await expect(read()).resolves.toMatchObject({ ok: false, reason: 'index-building' });
      await expect(read()).resolves.toMatchObject({ rows: expect.any(Array) });
    }
    await expect(indexed.query({ index: 'unavailableIndex' })).resolves.toMatchObject({ ok: false });
    bodyReads.length = 0;
    await expect(starts()).resolves.toMatchObject({ rows: [{ value: openShift }], nextKey: null });
    await expect(carries()).resolves.toMatchObject({ rows: [{ value: carry }], nextKey: null });
    expect(bodyReads).toEqual(['400', '401']);

    const current = await carries();
    old.refresh(current);
    expect((await old.put([{ ...openShift, assignee_id: 12 }, { ...carry, status: 'draft' }])).ok).toBe(true);
    await expect(starts()).resolves.toMatchObject({ rows: [], nextKey: null });
    await expect(carries()).resolves.toMatchObject({ rows: [], nextKey: null });
  });

  it('indexes exact carry-in in bounded batches and preserves older declarations and dirty rows', async () => {
    const scans = [];
    const { open, database } = await setup(() => {
      const db = create();
      return { ...db, transaction: (mode, work) => db.transaction(mode, (tx) => work({
        ...tx,
        scan(table, prefix, options) {
          if (table === 'rows') scans.push([prefix[3], prefix.length, options.limit]);
          return tx.scan(table, prefix, options);
        },
      })) };
    });
    testDatabases.push(database);
    const storeName = 'workforce.shifts';
    const old = await open({ storeName });
    const lower = Date.parse('2026-11-23T14:00:00Z');
    const shift = (id, start, end, extra = {}) => ({
      id, start_at: new Date(lower + start).toISOString(), end_at: new Date(lower + end).toISOString(), ...extra,
    });
    const carry = [shift(1, -200, 0, { _dirty: true }), shift(2, -200000000, 1), shift(3, -10, 40)];
    const outside = [shift(4, 0, 1), shift(5, -20, -1), ...Array.from({ length: 106 }, (_, i) => shift(i + 6, 50, 60))];
    expect((await old.put([...carry, ...outside])).ok).toBe(true);
    const indexed = await open({ storeName, carryInIndex: ['start_at', 'end_at'] });
    expect(indexed.migration).toBeUndefined();
    const read = (afterKey) => indexed.query({ index: 'carryIn', lower, limit: 2, afterKey });
    await expect(read()).resolves.toEqual({ ok: false, reason: 'unavailable' });
    const page = await read();
    expect(page.rows).toHaveLength(2);
    expect(page.nextKey).toBeTruthy();
    scans.length = 0;
    const rest = await read(page.nextKey);
    expect(rest.rows).toHaveLength(1);
    expect(rest.nextKey).toBeNull();
    expect([...page.rows, ...rest.rows].map(({ value }) => value).sort((a, b) => a.id - b.id)).toEqual(carry);
    expect(scans.length).toBeGreaterThan(0);
    expect(scans.length).toBeLessThanOrEqual(54);
    expect(scans.every(([kind, depth, limit]) => kind === 'c' && depth === 5 && limit <= 3)).toBe(true);
    await expect(indexed.query({ index: 'carryIn', lower: lower + 1, afterKey: page.nextKey }))
      .resolves.toEqual({ ok: false, reason: 'unserializable' });
    expect((await old.put([shift(2, -200000000, -1)])).ok).toBe(true);
    expect((await old.remove(['3'])).ok).toBe(true);
    await expect(read(page.nextKey)).resolves.toEqual({ ok: false, reason: 'conflict' });
    expect((await read()).rows.map(({ value }) => value)).toEqual([carry[0]]);
    expect((await old.all()).find((value) => value.id === 1)).toEqual(carry[0]);
    await expect(old.query({ index: 'carryIn', lower })).resolves.toEqual({ ok: false, reason: 'unserializable' });
  });

  it('caps carry-in after selecting the subject and binds continuation to the same scope', async () => {
    const { open, database } = await setup(create);
    testDatabases.push(database);
    const storeName = 'workforce.shifts';
    const carryInIndex = ['start_at', 'end_at'];
    const prior = await open({ storeName, carryInIndex });
    const lower = Date.parse('2026-11-23T14:00:00Z');
    const others = Array.from({ length: 28 }, (_, i) => ({
      id: String(i + 100), assignee_id: 9, client_id: 9,
      start_at: new Date(lower - 120).toISOString(), end_at: new Date(lower).toISOString(),
    }));
    const first = { ...others[0], id: '701', assignee_id: 1, client_id: 2, end_at: new Date(lower).toISOString() };
    const second = { ...first, id: '702', assignee_id: '1', client_id: '1' };
    const third = { ...first, id: '703', assignee_id: 2, client_id: 1 };
    const startsNow = { ...first, id: '704', start_at: new Date(lower).toISOString() };
    expect((await prior.put([...others, first, second, third, startsNow])).ok).toBe(true);
    const current = await open({
      storeName, carryInIndex, scopedCarryInIndexes: {
        carryByAssignee: ['assignee_id', ...carryInIndex], carryByClient: ['client_id', ...carryInIndex],
      },
    });
    const read = (extra) => current.query({ index: 'carryByAssignee', prefix: ['1'], lower, limit: 1, ...extra });
    const shared = await prior.query({ index: 'carryIn', lower, limit: 5 });
    expect(shared.rows.map(({ key }) => key)).toEqual(['100', '101', '102', '103', '104']);
    expect(shared.nextKey).toBeTruthy();
    await expect(read({ prefix: ['0'] })).resolves.toEqual({ ok: false, reason: 'unserializable' });
    await expect(read({ upper: lower })).resolves.toEqual({ ok: false, reason: 'unserializable' });
    const page = await read();
    expect(page.rows.map(({ value }) => value)).toEqual([first]);
    expect(page.nextKey).toBeTruthy();
    await expect(read({ prefix: [1], afterKey: page.nextKey })).resolves.toMatchObject({ rows: [{ value: second }], nextKey: null });
    for (const scope of [{ prefix: [2] }, { index: 'carryByClient' }, { lower: lower + 1 }]) {
      await expect(read({ ...scope, afterKey: page.nextKey })).resolves.toEqual({ ok: false, reason: 'unserializable' });
    }
    await expect(read({ index: 'carryByClient', limit: 5 })).resolves.toMatchObject({
      rows: [{ value: second }, { value: third }], nextKey: null,
    });
    expect((await prior.put([{ ...first, assignee_id: 2 }])).ok).toBe(true);
    await expect(read({ afterKey: page.nextKey })).resolves.toEqual({ ok: false, reason: 'conflict' });
    await expect(read()).resolves.toMatchObject({ rows: [{ value: second }], nextKey: null });
    await expect(prior.query({ index: 'carryIn', lower, limit: 5 })).resolves.toMatchObject({ rows: shared.rows });
  });

  it('rebuilds carry-in incrementally when a writer from an older runtime misses its postings', async () => {
    const { open, database } = await setup(create);
    testDatabases.push(database);
    const storeName = 'workforce.shifts';
    const indexed = await open({ storeName, carryInIndex: ['start_at', 'end_at'] });
    const lower = Date.parse('2026-01-14T00:00:00Z');
    const query = () => indexed.query({ index: 'carryIn', lower });
    const original = Array.from({ length: 110 }, (_, index) => ({
      id: index + 1, start_at: '2026-01-13T18:00:00Z', end_at: '2026-01-14T06:00:00Z',
    }));
    expect((await indexed.put(original)).ok).toBe(true);
    expect((await query()).rows).toHaveLength(100);

    await database.transaction('readwrite', async (tx) => {
      const [store] = await tx.scan('stores', [], { limit: 1 });
      // An older runtime updates the canonical body and store revision, but cannot update the new index.
      const body = await tx.get('rows', [...store.key, store.generation, 'b', '1']);
      body.json = JSON.stringify({ ...original[0], end_at: '2026-01-13T20:00:00Z' });
      await tx.put('rows', body);
      store.revision += 1;
      await tx.put('stores', store);
    });
    for (let step = 0; step < 3; step += 1) {
      // eslint-disable-next-line no-await-in-loop
      await expect(query()).resolves.toEqual({ ok: false, reason: 'unavailable' });
    }
    const page = await query();
    const rest = await indexed.query({ index: 'carryIn', lower, afterKey: page.nextKey });
    expect([...page.rows, ...rest.rows].map(({ key }) => key).sort()).toEqual(original.slice(1).map(({ id }) => String(id)).sort());
  });

  it('bounds each date-index activation step and tracks edits behind its cursor', async () => {
    const bodyReads = [];
    const { open, database } = await setup(() => {
      const db = create();
      return { ...db, transaction: (mode, work) => db.transaction(mode, (tx) => work({
        ...tx,
        getMany(table, keys) {
          if (table === 'rows' && keys[0]?.[3] === 'b') bodyReads.push(keys.length);
          return typeof tx.getMany === 'function' ? tx.getMany(table, keys) : Promise.all(keys.map((key) => tx.get(table, key)));
        },
      })) };
    });
    testDatabases.push(database);
    const storeName = 'workforce.shifts';
    const old = await open({ storeName });
    const target = '2026-11-24T00:00:00Z';
    const history = Array.from({ length: 260 }, (_, i) => ({
      id: String(i + 100), start_at: i < 2 ? target : '2026-09-01T00:00:00Z',
      ...(i === 0 ? { _dirty: true } : {}),
    }));
    expect((await old.put(history.slice(0, 200))).ok).toBe(true);
    expect((await old.put(history.slice(200))).ok).toBe(true);
    const indexed = await open({ storeName, dateIndexes: { byStart: 'start_at' } });
    const query = () => indexed.query({ index: 'byStart', lower: Date.parse(target), upper: Date.parse(target), limit: 10 });
    bodyReads.length = 0;
    await expect(query()).resolves.toEqual({ ok: false, reason: 'index-building' });
    expect(bodyReads).toEqual([100]);

    const early = { id: '009', start_at: target };
    expect((await old.put([early, { ...history[1], start_at: '2026-11-25T00:00:00Z' }])).ok).toBe(true);
    bodyReads.length = 0;
    await expect(query()).resolves.toEqual({ ok: false, reason: 'index-building' });
    expect(bodyReads).toEqual([100]);
    const ready = await query();
    expect(ready.rows.map(({ value }) => value)).toEqual([early, history[0]]);
    expect(ready.nextKey).toBeNull();
    expect((await old.all()).find((row) => row.id === '100')).toEqual(history[0]);
  });

  it('adds subject date indexes without interrupting existing date readers or writers', async () => {
    const bodyReads = [];
    const { open, database } = await setup(() => {
      const db = create();
      return { ...db, transaction: (mode, work) => db.transaction(mode, (tx) => work({
        ...tx,
        getMany(table, keys) {
          if (table === 'rows' && keys[0]?.[3] === 'b') bodyReads.push(...keys.map((key) => key[4]));
          return typeof tx.getMany === 'function' ? tx.getMany(table, keys) : Promise.all(keys.map((key) => tx.get(table, key)));
        },
      })) };
    });
    testDatabases.push(database);
    const storeName = 'workforce.shifts';
    const byStart = { byStart: 'start_at' };
    const old = await open({ storeName, dateIndexes: byStart });
    const start = '2026-01-13T10:00:00Z';
    const end = Date.parse('2026-01-13T12:00:00Z');
    const scope = { lower: Date.parse(start), upper: end };
    const rows = Array.from({ length: 210 }, (_, i) => ({
      id: String(i + 100), assignee_id: 12, client_id: 7, start_at: start,
    }));
    const matches = [
      { id: '310', assignee_id: '1', client_id: 7, start_at: '2026-01-13T21:00:00+10:00' },
      { id: '311', assignee_id: 1, client_id: 1, start_at: '2026-01-13T12:00:00Z' },
      { id: '312', assignee_id: 12, client_id: '1', start_at: '2026-01-13T11:45:00Z' },
    ];
    expect((await old.put(rows.slice(0, 200))).ok).toBe(true);
    expect((await old.put([...rows.slice(200), ...matches])).ok).toBe(true);
    const updated = await open({ storeName, dateIndexes: {
      ...byStart, byAssignee: ['assignee_id', 'start_at'], byClient: ['client_id', 'start_at'],
    } });
    const queryOld = () => old.query({ index: 'byStart', ...scope, limit: 2 });
    const queryPerson = (extra) => updated.query({ index: 'byAssignee', prefix: [1], ...scope, limit: 1, ...extra });
    await expect(updated.query({ index: 'byAssignee', ...scope }))
      .resolves.toEqual({ ok: false, reason: 'unserializable' });
    await expect(queryPerson()).resolves.toEqual({ ok: false, reason: 'index-building' });
    await expect(queryOld()).resolves.toMatchObject({ rows: [{ key: '100' }, { key: '101' }] });
    const moved = { ...rows[0], assignee_id: 1 };
    expect((await old.put([moved])).ok).toBe(true);
    await expect(queryPerson()).resolves.toEqual({ ok: false, reason: 'index-building' });
    await expect(queryOld()).resolves.toMatchObject({ rows: [{ key: '100' }, { key: '101' }] });
    const first = await queryPerson();
    expect(first.rows.map(({ value }) => value)).toEqual([moved]);
    const second = await queryPerson({ prefix: ['1'], afterKey: first.nextKey });
    expect(second.rows.map(({ value }) => value)).toEqual([matches[0]]);
    const third = await queryPerson({ afterKey: second.nextKey });
    expect(third.rows.map(({ value }) => value)).toEqual([matches[1]]);
    expect(third.nextKey).toBeNull();
    await expect(updated.query({ index: 'byClient', prefix: [1], ...scope }))
      .resolves.toMatchObject({ rows: [{ key: '312' }, { key: '311' }] });
    await expect(queryOld()).resolves.toMatchObject({ rows: [{ key: '100' }, { key: '101' }] });
    await expect(queryPerson()).resolves.toMatchObject({ rows: [{ key: '100' }] });
    const checkpoint = await queryOld();
    old.refresh(checkpoint);
    expect((await old.put([{ ...matches[0], assignee_id: null }])).ok).toBe(true);
    bodyReads.length = 0;
    await expect(queryPerson({ limit: 10 })).resolves.toMatchObject({ rows: [{ key: '100' }, { key: '311' }] });
    expect(bodyReads).toEqual(['100', '311']);
  });

  it('repairs compound date and carry postings after a legacy writer leaves their revision behind', async () => {
    const { open, database } = await setup(create);
    testDatabases.push(database);
    const storeName = 'workforce.shifts';
    const dateIndexes = { byStart: 'start_at' };
    const carryInIndex = ['start_at', 'end_at'];
    const old = await open({ storeName, dateIndexes, carryInIndex });
    const row = { id: '7', assignee_id: 1, start_at: '2026-01-13T10:00:00Z', end_at: '2026-01-13T12:00:00Z' };
    const moved = { ...row, assignee_id: 2 };
    expect((await old.put([row])).ok).toBe(true);
    const active = await open({
      storeName, dateIndexes: { ...dateIndexes, byPerson: ['assignee_id', 'start_at'] }, carryInIndex,
      scopedCarryInIndexes: { carryByPerson: ['assignee_id', ...carryInIndex] },
    });
    const lower = Date.parse(row.start_at);
    const day = () => old.query({ index: 'byStart', lower });
    const person = (subject) => active.query({ index: 'byPerson', prefix: [subject], lower });
    const carry = (subject) => active.query({ index: 'carryByPerson', prefix: [subject], lower: lower + 1, includeAged: true });
    const sharedCarry = () => old.query({ index: 'carryIn', lower: lower + 1, includeAged: true });
    await expect(person(1)).resolves.toMatchObject({ rows: [{ value: row }] });
    await expect(carry(1)).resolves.toMatchObject({ rows: [{ value: row }] });
    await expect(sharedCarry()).resolves.toMatchObject({ rows: [{ value: row }] });
    await expect(day()).resolves.toMatchObject({ rows: [{ value: row }] });
    await expect(person(1)).resolves.toMatchObject({ rows: [{ value: row }] });
    await database.transaction('readwrite', async (tx) => {
      const [store] = await tx.scan('stores', [], { limit: 1 });
      const body = await tx.get('rows', [...store.key, store.generation, 'b', row.id]);
      body.json = JSON.stringify(moved);
      store.revision += 1;
      store.dateIndexRevision = store.revision;
      store.carryInIndex.revision = store.revision;
      await tx.put('rows', body);
      await tx.put('stores', store);
    });
    await expect(day()).resolves.toMatchObject({ rows: [{ value: moved }] });
    await expect(person(1)).resolves.toEqual({ ok: false, reason: 'index-building' });
    await expect(day()).resolves.toMatchObject({ rows: [{ value: moved }] });
    await expect(person(1)).resolves.toMatchObject({ rows: [] });
    await expect(person(2)).resolves.toMatchObject({ rows: [{ value: moved }] });
    await expect(sharedCarry()).resolves.toMatchObject({ rows: [{ value: moved }] });
    await expect(carry(1)).resolves.toMatchObject({ rows: [] });
    await expect(carry(2)).resolves.toMatchObject({ rows: [{ value: moved }] });
  });

  it('bounds an index read to the requested page and its continuation witness', async () => {
    const scans = [];
    const { open, database } = await setup(() => {
      const db = create();
      return { ...db, transaction: (mode, work) => db.transaction(mode, tx => work({
        ...tx,
        async scan(table, prefix, options) {
          const rows = await tx.scan(table, prefix, options);
          if (table === 'rows' && prefix[3] === 'x') scans.push(rows.length);
          return rows;
        },
      })) };
    });
    const store = await open({ storeName: 'workforce.members', indexes: { byUserId: 'user_id' } });
    testDatabases.push(database);
    await store.put(Array.from({ length: 90 }, (_, id) => ({ id, user_id: Math.floor(id / 2) })));
    const find = afterKey => store.query({ index: 'byUserId', equals: [1], limit: 1, ...(afterKey && { afterKey }) });
    const first = await find();
    expect(first.rows.map(row => row.value.id)).toEqual([2]);
    expect(first.nextKey).toBeTruthy();
    const second = await find(first.nextKey);
    expect(second.rows.map(row => row.value.id)).toEqual([3]);
    expect(second.nextKey).toBeNull();
    expect(Math.max(...scans)).toBeLessThanOrEqual(2);
  });

  it('proves whole-read bounds only while committed counts cover visible rows', async () => {
    const { port, open, tick } = await setup(create);
    const store = await open({ limits: { maxAgeMs: 100, evict: 'lru' } });
    await store.put([{ id: 1 }, { id: 2, _dirty: true }]);
    const request = { handle: store.handle, expectedEpoch: store.epoch, afterKey: null, limit: 100 };
    const wholeReadLimits = { rows: 1, bytes: 1024 };
    await expect(port.read({ ...request, wholeReadLimits })).resolves.toMatchObject({
      wholeReadRefusal: true, expiresAt: 1100, rows: [],
    });
    await expect(port.read({ ...request, wholeReadLimits: { rows: 3, bytes: 1 } })).resolves.toMatchObject({
      wholeReadRefusal: true, expiresAt: 1100, rows: [],
    });
    tick(100);
    const visible = await port.read({ ...request, wholeReadLimits });
    expect(visible.wholeReadRefusal).toBeUndefined();
    expect(visible.rows.map((row) => row.key)).toEqual(['2']);
    await expect(port.read({ ...request, wholeReadLimits, includeAged: true })).resolves.toMatchObject({
      wholeReadRefusal: true, expiresAt: null, rows: [],
    });
    const normal = await port.read(request);
    expect(normal.rows.map((row) => row.key)).toEqual(['2']);
  });

  it('adds a date index in place and keeps the same cache readable through an older declaration', async () => {
    const { port, open, stores } = await setup(create);
    const storeName = 'workforce.shifts';
    const original = await open({ storeName });
    const rows = [
      { id: 1, start_at: '2026-01-14T00:30:00+10:00' },
      { id: 2, start_at: '2026-01-13T15:30:00Z', _dirty: true },
      { id: 3, start_at: '2026-01-14T14:00:00Z' },
    ];
    await original.put(rows);
    const dates = await open({ storeName, dateIndexes: { byStart: 'start_at' } });
    expect(dates.migration).toBeUndefined();
    const lower = Date.parse('2026-01-13T00:00:00Z');
    const upper = Date.parse('2026-01-14T00:00:00Z') - 1;
    const findDay = () => dates.query({ index: 'byStart', lower, upper, includeAged: true });
    await expect(dates.query({ index: 'byStart', lower: 'wrong type' })).resolves.toMatchObject({ ok: false, reason: 'unserializable' });
    const beforeBuild = await port.read({ handle: dates.handle, expectedEpoch: dates.epoch, keys: [] });
    expect(beforeBuild.storeRevision).toBe(dates.storeRevision);
    const before = await findDay();
    expect(before.rows.map((row) => row.value)).toEqual(rows.slice(0, 2));
    expect(await dates.all()).toEqual(rows);
    expect(await original.all()).toEqual(rows);
    const old = await open({ storeName });
    expect(await old.all()).toEqual(rows);
    const moved = { ...rows[0], start_at: '2026-01-15T00:00:00Z' };
    await old.put([moved]);
    expect((await findDay()).rows.map((row) => row.value)).toEqual([rows[1]]);
    expect((await stores()).find((row) => row.label === storeName)).toMatchObject({ rowCount: 3, dirtyCount: 1 });
    await expect(port.open(openInput({ storeName, dateIndexes: { byStart: 'start_at' }, policy: 'authored' })))
      .rejects.toMatchObject({ reason: 'unserializable' });
  });

  it('adds an opted-in cache index without dropping rows, even after an older declaration opens it', async () => {
    const { open, stores, database } = await setup(create);
    const storeName = 'workforce.leave_requests';
    const before = await open({ storeName });
    const rows = [
      { id: 1, user_id: 31 },
      { id: 2, user_id: 32 },
      { id: 3, user_id: 31, _dirty: true },
      { id: 4, label: 'No user yet' },
    ];
    expect((await before.put(rows)).ok).toBe(true);
    const indexed = await open({ storeName, indexes: { byMember: 'user_id' }, preserveCacheIndexes: true });
    expect(indexed.migration).toBeUndefined();
    expect(await indexed.all()).toEqual(rows);
    const cache = await database.transaction('readonly', async (tx) => {
      const [stored] = await tx.scan('stores', [], { limit: 1 });
      return stored;
    });
    expect(cache.indexes).toEqual({});
    expect(cache.preservedIndexes).toEqual({ byMember: ['user_id'] });
    await expect(open({ storeName, indexes: { byMember: 'id' }, preserveCacheIndexes: true }))
      .rejects.toMatchObject({ reason: 'unavailable' });
    expect(await indexed.all()).toEqual(rows);
    const member = (value) => indexed.query({ index: 'byMember', equals: [value] }).then(page => page.rows.map(row => row.value.id));
    expect(await member(31)).toEqual([1, 3]);
    const older = await open({ storeName });
    expect(await older.all()).toEqual(rows);
    expect((await older.put([{ ...rows[0], user_id: 32 }])).ok).toBe(true);
    expect(await member(31)).toEqual([3]);
    expect(await member(32)).toEqual([1, 2]);
    expect((await older.remove(['2'])).ok).toBe(true);
    expect(await member(32)).toEqual([1]);
    expect((await stores()).find(row => row.label === storeName)).toMatchObject({ rowCount: 3, dirtyCount: 1 });
  });

  it('keeps an indexed cache initially created by the opted-in declaration when an older client opens it', async () => {
    const { open } = await setup(create);
    const storeName = 'workforce.leave_requests';
    const indexed = await open({ storeName, indexes: { byMember: 'user_id' }, preserveCacheIndexes: true });
    const row = { id: 1, user_id: 31 };
    expect((await indexed.put([row])).ok).toBe(true);
    const older = await open({ storeName });
    expect(await older.all()).toEqual([row]);
    expect((await indexed.query({ index: 'byMember', equals: [31] })).rows.map(item => item.value)).toEqual([row]);
  });

  it('reuses an identical date entry and still moves or deletes it when the row changes', async () => {
    const dateOps = [];
    const { open, database } = await setup(() => {
      const db = create();
      return {
        ...db,
        transaction: (mode, work) => db.transaction(mode, (tx) => work({
          ...tx,
          put(table, row) {
            if (table === 'rows' && row.key[3] === 'd') dateOps.push('put');
            return tx.put(table, row);
          },
          delete(table, key) {
            if (table === 'rows' && key[3] === 'd') dateOps.push('delete');
            return tx.delete(table, key);
          },
        })),
      };
    });
    testDatabases.push(database);
    const store = await open({ storeName: 'workforce.shifts', dateIndexes: { byStart: 'start_at' } });
    const shift = { id: 1, start_at: '2026-01-14T00:30:00+10:00' };
    const day = (date) => store.query({
      index: 'byStart', lower: Date.parse(date), upper: Date.parse(date) + 86_400_000 - 1,
    });
    expect((await store.put([shift])).ok).toBe(true);
    const built = await day('2026-01-13');
    expect(built.rows.map(row => row.value)).toEqual([shift]);
    store.refresh(built);

    dateOps.length = 0;
    const withFindings = { ...shift, start_at: '2026-01-13T14:30:00Z', pay_rule_findings: [{ code: 'review' }] };
    expect((await store.put([withFindings])).ok).toBe(true);
    expect(dateOps).toEqual([]);
    expect((await day('2026-01-13')).rows.map(row => row.value)).toEqual([withFindings]);

    const moved = { ...withFindings, start_at: '2026-01-15T00:30:00Z' };
    expect((await store.put([moved])).ok).toBe(true);
    expect(dateOps).toEqual(['delete', 'put']);
    expect((await day('2026-01-13')).rows).toEqual([]);
    expect((await day('2026-01-15')).rows.map(row => row.value)).toEqual([moved]);

    dateOps.length = 0;
    expect((await store.remove(['1'])).ok).toBe(true);
    expect(dateOps).toEqual(['delete']);
    expect((await day('2026-01-15')).rows).toEqual([]);
  });

  it('names host collections <domain>.<collection> beside MP stores on the same owner', async () => {
    const { port, open, stores } = await setup(create);
    expect(collectionName('chats', 'rows')).toBe('chats.rows');
    expect(['mp.x', 'Chats.rows', 'a.b.c', 'chats.'].map(storeNameValid)).toEqual([false, false, false, false]);
    await expect(port.open(openInput({ storeName: 'mp.scheduling' }))).rejects.toMatchObject({ reason: 'unserializable' });
    const rows = await open({ storeName: 'chats.rows' });
    const drafts = await open({ storeName: 'drafts', policy: 'authored', who: identity({ mpId: 'forms', tenantId: 'team-4' }) });
    await rows.put([{ id: 1, title: 'Row' }]);
    await drafts.put([{ id: 1, body: 'Draft', _dirty: true }]);
    expect(await rows.all()).toEqual([{ id: 1, title: 'Row' }]);
    expect(await drafts.all()).toEqual([{ id: 1, body: 'Draft', _dirty: true }]);
    const listed = await stores();
    expect(listed.map((row) => [row.label, row.domain, row.policy, row.rowCount, row.dirtyCount])).toEqual([
      ['chats.rows', 'chats', 'cache', 1, 0],
      ['mp.forms.drafts', 'mp.forms', 'authored', 1, 1],
    ]);
    expect(HOST_DATA_MP_ID).toBe('platform-data');
  });

  it('isolates principals and accounts', async () => {
    const { port, open } = await setup(create);
    const mine = await open();
    const team = await open({ who: identity({ accountType: 'Team', accountId: '44', tenantId: 'team-44' }) });
    const other = await open({ who: identity({ viewerId: '8', accountId: '8', tenantId: 'user-8' }) });
    await mine.put([{ id: 1, who: 'mine' }]);
    await team.put([{ id: 1, who: 'team' }]);
    await other.put([{ id: 1, who: 'other' }]);
    expect(await mine.all()).toEqual([{ id: 1, who: 'mine' }]);
    expect(await team.all()).toEqual([{ id: 1, who: 'team' }]);
    const seen = (await port.inspect({ op: 'stores', selector: SELECTOR })).stores;
    expect(seen.map((row) => [row.accountType, row.accountId])).toEqual([['Team', '44'], ['User', '7']]);
    const theirs = (await port.inspect({ op: 'stores', selector: { ...SELECTOR, viewerId: '8' } })).stores;
    await expect(port.inspect({ op: 'rows', selector: SELECTOR, store: theirs[0].id })).resolves.toMatchObject({ ok: false, reason: 'retired' });
  });

  it('queries secondary indexes in value order and keeps them in step with writes', async () => {
    const { open } = await setup(create);
    const messages = await open({ storeName: 'chats.messages', indexes: { bySequence: ['chat_id', 'seq'], byChat: 'chat_id' } });
    await messages.put([
      { id: 'a', chat_id: 7, seq: 10 }, { id: 'b', chat_id: 7, seq: 2 }, { id: 'c', chat_id: 12, seq: 1 },
      { id: 'd', chat_id: 7, seq: 30 }, { id: 'e', chat_id: 1, seq: 5 },
    ]);
    const ids = (result) => result.rows.map((row) => row.key);
    expect(ids(await messages.query({ index: 'byChat', equals: [7] }))).toEqual(['a', 'b', 'd']);
    expect(ids(await messages.query({ index: 'bySequence', prefix: [7] }))).toEqual(['b', 'a', 'd']);
    expect(ids(await messages.query({ index: 'bySequence', prefix: [7], lower: 5, upper: 30 }))).toEqual(['a', 'd']);
    expect(ids(await messages.query({ index: 'bySequence', prefix: [7], upper: 10 }))).toEqual(['b', 'a']);
    expect(ids(await messages.query({ index: 'byChat', lower: 7 }))).toEqual(['a', 'b', 'd', 'c']);
    const first = await messages.query({ index: 'bySequence', prefix: [7], limit: 2 });
    expect(ids(first)).toEqual(['b', 'a']);
    expect(ids(await messages.query({ index: 'bySequence', prefix: [7], limit: 2, afterKey: first.nextKey }))).toEqual(['d']);
    await messages.put([{ id: 'a', chat_id: 12, seq: 3 }]);
    await messages.remove(['d']);
    expect(ids(await messages.query({ index: 'byChat', equals: [7] }))).toEqual(['b']);
    expect(ids(await messages.query({ index: 'bySequence', prefix: [12] }))).toEqual(['c', 'a']);
    await expect(messages.query({ index: 'missing', equals: [1] })).resolves.toMatchObject({ ok: false });
  });

  it('starts a cache empty at a new schema version and migrates authored rows copy-on-write', async () => {
    const { port, open, tick } = await setup(create);
    const cache = await open({ storeName: 'chats.rows' });
    await cache.put([{ id: 1, v: 1 }]);
    const upgraded = await open({ storeName: 'chats.rows', schemaVersion: 2 });
    expect(await upgraded.all()).toEqual([]);
    await expect(port.open(openInput({ storeName: 'chats.rows', schemaVersion: 1 }))).rejects.toMatchObject({ reason: 'unavailable' });

    const v1 = await open({ storeName: 'outbox', policy: 'authored' });
    await v1.put([{ id: 1, text: 'one', _dirty: true }, { id: 2, text: 'two', _dirty: true }]);
    const v2 = await open({ storeName: 'outbox', policy: 'authored', schemaVersion: 2, indexes: { byBody: 'body' } });
    expect(v2.migration).toEqual({ from: 1, to: 2 });
    expect((await v2.all()).map((row) => row.text)).toEqual(['one', 'two']);
    await expect(v2.put([{ id: 3, body: 'x' }])).resolves.toMatchObject({ ok: false, reason: 'unavailable' });
    const step = (phase, extra = {}) => port.migration({ handle: v2.handle, expectedEpoch: v2.epoch, phase, ...extra });
    await step('begin');
    await step('write', { changes: [{ op: 'put', key: '1', value: { id: 1, body: 'one', _dirty: true } }] });
    const again = await open({ storeName: 'outbox', policy: 'authored', schemaVersion: 2, indexes: { byBody: 'body' } });
    const restart = (phase, extra = {}) => port.migration({ handle: again.handle, expectedEpoch: again.epoch, phase, ...extra });
    expect((await again.all()).map((row) => row.text)).toEqual(['one', 'two']);
    await expect(restart('begin')).resolves.toMatchObject({ ok: false, reason: 'busy' });
    tick(MIGRATION_LEASE_MS + 1);
    await expect(restart('begin')).resolves.toMatchObject({ ok: true });
    await restart('write', { changes: (await again.all()).map((row) => ({ op: 'put', key: String(row.id), value: { id: row.id, body: row.text, _dirty: true } })) });
    await expect(restart('complete')).resolves.toMatchObject({ ok: true });
    expect(await again.all()).toEqual([{ id: 1, body: 'one', _dirty: true }, { id: 2, body: 'two', _dirty: true }]);
    expect((await again.query({ index: 'byBody', equals: ['two'] })).rows.map((row) => row.key)).toEqual(['2']);
    const listed = (await port.inspect({ op: 'stores', selector: SELECTOR })).stores.find((row) => row.label === 'mp.platform-data.outbox' || row.label === 'outbox');
    expect(listed).toMatchObject({ schemaVersion: 2, rowCount: 2, dirtyCount: 2, migrating: false });
    await expect(v2.put([{ id: 9, body: 'late' }])).resolves.toMatchObject({ ok: false });
  });

  it('rebuilds a store whose declared schema changed, carrying authored and unsent rows through the caller', async () => {
    const { port, open } = await setup(create);
    const migrate = async (opened, transform) => {
      const step = (phase, extra = {}) => port.migration({ handle: opened.handle, expectedEpoch: opened.epoch, phase, ...extra });
      await step('begin');
      const changes = (await opened.all()).map((row) => transform(row)).filter(Boolean)
        .map((value) => ({ op: 'put', key: String(value.id), value }));
      if (changes.length) await step('write', { changes });
      return step('complete');
    };
    const drafts = await open({ storeName: 'drafts', policy: 'authored', schemaFingerprint: 'schema-a' });
    await drafts.put([{ id: 1, title: 'Kept', _dirty: true }]);
    const reshaped = await open({ storeName: 'drafts', policy: 'authored', schemaFingerprint: 'schema-b', indexes: { byTitle: 'title' } });
    expect(reshaped.migration).toEqual({ from: 1, to: 1, fromFingerprint: 'schema-a' });
    await expect(migrate(reshaped, (row) => row)).resolves.toMatchObject({ ok: true });
    const settled = await open({ storeName: 'drafts', policy: 'authored', schemaFingerprint: 'schema-b', indexes: { byTitle: 'title' } });
    expect(settled.migration).toBeFalsy();
    expect((await settled.query({ index: 'byTitle', equals: ['Kept'] })).rows.map((row) => row.key)).toEqual(['1']);
    const clean = await open({ storeName: 'shifts', schemaFingerprint: 'schema-a' });
    await clean.put([{ id: 1 }]);
    const cleanNext = await open({ storeName: 'shifts', schemaFingerprint: 'schema-b' });
    expect(cleanNext.migration).toBeFalsy();
    expect(await cleanNext.all()).toEqual([]);
    const cached = await open({ storeName: 'orders', schemaFingerprint: 'schema-a' });
    await cached.put([{ id: 1, v: 'server' }, { id: 2, v: 'unsent', _dirty: true }]);
    const cachedNext = await open({ storeName: 'orders', schemaFingerprint: 'schema-b' });
    expect(cachedNext.migration).toEqual({ from: 1, to: 1, fromFingerprint: 'schema-a' });
    await migrate(cachedNext, (row) => (row._dirty ? row : null));
    const after = await open({ storeName: 'orders', schemaFingerprint: 'schema-b' });
    expect(after.migration).toBeFalsy();
    expect(await after.all()).toEqual([{ id: 2, v: 'unsent', _dirty: true }]);
  });

  it('adopts a schema fingerprint on a store opened before it had one, with no rebuild', async () => {
    const { open } = await setup(create);
    const before = await open({ storeName: 'drafts', policy: 'authored' });
    await before.put([{ id: 1, _dirty: true }]);
    const adopted = await open({ storeName: 'drafts', policy: 'authored', schemaFingerprint: 'schema-a' });
    expect(adopted.migration).toBeFalsy();
    expect(await adopted.all()).toEqual([{ id: 1, _dirty: true }]);
    const changed = await open({ storeName: 'drafts', policy: 'authored', schemaFingerprint: 'schema-b' });
    expect(changed.migration).toEqual({ from: 1, to: 1, fromFingerprint: 'schema-a' });
  });

  it('lets one of two openers rebuild a store at a time, and loses no authored row when they interleave', async () => {
    let clock = 1000;
    const database = create();
    const kind = database.kind === 'sqlite' ? 'electron_sqlite' : 'indexeddb';
    const tabA = createHostStorePort({ database, backend: kind, now: () => clock });
    const tabB = createHostStorePort({ database, backend: kind, now: () => clock });
    const input = (schemaFingerprint) => openInput({ storeName: 'drafts', policy: 'authored', schemaFingerprint });
    const seeded = await tabA.open(input('schema-a'));
    const drafts = Array.from({ length: 250 }, (_, index) => ({ id: index + 1, title: `Draft ${index + 1}`, _dirty: true }));
    let revision = seeded.storeRevision;
    for (let start = 0; start < drafts.length; start += 100) {
      // eslint-disable-next-line no-await-in-loop
      const result = await tabA.commit({ handle: seeded.handle, expectedEpoch: seeded.epoch, expectedStoreRevision: revision,
        changes: drafts.slice(start, start + 100).map((value) => ({ op: 'put', key: String(value.id), value })) });
      revision = result.storeRevision;
    }
    const a = await tabA.open(input('schema-b'));
    const b = await tabB.open(input('schema-b'));
    expect([a.migration, b.migration]).toEqual([{ from: 1, to: 1, fromFingerprint: 'schema-a' }, { from: 1, to: 1, fromFingerprint: 'schema-a' }]);
    const stepA = (phase, extra = {}) => tabA.migration({ handle: a.handle, expectedEpoch: a.epoch, phase, ...extra });
    const stepB = (phase, extra = {}) => tabB.migration({ handle: b.handle, expectedEpoch: b.epoch, phase, ...extra });
    const pageOf = async (port, handle, afterKey) => port.read({ handle: handle.handle, expectedEpoch: handle.epoch, afterKey, limit: 100 });
    await expect(stepA('begin')).resolves.toMatchObject({ ok: true });
    await expect(stepB('begin')).resolves.toMatchObject({ ok: false, reason: 'busy' });
    let afterKey = null;
    do {
      // eslint-disable-next-line no-await-in-loop
      const page = await pageOf(tabA, a, afterKey);
      // eslint-disable-next-line no-await-in-loop
      await expect(stepB('begin')).resolves.toMatchObject({ ok: false, reason: 'busy' });
      // eslint-disable-next-line no-await-in-loop
      await expect(stepB('write', { changes: [{ op: 'put', key: '1', value: { id: 1, title: 'B' } }] })).resolves.toMatchObject({ ok: false, reason: 'conflict' });
      clock += MIGRATION_LEASE_MS - 1;
      // eslint-disable-next-line no-await-in-loop
      await stepA('write', { changes: page.rows.map((row) => ({ op: 'put', key: row.key, value: row.value })) });
      afterKey = page.nextKey;
    } while (afterKey !== null);
    await expect(stepB('complete')).resolves.toMatchObject({ ok: false, reason: 'conflict' });
    await expect(stepA('complete')).resolves.toMatchObject({ ok: true });
    const reopened = await tabB.open(input('schema-b'));
    expect(reopened.migration).toBeFalsy();
    const kept = [];
    afterKey = null;
    do {
      // eslint-disable-next-line no-await-in-loop
      const page = await pageOf(tabB, reopened, afterKey);
      kept.push(...page.rows);
      afterKey = page.nextKey;
    } while (afterKey !== null);
    expect(kept).toHaveLength(250);
  });

  it('restarts a rebuild whose opener stopped renewing its lease, and refuses that opener afterwards', async () => {
    let clock = 1000;
    const database = create();
    const kind = database.kind === 'sqlite' ? 'electron_sqlite' : 'indexeddb';
    const tabA = createHostStorePort({ database, backend: kind, now: () => clock });
    const tabB = createHostStorePort({ database, backend: kind, now: () => clock });
    const input = (schemaFingerprint) => openInput({ storeName: 'drafts', policy: 'authored', schemaFingerprint });
    const seeded = await tabA.open(input('schema-a'));
    await tabA.commit({ handle: seeded.handle, expectedEpoch: seeded.epoch, expectedStoreRevision: seeded.storeRevision,
      changes: [1, 2, 3].map((id) => ({ op: 'put', key: String(id), value: { id, _dirty: true } })) });
    const a = await tabA.open(input('schema-b'));
    const b = await tabB.open(input('schema-b'));
    const stepA = (phase, extra = {}) => tabA.migration({ handle: a.handle, expectedEpoch: a.epoch, phase, ...extra });
    const stepB = (phase, extra = {}) => tabB.migration({ handle: b.handle, expectedEpoch: b.epoch, phase, ...extra });
    await stepA('begin');
    await stepA('write', { changes: [{ op: 'put', key: '1', value: { id: 1, _dirty: true } }] });
    clock += MIGRATION_LEASE_MS + 1;
    await expect(stepB('begin')).resolves.toMatchObject({ ok: true });
    const page = await tabB.read({ handle: b.handle, expectedEpoch: b.epoch, afterKey: null, limit: 100 });
    await stepB('write', { changes: page.rows.map((row) => ({ op: 'put', key: row.key, value: row.value })) });
    await expect(stepA('write', { changes: [{ op: 'put', key: '9', value: { id: 9 } }] })).resolves.toMatchObject({ ok: false, reason: 'conflict' });
    await expect(stepA('complete')).resolves.toMatchObject({ ok: false, reason: 'conflict' });
    await expect(stepA('abort')).resolves.toMatchObject({ ok: false, reason: 'conflict' });
    await expect(stepB('complete')).resolves.toMatchObject({ ok: true });
    const after = await tabB.open(input('schema-b'));
    const rows = await tabB.read({ handle: after.handle, expectedEpoch: after.epoch, afterKey: null, limit: 100 });
    expect(rows.rows.map((row) => row.key)).toEqual(['1', '2', '3']);
  });

  it('tells the caller when a cache\'s grant changed, apart from a change of its schema', async () => {
    const { port } = await setup(create);
    const cacheInput = (cacheFingerprint, schemaFingerprint) => ({ ...openInput({ storeName: 'orders', schemaFingerprint }), cacheFingerprint });
    const seed = async (input) => {
      const opened = await port.open(input);
      await port.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: opened.storeRevision,
        changes: [{ op: 'put', key: '1', value: { id: 1, _dirty: true } }] });
      return opened;
    };
    const finish = async (opened) => {
      const step = (phase) => port.migration({ handle: opened.handle, expectedEpoch: opened.epoch, phase });
      await step('begin');
      return step('complete');
    };
    await seed(cacheInput('grant-a', 'schema-a'));
    const grant = await port.open(cacheInput('grant-b', 'schema-a'));
    expect(grant.migration).toEqual({ from: 1, to: 1, fromFingerprint: 'schema-a', cacheFingerprintChanged: true, fromCacheFingerprint: 'grant-a' });
    await finish(grant);
    await seed(cacheInput('grant-b', 'schema-a'));
    const schema = await port.open(cacheInput('grant-b', 'schema-b'));
    expect(schema.migration).toEqual({ from: 1, to: 1, fromFingerprint: 'schema-a' });
    await finish(schema);
    await seed(cacheInput('grant-b', 'schema-b'));
    const both = await port.open(cacheInput('grant-c', 'schema-c'));
    expect(both.migration).toMatchObject({ cacheFingerprintChanged: true, fromCacheFingerprint: 'grant-b', fromFingerprint: 'schema-b' });
  });

  it('takes a fingerprinted store back to an older version: a cache starts empty, authored rows go through the caller', async () => {
    const { port, open } = await setup(create);
    const cache = await open({ storeName: 'shifts', schemaVersion: 2, schemaFingerprint: 'v2' });
    await cache.put([{ id: 1 }]);
    const older = await open({ storeName: 'shifts', schemaVersion: 1, schemaFingerprint: 'v1' });
    expect(older.migration).toBeFalsy();
    expect(await older.all()).toEqual([]);
    const drafts = await open({ storeName: 'drafts', policy: 'authored', schemaVersion: 2, schemaFingerprint: 'v2' });
    await drafts.put([{ id: 1, _dirty: true }]);
    const rolledBack = await open({ storeName: 'drafts', policy: 'authored', schemaVersion: 1, schemaFingerprint: 'v1' });
    expect(rolledBack.migration).toEqual({ from: 2, to: 1, fromFingerprint: 'v2' });
    await expect(port.open(openInput({ storeName: 'drafts', policy: 'authored', schemaVersion: 1 }))).rejects.toMatchObject({ reason: 'unavailable' });
  });

  it('evicts least recently written cache rows but never dirty rows, and refuses eviction on authored stores', async () => {
    const { port, open } = await setup(create);
    await expect(port.open(openInput({ storeName: 'outbox', policy: 'authored', limits: { evict: 'lru' } }))).rejects.toMatchObject({ reason: 'unserializable' });
    const rows = await open({ limits: { maxRows: 3, evict: 'lru' } });
    await rows.put([{ id: 1 }]);
    await rows.put([{ id: 2, _dirty: true }]);
    await rows.put([{ id: 3 }]);
    const result = await rows.put([{ id: 4 }, { id: 5 }]);
    expect(result.ok).toBe(true);
    expect(result.evicted.map((row) => row.key).sort()).toEqual(['1', '3']);
    expect((await rows.all()).map((row) => row.id)).toEqual([2, 4, 5]);
    const dirty = await open({ storeName: 'chats.drafts', limits: { maxRows: 1, evict: 'lru' } });
    await dirty.put([{ id: 1, _dirty: true }]);
    await expect(dirty.put([{ id: 2 }])).resolves.toMatchObject({ ok: false, reason: 'row-capacity' });
  });

  it('shares a byte budget across a domain and evicts the oldest rows across its collections', async () => {
    const { open, stores } = await setup(create);
    const limits = { evict: 'lru', domainMaxBytes: 400 };
    const threads = await open({ storeName: 'chats.threads', limits });
    const messages = await open({ storeName: 'chats.messages', limits });
    const outbox = await open({ storeName: 'outbox', policy: 'authored' });
    await outbox.put([{ id: 1, body: 'x'.repeat(300), _dirty: true }]);
    await threads.put([{ id: 't1', body: 'x'.repeat(100) }]);
    await messages.put([{ id: 'm1', body: 'x'.repeat(100) }]);
    await messages.put([{ id: 'm2', _dirty: true, body: 'x'.repeat(100) }]);
    const result = await threads.put([{ id: 't2', body: 'x'.repeat(100) }]);
    expect(result.evicted).toEqual([{ label: 'chats.threads', key: 't1' }]);
    const more = await threads.put([{ id: 't3', body: 'x'.repeat(100) }]);
    expect(more.evicted).toEqual([{ label: 'chats.messages', key: 'm1' }]);
    const listed = Object.fromEntries((await stores()).map((row) => [row.label, row]));
    expect(listed['chats.messages'].rowCount).toBe(1);
    expect(listed['chats.messages'].dirtyCount).toBe(1);
    expect(listed.outbox.rowCount).toBe(1);
    expect(listed['chats.threads'].rowCount).toBe(2);
  });

  it('lists stores, rows and pending rows, and clears a cache without touching dirty or authored rows', async () => {
    const { port, open, stores } = await setup(create);
    const rows = await open();
    await rows.put([{ id: 1, n: 1 }, { id: 2, n: 2, _dirty: true }], { syncedAt: 5000 });
    const outbox = await open({ storeName: 'outbox', policy: 'authored' });
    await outbox.put([{ id: 'q1', body: 'queued', _dirty: true }]);
    const listed = await stores();
    const cache = listed.find((row) => row.label === 'chats.rows');
    expect(cache).toMatchObject({ rowCount: 2, dirtyCount: 1, syncedAt: 5000, evict: 'none' });
    expect(cache.bytes).toBeGreaterThan(0);
    const page = await port.inspect({ op: 'rows', selector: SELECTOR, store: cache.id, limit: 1 });
    expect(page.rows.map((row) => row.value)).toEqual([{ id: 1, n: 1 }]);
    expect((await port.inspect({ op: 'rows', selector: SELECTOR, store: cache.id, afterKey: page.nextKey })).rows.map((row) => row.key)).toEqual(['2']);
    expect((await port.inspect({ op: 'pending', selector: SELECTOR, store: cache.id })).rows.map((row) => row.key)).toEqual(['2']);
    await expect(port.purge({ selector: SELECTOR, store: cache.id })).resolves.toMatchObject({ ok: true, removed: ['1'] });
    expect(await rows.all()).toEqual([{ id: 2, n: 2, _dirty: true }]);
    const draftStore = listed.find((row) => row.policy === 'authored');
    await expect(port.purge({ selector: SELECTOR, store: draftStore.id })).resolves.toMatchObject({ ok: true, removed: [] });
    expect((await stores()).find((row) => row.policy === 'authored').rowCount).toBe(1);
    await outbox.put([{ id: 'q2', body: 'second', _dirty: true }]);
    await expect(port.purge({ selector: SELECTOR, store: draftStore.id, keys: ['q2'] })).resolves.toMatchObject({ ok: true, removed: [] });
    await expect(port.purge({ selector: SELECTOR, store: draftStore.id, keys: ['q2'], force: true })).resolves.toMatchObject({ ok: true, removed: ['q2'] });
    await expect(port.purge({ selector: SELECTOR, store: draftStore.id, force: true })).resolves.toMatchObject({ ok: true, removed: ['q1'] });
    expect((await stores()).find((row) => row.policy === 'authored').rowCount).toBe(0);
  });

  it('leaves rows past the age limit out of reads, and gives them to a writer that asks', async () => {
    const { port, open, tick } = await setup(create);
    const rows = await open({ indexes: { byN: 'n' } });
    await rows.put([{ id: 1, n: 1 }, { id: 2, n: 2, _dirty: true }]);
    const read = { handle: rows.handle, expectedEpoch: rows.epoch, afterKey: null, limit: 10, includeExpiry: true };
    await expect(port.read(read)).resolves.toMatchObject({ expiresAt: 1000 + 86400000 });
    await expect(port.read({ ...read, metadataOnly: true })).resolves.toMatchObject({ expiresAt: 1000 + 86400000 });
    await expect(port.read({ ...read, includeAged: true })).resolves.toMatchObject({ expiresAt: null });
    tick(86400000 + 1);
    expect(await rows.all()).toEqual([{ id: 2, n: 2, _dirty: true }]);
    await expect(port.read(read)).resolves.toMatchObject({ expiresAt: null, rows: [expect.objectContaining({ key: '2' })] });
    const aged = await port.read({ handle: rows.handle, expectedEpoch: rows.epoch, afterKey: null, limit: 10, includeAged: true });
    expect(aged.rows.map((row) => row.key)).toEqual(['1', '2']);
    const keyed = await port.read({ handle: rows.handle, expectedEpoch: rows.epoch, keys: ['1'], includeAged: true });
    expect(keyed.rows.map((row) => row.key)).toEqual(['1']);
    expect((await rows.query({ index: 'byN', includeAged: true })).rows.map((row) => row.key)).toEqual(['1', '2']);
    expect((await rows.query({ index: 'byN' })).rows.map((row) => row.key)).toEqual(['2']);
    await expect(port.read({ handle: rows.handle, expectedEpoch: rows.epoch, afterKey: null, limit: 10, includeAged: 'yes' })).resolves.toMatchObject({ ok: false, reason: 'unserializable' });
  });

  it('keeps no unique indexes: an open that names one is refused, and a store lists only its indexes', async () => {
    const { port, open, stores } = await setup(create);
    await expect(port.open({ ...openInput({ storeName: 'drafts', policy: 'authored', indexes: { byCode: 'code' } }), unique: ['byCode'] }))
      .rejects.toMatchObject({ reason: 'unserializable' });
    const codes = await open({ storeName: 'drafts', policy: 'authored', indexes: { byCode: 'code' } });
    await expect(codes.put([{ id: 'a', code: 'X1', _dirty: true }, { id: 'b', code: 'X1', _dirty: true }])).resolves.toMatchObject({ ok: true });
    const listed = (await stores()).find((row) => row.label === 'drafts');
    expect(listed.indexes).toEqual(['byCode']);
    expect(listed).not.toHaveProperty('unique');
    expect(HOST_STORE_FEATURES).not.toContain('unique-indexes');
  });

  it('opens for an expected epoch only while that epoch holds, creating nothing after a retirement', async () => {
    const { port, stores } = await setup(create);
    const first = await port.open(openInput({ storeName: 'drafts', policy: 'authored' }));
    await expect(port.open(openInput({ storeName: 'drafts__unfit', policy: 'authored' }))).resolves.toMatchObject({ epoch: first.epoch });
    const fenced = { ...openInput({ storeName: 'late__unfit', policy: 'authored' }), expectedEpoch: first.epoch };
    await expect(port.open(fenced)).resolves.toMatchObject({ epoch: first.epoch });
    await retireHostStorePrincipal(SELECTOR);
    await expect(port.open({ ...fenced, storeName: 'later__unfit' })).rejects.toMatchObject({ reason: 'retired' });
    expect(await stores()).toEqual([]);
    await expect(port.open({ ...fenced, expectedEpoch: 'x' })).rejects.toMatchObject({ reason: 'unserializable' });
  });

  it('keeps a rebuilt cache within its byte budget, keeping the old rows when the new ones would not fit', async () => {
    const { port, open } = await setup(create);
    const small = { storeName: 'chats.rows', limits: { maxBytes: 400 } };
    const rows = await open(small);
    await rows.put([{ id: 1, n: 'x', _dirty: true }]);
    const next = await port.open(openInput({ ...small, schemaVersion: 2 }));
    expect(next.migration).toBeTruthy();
    const step = (phase, extra = {}) => port.migration({ handle: next.handle, expectedEpoch: next.epoch, phase, ...extra });
    await expect(step('begin')).resolves.toMatchObject({ ok: true });
    await expect(step('write', { changes: [{ op: 'put', key: '1', value: { id: 1, n: 'y'.repeat(2000), _dirty: true } }] }))
      .resolves.toMatchObject({ ok: false, reason: 'quota' });
    await expect(step('abort')).resolves.toMatchObject({ ok: true });
    expect(await rows.all()).toEqual([{ id: 1, n: 'x', _dirty: true }]);
  });

  it('counts a sibling rebuilding at the same time toward the domain budget, by the larger of its old and new rows', async () => {
    const { port, open } = await setup(create);
    const limits = { evict: 'lru', domainMaxBytes: 400 };
    const threads = await open({ storeName: 'chats.threads', limits });
    const messages = await open({ storeName: 'chats.messages', limits });
    await threads.put([{ id: 't1', body: 'x'.repeat(100), _dirty: true }]);
    await messages.put([{ id: 'm1', body: 'x'.repeat(100), _dirty: true }]);
    const rebuild = async (storeName) => {
      const next = await port.open(openInput({ storeName, limits, schemaVersion: 2 }));
      const step = (phase, extra = {}) => port.migration({ handle: next.handle, expectedEpoch: next.epoch, phase, ...extra });
      await expect(step('begin')).resolves.toMatchObject({ ok: true });
      return step;
    };
    const threadsStep = await rebuild('chats.threads');
    const messagesStep = await rebuild('chats.messages');
    const grown = (id) => ({ changes: [{ op: 'put', key: id, value: { id, body: 'x'.repeat(180), _dirty: true } }] });
    await expect(threadsStep('write', grown('t1'))).resolves.toMatchObject({ ok: true });
    await expect(messagesStep('write', grown('m1'))).resolves.toMatchObject({ ok: false, reason: 'quota' });
    await expect(threadsStep('complete')).resolves.toMatchObject({ ok: true });
    await expect(messagesStep('abort')).resolves.toMatchObject({ ok: true });
    const plain = await open({ storeName: 'chats.rows', limits });
    const rebuilding = await rebuild('chats.messages');
    await expect(rebuilding('write', grown('m1'))).resolves.toMatchObject({ ok: false, reason: 'quota' });
    await expect(rebuilding('write', { changes: [{ op: 'put', key: 'm1', value: { id: 'm1', body: 'x'.repeat(150), _dirty: true } }] })).resolves.toMatchObject({ ok: true });
    await expect(plain.put([{ id: 'r1', body: 'x'.repeat(60), _dirty: true }])).resolves.toMatchObject({ ok: false, reason: 'quota' });
  });

  it('keeps a rebuilt cache within its domain budget as that budget stands when the rebuild completes', async () => {
    const { port, open } = await setup(create);
    const limits = { evict: 'lru', domainMaxBytes: 400 };
    const threads = await open({ storeName: 'chats.threads', limits });
    const messages = await open({ storeName: 'chats.messages', limits: { ...limits, domainMaxBytes: 1000 } });
    await threads.put([{ id: 't1', body: 'x'.repeat(50), _dirty: true }]);
    await messages.put([{ id: 'm1', body: 'x'.repeat(200) }]);
    const next = await port.open(openInput({ storeName: 'chats.threads', limits, schemaVersion: 2 }));
    expect(next.migration).toBeTruthy();
    const step = (phase, extra = {}) => port.migration({ handle: next.handle, expectedEpoch: next.epoch, phase, ...extra });
    const write = (length) => step('write', { changes: [{ op: 'put', key: 't1', value: { id: 't1', body: 'x'.repeat(length), _dirty: true } }] });
    await expect(step('begin')).resolves.toMatchObject({ ok: true });
    await expect(write(250)).resolves.toMatchObject({ ok: false, reason: 'quota' });
    await expect(write(100)).resolves.toMatchObject({ ok: true });
    await messages.put([{ id: 'm2', body: 'x'.repeat(100), _dirty: true }]);
    await expect(step('complete')).resolves.toMatchObject({ ok: false, reason: 'quota' });
    await expect(step('abort')).resolves.toMatchObject({ ok: true });
    expect(await threads.all()).toEqual([{ id: 't1', body: 'x'.repeat(50), _dirty: true }]);
  });

  it('forgets handles once they are closed or retired, however many opens came before', async () => {
    const { port } = await setup(create);
    for (let round = 0; round < 50; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      const opened = await port.open(openInput({ storeName: 'drafts', policy: 'authored' }));
      // eslint-disable-next-line no-await-in-loop
      await port.retire({ handle: opened.handle, mode: 'close' });
    }
    expect(port.openHandles()).toBe(0);
    const stale = await port.open(openInput({ storeName: 'drafts', policy: 'authored', schemaFingerprint: 'schema-a' }));
    const rebuilding = await port.open(openInput({ storeName: 'drafts', policy: 'authored', schemaFingerprint: 'schema-b' }));
    const step = (phase) => port.migration({ handle: rebuilding.handle, expectedEpoch: rebuilding.epoch, phase });
    await step('begin');
    await step('complete');
    await expect(port.read({ handle: stale.handle, expectedEpoch: stale.epoch, afterKey: null, limit: 1 })).resolves.toMatchObject({ ok: false, reason: 'retired' });
    expect(port.openHandles()).toBe(1);
  });

  it('keeps open handles usable after a forced clear, and drops a rebuild in progress', async () => {
    const { port, open, stores } = await setup(create);
    const drafts = await open({ storeName: 'drafts', policy: 'authored' });
    await drafts.put([{ id: 'd1', _dirty: true }, { id: 'd2', _dirty: true }]);
    const listed = (await stores()).find((row) => row.label === 'drafts');
    await expect(port.purge({ selector: SELECTOR, store: listed.id, force: true })).resolves.toMatchObject({ ok: true, removed: ['d1', 'd2'] });
    expect(await drafts.all()).toEqual([]);
    await expect(drafts.put([{ id: 'd3', _dirty: true }])).resolves.toMatchObject({ ok: false, reason: 'conflict' });
    const fresh = await port.read({ handle: drafts.handle, expectedEpoch: drafts.epoch, afterKey: null, limit: 10 });
    drafts.refresh(fresh);
    await expect(drafts.put([{ id: 'd3', _dirty: true }])).resolves.toMatchObject({ ok: true });
    expect(await drafts.all()).toEqual([{ id: 'd3', _dirty: true }]);

    const rebuilding = await port.open(openInput({ storeName: 'drafts', policy: 'authored', schemaVersion: 2 }));
    const step = (phase, extra = {}) => port.migration({ handle: rebuilding.handle, expectedEpoch: rebuilding.epoch, phase, ...extra });
    await expect(step('begin')).resolves.toMatchObject({ ok: true });
    await expect(port.purge({ selector: SELECTOR, store: listed.id, force: true })).resolves.toMatchObject({ ok: true, removed: ['d3'] });
    await expect(step('write', { changes: [{ op: 'put', key: 'd3', value: { id: 'd3', _dirty: true } }] })).resolves.toMatchObject({ ok: false, reason: 'conflict' });
    expect((await stores()).find((row) => row.label === 'drafts')).toMatchObject({ rowCount: 0, dirtyCount: 0 });
  });

  it('purges every namespace of a principal on logout', async () => {
    const { port, open } = await setup(create);
    const rows = await open();
    const drafts = await open({ storeName: 'drafts', policy: 'authored', who: identity({ mpId: 'forms', tenantId: 'team-4' }) });
    await rows.put([{ id: 1 }]);
    await drafts.put([{ id: 1, _dirty: true }]);
    await retireHostStorePrincipal(SELECTOR);
    expect((await port.inspect({ op: 'stores', selector: SELECTOR })).stores).toEqual([]);
    await expect(rows.put([{ id: 2 }])).resolves.toMatchObject({ ok: false, reason: 'retired' });
  });

  it('announces writes, evictions and purges in-app and to other tabs, without values', async () => {
    const Channel = createChannelBus();
    const { port, database } = await setup(create);
    const feed = createHostStoreChangeFeed({ BroadcastChannelImpl: Channel });
    const otherTab = createHostStoreChangeFeed({ BroadcastChannelImpl: Channel });
    const observed = observeHostStorePort(port, feed);
    const local = [];
    const remote = [];
    feed.subscribe((event) => local.push(event));
    otherTab.subscribe((event) => remote.push(event));
    const opened = await observed.open(openInput({ limits: { maxRows: 1, evict: 'lru' } }));
    const first = await observed.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: opened.storeRevision,
      changes: [{ op: 'put', key: '1', value: { id: 1, secret: 'body' } }] });
    await observed.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: first.storeRevision,
      changes: [{ op: 'put', key: '2', value: { id: 2, secret: 'body' } }] });
    const cache = (await observed.inspect({ op: 'stores', selector: SELECTOR })).stores[0];
    await expect(observed.purge({ selector: SELECTOR, store: cache.id })).resolves.toEqual({ ok: true, removed: ['2'] });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(local.map((event) => [event.type, event.label || null, event.keys])).toEqual([
      ['commit', 'chats.rows', ['1']], ['commit', 'chats.rows', ['2']], ['evict', null, ['1']], ['purge', 'chats.rows', ['2']],
    ]);
    expect(local[2].keysByLabel).toEqual({ 'chats.rows': ['1'] });
    expect(remote[2].keysByLabel).toEqual({ 'chats.rows': ['1'] });
    const [commit, , , purge] = local;
    expect(purge.owner).toBe(commit.owner);
    expect(purge.store).toBe(cache.id);
    expect(local.every((event) => event.remote === false)).toBe(true);
    expect(remote.map((event) => [event.type, event.remote])).toEqual([['commit', true], ['commit', true], ['evict', true], ['purge', true]]);
    expect(JSON.stringify([...local, ...remote])).not.toContain('secret');
    feed.close(); otherTab.close(); await database.close();
  });

  it('names no keys when it cannot name them all: every row of the store may have changed', async () => {
    const Channel = createChannelBus();
    const { port, database } = await setup(create);
    const feed = createHostStoreChangeFeed({ BroadcastChannelImpl: Channel });
    const otherTab = createHostStoreChangeFeed({ BroadcastChannelImpl: Channel });
    const observed = observeHostStorePort(port, feed);
    const local = [];
    const remote = [];
    feed.subscribe((event) => local.push(event));
    otherTab.subscribe((event) => remote.push(event));
    const opened = await observed.open(openInput());
    const many = Array.from({ length: 150 }, (_, index) => ({ op: 'put', key: String(index), value: { id: index } }));
    await observed.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: opened.storeRevision, changes: many.slice(0, 100) });
    const listed = (await observed.inspect({ op: 'stores', selector: SELECTOR })).stores[0];
    await observed.commit({ handle: opened.handle, expectedEpoch: opened.epoch, expectedStoreRevision: listed.revision ?? 1, changes: many.slice(100) });
    const cache = (await observed.inspect({ op: 'stores', selector: SELECTOR })).stores[0];
    await observed.purge({ selector: SELECTOR, store: cache.id });
    feed.publish({ type: 'purge', principal: 'p' });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    const shape = (event) => [event.type, event.keys === undefined ? 'every row' : event.keys.length, event.truncated === true];
    expect(local.map(shape)).toEqual([['commit', 100, false], ['commit', 50, false], ['purge', 'every row', true], ['purge', 'every row', false]]);
    expect(remote.map(shape)).toEqual(local.map(shape));
    feed.close(); otherTab.close(); await database.close();
  });
});
