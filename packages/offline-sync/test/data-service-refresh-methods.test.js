// @vitest-environment node
import {
  describe, it, expect, vi,
} from 'vitest';
import {
  createDataService, createDataStore, createMemoryStoreBackend,
} from '../src/index.js';

const MINUTE = 60000;
function service({ at = () => 1_000_000, online = () => true, principal = { id: 'p1' }, retainedMethodKeys } = {}) {
  const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
  const data = createDataService({
    resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: at, isOnline: online, principal, retainedMethodKeys,
  });
  return { data, store };
}
function server(rows) {
  const asked = [];
  const whole = vi.fn(async () => ({ rows: rows.map((row) => ({ ...row })) }));
  const byUserIds = vi.fn(async (params, context) => {
    asked.push({ ...params, principal: context.principal });
    return rows.filter((row) => params.user_ids.includes(String(row.user_id))).map((row) => ({ ...row }));
  });
  return { asked, whole, byUserIds };
}
const member = (id, extra = {}) => ({ id: String(id), user_id: id + 100, name: `M${id}`, ...extra });
const ids = async (data) => (await data.read('members')).map((row) => row.id).sort();
const methods = (api, extra = {}) => ({
  byUserIds: {
    params: { user_ids: { type: 'ids', max: 3 } }, batch: 'user_ids', fetch: api.byUserIds, cadenceMs: 5 * MINUTE, ...extra,
  },
});

describe('refresh methods', () => {
  it('validates a fresh secondary ID using its held row and checks other mappings after reassignment', async () => {
    const { data, store } = service();
    const api = server([member(1)]);
    const target = { collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } };
    const ask = () => data.refresh(target, { mode: 'visible' });
    data.source('members', { fetch: api.whole, methods: methods(api, { field: 'user_id' }) });
    try {
      await ask();
      const scan = vi.spyOn(store, 'getAllRaw');
      await ask();
      expect(scan).not.toHaveBeenCalled();
      expect(api.byUserIds).toHaveBeenCalledTimes(1);
      await store.put(member(1, { user_id: '102' }));
      await store.put(member(2, { user_id: '101' }));
      await ask();
      expect(api.byUserIds).toHaveBeenCalledTimes(1);
      await store.delete('2');
      await ask();
      expect(api.byUserIds).toHaveBeenCalledTimes(2);
    } finally { data.dispose(); }
  });

  it('keeps only complete exact held keys across service recreation and clears them on purge', async () => {
    const persisted = new Map();
    const retainedMethodKeys = {
      async put(collection, key, keys) { persisted.set(key, { collection, keys }); },
      async get(key) { return persisted.get(key)?.keys; },
      async clear(collection) {
        for (const [key, row] of persisted) {
          if (row.collection === collection) persisted.delete(key);
        }
      },
    };
    let principal = { accountType: 'Team', accountId: '10' };
    const options = { retainedMethodKeys, principal: () => principal };
    const source = {
      fetch: async () => [],
      methods: {
        byLocation: {
          params: { location_id: { type: 'id' } }, retainHeldKeys: true,
          fetch: async ({ location_id: id }) => (id === '1' ? [member(1)] : { rows: [member(2)], more: true }),
        },
      },
    };
    const target = (id) => ({ collection: 'members', method: 'byLocation', params: { location_id: id } });
    const original = service(options).data;
    original.source('members', source);
    await original.refresh(target(1), { mode: 'visible' });
    await original.refresh(target(2), { mode: 'visible' });
    original.dispose();

    const reopened = service(options).data;
    reopened.source('members', source);
    await expect(reopened.heldMethodKeys(target('1'))).resolves.toEqual(['1']);
    await expect(reopened.heldMethodKeys(target('2'))).resolves.toBeNull();
    await expect(reopened.heldMethodKeys(target('3'))).resolves.toBeNull();
    expect(reopened.status(target('1'))).toMatchObject({ state: 'stale', keys: null });
    principal = { accountType: 'TeamMember', accountId: '10' };
    await expect(reopened.heldMethodKeys(target('1'))).resolves.toBeNull();
    principal = { accountType: 'Team', accountId: '10' };
    await reopened.purge('members');
    await expect(reopened.heldMethodKeys(target('1'))).resolves.toBeNull();
    reopened.dispose();
  });

  it('retires only the refused held-method receipt across service recreation', async () => {
    const persisted = new Map();
    const retainedMethodKeys = {
      async put(_collection, key, keys) { persisted.set(key, keys); },
      async get(key) { return persisted.get(key); },
    };
    const options = { retainedMethodKeys };
    const fetch = vi.fn(async ({ location_id: id }) => [member(Number(id))]);
    const source = {
      fetch: async () => [],
      methods: { byLocation: { params: { location_id: { type: 'id' } }, retainHeldKeys: true, fetch } }
    };
    const target = (id) => ({ collection: 'members', method: 'byLocation', params: { location_id: id } });
    const original = service(options).data;
    const reopened = service(options).data;
    try {
      original.source('members', source);
      await original.refresh(target('1'), { mode: 'visible' });
      await original.refresh(target('2'), { mode: 'visible' });
      fetch.mockRejectedValue(Object.assign(new Error('Denied'), { status: 403, retryable: false }));
      await expect(original.refresh(target('1'), { mode: 'visible', fromNow: true })).rejects.toMatchObject({ status: 403 });
      original.dispose();
      reopened.source('members', source);
      await expect(reopened.heldMethodKeys(target('2'))).resolves.toEqual(['2']);
      await expect(reopened.heldMethodKeys(target('1'))).resolves.toEqual([]);
    } finally {
      original.dispose();
      reopened.dispose();
    }
  });

  it('keeps original row revisions in the held receipt across writes and service recreation', async () => {
    const persisted = new Map();
    const retainedMethodKeys = {
      async put(_collection, key, keys, revisions) { persisted.set(key, { keys, revisions }); },
      async get(key, { withRevisions = false } = {}) {
        const receipt = persisted.get(key);
        return withRevisions ? receipt : receipt?.keys;
      },
    };
    const options = { retainedMethodKeys };
    const fetch = async () => [member(1), member(2)];
    const source = {
      fetch,
      methods: { byLocation: { params: {}, retainHeldKeys: true, retainHeldRevisions: true, fetch } },
    };
    const target = { collection: 'members', method: 'byLocation', params: {} };
    const { data, store } = service(options);
    const reopened = service(options).data;
    try {
      data.source('members', source);
      await store.put(member(2, { name: 'Unsynced local edit' }));
      await data.refresh(target, { mode: 'visible' });
      const original = await store.getRaw('1');
      const witness = { keys: ['1', '2'], revisions: [original._rev, null] };
      await expect(data.heldMethodKeys(target, { withRevisions: true })).resolves.toEqual(witness);
      await store.put(member(1, { name: 'Changed after the confirmed answer' }));
      expect((await store.getRaw('1'))._rev).not.toBe(original._rev);
      data.dispose();
      reopened.source('members', source);
      await expect(reopened.heldMethodKeys(target, { withRevisions: true })).resolves.toEqual(witness);
      await expect(reopened.heldMethodKeys(target)).resolves.toEqual(['1', '2']);
    } finally {
      data.dispose();
      reopened.dispose();
    }
  });

  it('preserves opaque method parameters exactly within the declared UTF-8 byte limit', async () => {
    const { data } = service();
    const fetch = vi.fn(async () => []);
    const source = max => ({
      fetch, methods: { cursorPage: { params: { cursor: { type: 'opaque', max } }, fetch } },
    });
    const page = cursor => data.refresh({ collection: 'members', method: 'cursorPage', params: { cursor } });
    try {
      for (const max of [undefined, 0, 8193]) {
        expect(() => data.source('members', source(max))).toThrow(expect.objectContaining({ code: 'DATA_INVALID' }));
      }
      data.source('members', source(5));
      for (const value of ['', ' Å  ']) {
        await page(value);
        expect(fetch.mock.lastCall[0].cursor).toBe(value);
      }
      for (const value of [42, 'ÅÅÅ']) {
        await expect(page(value)).rejects.toMatchObject({ code: 'DATA_INVALID' });
      }
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      data.dispose();
    }
  });

  it('refuses an unknown method, unknown params and params of the wrong shape, without fetching', async () => {
    const { data } = service();
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    const refused = (target) => expect(data.refresh({ collection: 'members', ...target })).rejects.toMatchObject({ code: 'DATA_INVALID' });
    await refused({ method: 'byEmail', params: { emails: ['a'] } });
    await refused({ method: 'byUserIds', params: { user_ids: ['101'], extra: true } });
    await refused({ method: 'byUserIds', params: {} });
    await refused({ method: 'byUserIds', params: { user_ids: [] } });
    await refused({ method: 'byUserIds', params: { user_ids: [{ id: 1 }] } });
    await refused({ method: 'byUserIds', params: { user_ids: '101' } });
    await refused({ method: 'byUserIds', params: { user_ids: ['1', '2', '3', '4'] } });
    await refused({ method: 'byUserIds', params: { user_ids: ['1'] }, key: '1' });
    expect(api.byUserIds).not.toHaveBeenCalled();
    expect(api.whole).not.toHaveBeenCalled();
    expect(() => data.source('members', { fetch: api.whole, methods: { byUserIds: { params: { user_ids: { type: 'list' } }, fetch: api.byUserIds } } }))
      .toThrow(expect.objectContaining({ code: 'DATA_INVALID' }));
    expect(() => data.source('members', { fetch: api.whole, methods: { byUserIds: { params: { q: { type: 'string' } }, batch: 'q', fetch: api.byUserIds } } }))
      .toThrow(expect.objectContaining({ code: 'DATA_INVALID' }));
  });

  it('fetches only the ids asked, in one canonical form, and merges: rows it left out stay and the collection is not marked synced', async () => {
    const { data } = service();
    const api = server([member(1), member(2), member(3), member(4)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    await data.ingest('members', [member(9)]);
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: [103, '101', '101', 102] } }, { mode: 'visible' });
    expect(api.byUserIds).toHaveBeenCalledTimes(1);
    expect(api.asked[0]).toMatchObject({ user_ids: ['101', '102', '103'] });
    expect(api.asked[0].principal).toEqual({ id: 'p1' });
    expect(api.whole).not.toHaveBeenCalled();
    expect(await ids(data)).toEqual(['1', '2', '3', '9']);
    expect(data.status('members').syncedAt).toBe(null);
  });

  it('batches the ids of callers asking at once into one fetch, and never fetches an id already being fetched', async () => {
    const { data } = service();
    const api = server([member(1), member(2), member(3), member(4)]);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const slow = vi.fn(async (params, context) => { await held; return api.byUserIds(params, context); });
    data.source('members', { fetch: api.whole, read: {}, methods: methods({ byUserIds: slow }) });
    const ask = (userIds) => data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: userIds } }, { mode: 'visible' });
    const first = ask(['101', '102']);
    const second = ask(['102', '103']);
    await Promise.resolve();
    const third = ask(['103', '104']);
    release();
    await Promise.all([first, second, third]);
    expect(api.asked.map((call) => call.user_ids)).toEqual([['101', '102', '103'], ['104']]);
    expect(await ids(data)).toEqual(['1', '2', '3', '4']);
  });

  it('does not join a fetch that has not answered within the share window', async () => {
    let at = 1_000_000;
    const { data } = service({ at: () => at });
    const calls = [];
    const stalled = vi.fn((params) => { calls.push(params.user_ids); return calls.length === 1 ? new Promise(() => {}) : Promise.resolve([member(1)]); });
    data.source('members', { fetch: async () => ({ rows: [] }), read: {}, methods: methods({ byUserIds: stalled }) });
    const ask = () => data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    ask();
    await Promise.resolve();
    at += 31000;
    await ask();
    expect(calls).toEqual([['101'], ['101']]);
    expect(await ids(data)).toEqual(['1']);
  });

  it('does not add ids to a batch that has waited past the share window without starting', async () => {
    let at = 1_000_000;
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    let first = true;
    const scheduler = {
      request(job) {
        if (first) { first = false; return new Promise(() => {}); }
        return Promise.resolve().then(() => job.run(() => true));
      },
    };
    const data = createDataService({
      resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: () => at, scheduler, principal: { id: 'p1' },
    });
    const api = server([member(1), member(2)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    const ask = (userIds) => data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: userIds } }, { mode: 'visible' });
    ask(['101']);
    at += 31000;
    await ask(['102']);
    expect(api.asked.map((call) => call.user_ids)).toEqual([['102']]);
  });

  it('splits a batch at the param\'s bound', async () => {
    const { data } = service();
    const api = server([member(1), member(2), member(3), member(4)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    const ask = (userIds) => data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: userIds } }, { mode: 'visible' });
    await Promise.all([ask(['101', '102']), ask(['103', '104'])]);
    expect(api.asked.map((call) => call.user_ids)).toEqual([['101', '102', '103'], ['104']]);
  });

  it('reads an id again only after the method\'s cadence, whatever maxAge asks; a fresh whole read answers every id', async () => {
    let at = 1_000_000;
    const { data } = service({ at: () => at });
    const api = server([member(1), member(2)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    const ask = (userIds, options = {}) => data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: userIds } }, { mode: 'visible', ...options });
    await ask(['101']);
    at += MINUTE;
    await ask(['101'], { maxAge: 0 });
    expect(api.byUserIds).toHaveBeenCalledTimes(1);
    await ask(['101', '102']);
    expect(api.asked.map((call) => call.user_ids)).toEqual([['101'], ['102']]);
    at += 5 * MINUTE;
    await ask(['101']);
    expect(api.byUserIds).toHaveBeenCalledTimes(3);
    await data.refresh('members', { mode: 'visible' });
    await ask(['101', '102']);
    expect(api.byUserIds).toHaveBeenCalledTimes(3);
  });

  it('joins a whole read in flight as the same principal', async () => {
    const { data } = service();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const api = server([member(1)]);
    const whole = vi.fn(async () => { await held; return { rows: [member(1)] }; });
    data.source('members', { fetch: whole, read: {}, methods: methods(api) });
    const reading = data.refresh('members', { mode: 'visible' });
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    release();
    await Promise.all([reading, asking]);
    expect(api.byUserIds).not.toHaveBeenCalled();
    expect(await ids(data)).toEqual(['1']);
  });

  it('reports the ask fresh when the whole read it joined answered it', async () => {
    const { data } = service();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const api = server([member(1)]);
    data.source('members', { fetch: async () => { await held; return { rows: [member(1)] }; }, read: {}, methods: methods(api) });
    const reading = data.refresh('members', { mode: 'visible' });
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'silent' });
    release();
    const [, answer] = await Promise.all([reading, asking]);
    expect(api.byUserIds).not.toHaveBeenCalled();
    expect(answer.state).toBe('fresh');
    expect(answer.syncedAt).toEqual(data.status('members').syncedAt);
  });

  it('never shares a fetch between two principals', async () => {
    let principal = { id: 'p1' };
    const { data } = service({ principal: () => principal });
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    const first = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    principal = { id: 'p2' };
    const second = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    await Promise.all([first, second]);
    expect(api.asked.map((call) => call.principal)).toEqual([{ id: 'p1' }, { id: 'p2' }]);
  });

  it('keeps the stored rows when offline or when the fetch fails; silent mode answers the method\'s status', async () => {
    let online = false;
    const { data } = service({ online: () => online });
    const api = server([member(1, { name: 'Server' })]);
    const failing = vi.fn(async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); });
    data.source('members', { fetch: api.whole, read: {}, methods: { ...methods(api), byUserIdsFailing: { params: { user_ids: { type: 'ids' } }, batch: 'user_ids', fetch: failing } } });
    await data.ingest('members', [member(1, { name: 'Kept' })]);
    await expect(data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' }))
      .rejects.toMatchObject({ code: 'DATA_OFFLINE' });
    expect(api.byUserIds).not.toHaveBeenCalled();
    online = true;
    await expect(data.refresh({ collection: 'members', method: 'byUserIdsFailing', params: { user_ids: ['101'] } }, { mode: 'visible' }))
      .rejects.toMatchObject({ status: 503 });
    const status = await data.refresh({ collection: 'members', method: 'byUserIdsFailing', params: { user_ids: ['101'] } });
    expect(status).toMatchObject({ state: 'error', error: { status: 503 } });
    expect(await data.read('members')).toEqual([expect.objectContaining({ id: '1', name: 'Kept' })]);
  });

  it('removes only the keys an answer names gone, never one with an unsent change', async () => {
    const { data, store } = service();
    const byIds = vi.fn(async (params) => ({ rows: params.ids.includes('1') ? [member(1, { name: 'Fresh' })] : [], gone: params.ids.filter((id) => id !== '1') }));
    data.source('members', { fetch: async () => ({ rows: [] }), read: {}, methods: { byIds: { params: { ids: { type: 'ids' } }, batch: 'ids', fetch: byIds } } });
    await data.ingest('members', [member(1), member(2), member(3), member(4)]);
    await store.put({ ...member(3), name: 'Unsent' });
    expect((await store.getRaw('3'))._dirty).toBe(true);
    await data.refresh({ collection: 'members', method: 'byIds', params: { ids: ['1', '2', '3'] } }, { mode: 'visible' });
    expect(await ids(data)).toEqual(['1', '3', '4']);
    expect((await data.read('members', '1')).name).toBe('Fresh');
  });

  it('keeps a row written on this device after the method\'s read began', async () => {
    const { data } = service();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const byUserIds = vi.fn(async () => { await held; return [member(1, { name: 'Server' })]; });
    data.source('members', { fetch: async () => ({ rows: [] }), read: {}, methods: methods({ byUserIds }) });
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    await Promise.resolve();
    await data.ingest('members', [member(1, { name: 'Local' })]);
    release();
    await asking;
    expect((await data.read('members', '1')).name).toBe('Local');
  });

  it('fetches again after a purge, and counts as work until it lands', async () => {
    const { data } = service();
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    expect(data.idle()).toBe(false);
    await asking;
    expect(data.idle()).toBe(true);
    await data.purge('members');
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    expect(api.byUserIds).toHaveBeenCalledTimes(2);
  });

  it('stops writing a method answer once its service is retired', async () => {
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    const data = createDataService({ resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), principal: { id: 'p1' } });
    const reconcile = store.reconcile.bind(store);
    let chunks = 0;
    store.reconcile = async (...args) => {
      chunks += 1;
      const result = await reconcile(...args);
      if (chunks === 1) data.dispose();
      return result;
    };
    const search = vi.fn(async () => Array.from({ length: 1001 }, (_, at) => ({ id: String(at) })));
    data.source('members', { fetch: async () => ({ rows: [] }), read: {}, methods: { search: { params: { q: { type: 'string' } }, fetch: search } } });
    await data.refresh({ collection: 'members', method: 'search', params: { q: 'a' } }).catch(() => {});
    expect(chunks).toBe(1);
    expect((await store.getAllRaw()).length).toBe(500);
  });

  it('keeps a key an answer named gone from coming back through an older read, held or not', async () => {
    const { data } = service();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const search = vi.fn(async () => { await held; return [member(1)]; });
    const byIds = vi.fn(async () => ({ rows: [], gone: ['1'] }));
    data.source('members', {
      fetch: async () => ({ rows: [] }),
      read: {},
      methods: { search: { params: { q: { type: 'string' } }, fetch: search }, byIds: { params: { ids: { type: 'ids' } }, batch: 'ids', fetch: byIds } },
    });
    const searching = data.refresh({ collection: 'members', method: 'search', params: { q: 'm' } }, { mode: 'visible' });
    await Promise.resolve();
    await data.refresh({ collection: 'members', method: 'byIds', params: { ids: ['1'] } }, { mode: 'visible' });
    release();
    await searching;
    expect(await ids(data)).toEqual([]);
  });

  it('takes an answer\'s keys from the records the source maps it to', async () => {
    const { data } = service();
    const byIds = vi.fn(async () => [{ member_id: '1', name: 'Mapped' }]);
    data.source('members', {
      fetch: async () => ({ rows: [] }),
      read: {},
      toRecord: (dto) => ({ id: dto.member_id, name: dto.name }),
      methods: { byIds: { params: { ids: { type: 'ids' } }, batch: 'ids', fetch: byIds } },
    });
    await data.refresh({ collection: 'members', method: 'byIds', params: { ids: ['1'] } }, { mode: 'visible' });
    expect(await data.read('members', '1')).toMatchObject({ id: '1', name: 'Mapped' });
  });

  it('runs a search whatever the whole collection\'s read did, and answers its own keys', async () => {
    const { data } = service();
    const api = server([member(1), member(2)]);
    const search = vi.fn(async ({ q }) => ({ rows: [member(2)], more: q === 'more' }));
    data.source('members', { fetch: api.whole, read: {}, methods: { search: { params: { q: { type: 'string' } }, fetch: search, cadenceMs: 5 * MINUTE } } });
    await data.refresh('members', { mode: 'visible' });
    const answer = await data.refresh({ collection: 'members', method: 'search', params: { q: 'more' } });
    expect(search).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({ state: 'fresh', keys: ['2'], more: true });
  });

  it('reads by method again after a purge, though a whole read was fresh', async () => {
    const { data } = service();
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    await data.refresh('members', { mode: 'visible' });
    await data.purge('members');
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    expect(api.byUserIds).toHaveBeenCalledTimes(1);
    expect(await ids(data)).toEqual(['1']);
  });

  it('does not take an id for fetched when a purge ran while its read was out', async () => {
    const { data } = service();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const api = server([member(1)]);
    let first = true;
    const byUserIds = vi.fn(async (params, context) => { if (first) { first = false; await held; } return api.byUserIds(params, context); });
    data.source('members', { fetch: api.whole, read: {}, methods: methods({ byUserIds }) });
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    await Promise.resolve();
    await data.purge('members', { keys: ['1'] });
    release();
    await asking;
    expect(await ids(data)).toEqual([]);
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    expect(byUserIds).toHaveBeenCalledTimes(2);
    expect(await ids(data)).toEqual(['1']);
  });

  it('answers a scheduler\'s refusal in the method\'s status', async () => {
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    const refusal = Object.assign(new Error('circuit open'), { code: 'REFRESH_CIRCUIT_OPEN' });
    const scheduler = { request: () => Promise.reject(refusal) };
    const data = createDataService({ resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), scheduler, principal: { id: 'p1' } });
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    const status = await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } });
    expect(status).toMatchObject({ state: 'error', error: { code: 'REFRESH_CIRCUIT_OPEN' } });
  });

  it('refuses a method its source cannot run now before scheduling anything, and says so in its status', async () => {
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    const scheduler = { request: vi.fn((job) => Promise.resolve().then(() => job.run(() => true))) };
    const data = createDataService({ resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), scheduler, principal: { id: 'p1' } });
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api, { available: () => false }) });
    await expect(data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' }))
      .rejects.toMatchObject({ code: 'DATA_UNSUPPORTED', retryable: false });
    expect(await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } })).toMatchObject({ state: 'error', error: { code: 'DATA_UNSUPPORTED' } });
    expect(scheduler.request).not.toHaveBeenCalled();
    expect(api.byUserIds).not.toHaveBeenCalled();
  });

  it('marks a whole-collection read as whole for the scheduler, and a method read as bounded', async () => {
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    const jobs = [];
    const scheduler = { request: (job) => { jobs.push(job); return Promise.resolve().then(() => job.run(() => true)); } };
    const data = createDataService({ resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), scheduler, principal: { id: 'p1' } });
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible', priority: 'high' });
    await data.refresh('members', { mode: 'visible', priority: 'high' });
    expect(jobs.map((job) => [job.visible, job.whole === true])).toEqual([[true, false], [true, true]]);
  });

  it('refuses a string param longer than its declared bound', async () => {
    const { data } = service();
    const search = vi.fn(async () => []);
    data.source('members', { fetch: async () => ({ rows: [] }), read: {}, methods: { search: { params: { q: { type: 'string', max: 5 } }, fetch: search } } });
    await expect(data.refresh({ collection: 'members', method: 'search', params: { q: 'abcdef' } })).rejects.toMatchObject({ code: 'DATA_INVALID' });
    await data.refresh({ collection: 'members', method: 'search', params: { q: ' abc ' } }, { mode: 'visible' });
    expect(search).toHaveBeenCalledWith({ q: 'abc' }, expect.anything());
  });

  it('removes the stored rows of the ids asked that the answer left out (gone, or no longer visible), never one with an unsent change', async () => {
    const { data, store } = service();
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api, { field: 'user_id' }) });
    await data.ingest('members', [member(1), member(2), member(3), member(4)]);
    await store.put({ ...member(3), name: 'Unsent' });
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101', '102', '103'] } }, { mode: 'visible' });
    expect(await ids(data)).toEqual(['1', '3', '4']);
    const byIds = vi.fn(async ({ ids: asked }) => asked.filter((id) => id === '1').map((id) => member(Number(id))));
    data.source('members', { fetch: api.whole, read: {}, methods: { byIds: { params: { ids: { type: 'ids' } }, batch: 'ids', field: 'id', fetch: byIds } } });
    await data.refresh({ collection: 'members', method: 'byIds', params: { ids: ['1', '4'] } }, { mode: 'visible' });
    expect(await ids(data)).toEqual(['1', '3']);
  });

  it('hands a batch to the scheduler only once every id of the ask is in it', async () => {
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    const scheduler = { request: (job) => Promise.resolve(job.run(() => true)) };
    const data = createDataService({ resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), scheduler, principal: { id: 'p1' } });
    const api = server([member(1), member(2)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101', '102'] } }, { mode: 'visible' });
    expect(api.asked.map((call) => call.user_ids)).toEqual([['101', '102']]);
    expect(await ids(data)).toEqual(['1', '2']);
  });

  it('lets only the newest flight of a search store and answer, never one a later flight replaced', async () => {
    let at = 1_000_000;
    const { data } = service({ at: () => at });
    let releaseOld;
    const old = new Promise((resolve) => { releaseOld = resolve; });
    let calls = 0;
    const search = vi.fn(async () => {
      calls += 1;
      if (calls === 1) { await old; return { rows: [member(1)], more: true }; }
      return { rows: [member(2)], more: false };
    });
    data.source('members', { fetch: async () => ({ rows: [] }), read: {}, methods: { search: { params: { q: { type: 'string' } }, fetch: search, cadenceMs: 5 * MINUTE } } });
    const stalled = data.refresh({ collection: 'members', method: 'search', params: { q: 'm' } });
    await Promise.resolve();
    at += 31000;
    expect(await data.refresh({ collection: 'members', method: 'search', params: { q: 'm' } })).toMatchObject({ keys: ['2'], more: false });
    releaseOld();
    await stalled;
    expect(await data.refresh({ collection: 'members', method: 'search', params: { q: 'm' } })).toMatchObject({ keys: ['2'], more: false });
    expect(search).toHaveBeenCalledTimes(2);
    expect(await ids(data)).toEqual(['2']);
  });

  it('sends its own lookup when the whole read it joined failed, and answers that lookup\'s outcome', async () => {
    const { data } = service();
    let fail;
    const held = new Promise((resolve, reject) => { fail = reject; });
    const api = server([member(1)]);
    data.source('members', { fetch: () => held, read: {}, methods: methods(api) });
    const reading = data.refresh('members').catch(() => {});
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } });
    fail(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    await reading;
    expect(await asking).toMatchObject({ state: 'fresh' });
    expect(api.byUserIds).toHaveBeenCalledTimes(1);
    expect(await ids(data)).toEqual(['1']);
  });

  it('never inherits the refusal of a whole read it joined: an account that reads on demand still gets its lookup', async () => {
    const { data } = service();
    let refuse;
    const held = new Promise((resolve, reject) => { refuse = reject; });
    const api = server([member(1), member(2)]);
    data.source('members', { fetch: () => held, read: {}, methods: methods(api) });
    const reading = data.refresh('members', { mode: 'visible' }).catch((error) => error);
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } });
    refuse(Object.assign(new Error('read on demand for this account'), { code: 'DATA_ON_DEMAND', retryable: false }));
    expect(await reading).toMatchObject({ code: 'DATA_ON_DEMAND' });
    expect((await asking).state).toBe('fresh');
    expect(api.asked.map((call) => call.user_ids)).toEqual([['101']]);
    expect(await ids(data)).toEqual(['1']);
  });

  it('keeps a person a lookup found gone from coming back through an older read, held or not', async () => {
    const { data } = service();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const search = vi.fn(async () => { await held; return [member(3)]; });
    const byUserIds = vi.fn(async () => []);
    data.source('members', {
      fetch: async () => ({ rows: [] }),
      read: {},
      methods: {
        search: { params: { q: { type: 'string' } }, fetch: search },
        byUserIds: { params: { user_ids: { type: 'ids' } }, batch: 'user_ids', field: 'user_id', fetch: byUserIds },
      },
    });
    const searching = data.refresh({ collection: 'members', method: 'search', params: { q: 'm' } }, { mode: 'visible' });
    await Promise.resolve();
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['103'] } }, { mode: 'visible' });
    release();
    await searching;
    expect(await ids(data)).toEqual([]);
  });

  it('removes nothing once its service is retired while it looks for the rows an answer left out', async () => {
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    const data = createDataService({ resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), principal: { id: 'p1' } });
    const byUserIds = vi.fn(async () => []);
    data.source('members', { fetch: async () => ({ rows: [] }), read: {}, methods: methods({ byUserIds }, { field: 'user_id' }) });
    await data.ingest('members', [member(2)]);
    const scan = store.getAllRaw.bind(store);
    store.getAllRaw = async () => { const rows = await scan(); data.dispose(); return rows; };
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['102'] } }).catch(() => {});
    store.getAllRaw = scan;
    expect((await store.getAllRaw()).map((row) => row.id)).toEqual(['2']);
  });

  it('prunes secondary-ID duplicates only while they still match the missing user', async () => {
    const { data, store } = service();
    const byUserIds = vi.fn(async () => ({ rows: [], gone: ['4'] }));
    data.source('members', {
      fetch: async () => ({ rows: [] }), methods: methods({ byUserIds }, { field: 'user_id' }),
    });
    try {
      await data.ingest('members', [member(1), member(2, { user_id: '101' }), member(3, { user_id: 101 }), member(4)]);
      await data.writer('members').put(member(3, { user_id: 101, name: 'unsent edit' }));
      const scan = store.getAllRaw.bind(store);
      const scanCandidates = vi.spyOn(store, 'getAllRaw').mockImplementationOnce(async () => {
        const candidates = await scan();
        // Another cache writer reassigns one of the duplicate mappings after the scan.
        await store.put(member(1, { user_id: 105 }), { server: true, silent: true });
        return candidates;
      });

      await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } });

      expect(scanCandidates).toHaveBeenCalledTimes(1);
      expect(await ids(data)).toEqual(['1', '3']);
      expect(await data.read('members', ['1', '3'])).toMatchObject([
        { id: '1', user_id: 105 }, { id: '3', user_id: 101, name: 'unsent edit' },
      ]);
    } finally { data.dispose(); }
  });

  it('sends its own lookup rather than join a read of only part of the collection (a scoped source)', async () => {
    const { data } = service();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const api = server([member(1), member(2)]);
    data.source('members', {
      fetch: async () => { await held; return { rows: [member(2)] }; }, scope: () => (row) => row.id === '2', read: {}, methods: methods(api),
    });
    const reading = data.refresh('members');
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    release();
    await Promise.all([reading, asking]);
    expect(data.status('members').state).toBe('fresh');
    expect(api.asked.map((call) => call.user_ids)).toEqual([['101']]);
  });

  it('answers a method a recent whole read covers as fresh, whatever it answered before', async () => {
    let at = 1_000_000;
    const { data } = service({ at: () => at });
    const api = server([member(1)]);
    let fail = true;
    const byUserIds = vi.fn(async (params, context) => { if (fail) throw Object.assign(new Error('Service Unavailable'), { status: 503 }); return api.byUserIds(params, context); });
    data.source('members', { fetch: api.whole, read: {}, methods: methods({ byUserIds }) });
    const ask = () => data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } });
    expect((await ask()).state).toBe('error');
    fail = false;
    at += 1000;
    await data.refresh('members', { mode: 'visible' });
    expect(await ask()).toMatchObject({ state: 'fresh', error: null });
    expect(byUserIds).toHaveBeenCalledTimes(1);
  });

  it('refuses an answer that names more keys gone than the bound, and stores nothing of it', async () => {
    const { data } = service();
    const api = server([member(1)]);
    const gone = Array.from({ length: 5001 }, (_, n) => String(n + 1000));
    const byUserIds = vi.fn(async () => ({ rows: [member(1)], gone }));
    data.source('members', { fetch: api.whole, read: {}, methods: methods({ byUserIds }) });
    await data.ingest('members', [member(9)]);
    await expect(data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' }))
      .rejects.toMatchObject({ code: 'DATA_TOO_LARGE' });
    expect(await ids(data)).toEqual(['9']);
  });

  it('answers a silent lookup retired while it waited on a joined read as retired, not with its old status', async () => {
    const { data } = service();
    const api = server([member(1)]);
    data.source('members', { fetch: () => held, read: {}, methods: methods(api) });
    let fail;
    let held = Promise.resolve({ rows: [] });
    expect((await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } })).state).toBe('fresh');
    held = new Promise((resolve, reject) => { fail = reject; });
    held.catch(() => {});
    const reading = data.refresh('members').catch(() => {});
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['102'] } });
    data.dispose();
    fail(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    await reading;
    expect(await asking).toMatchObject({ state: 'error', error: { code: 'DATA_RETIRED' } });
  });

  it('asks again whether its server offers the lookup before sending it after a joined read', async () => {
    const { data } = service();
    const api = server([member(1)]);
    let offered = true;
    let fail;
    const held = new Promise((resolve, reject) => { fail = reject; });
    data.source('members', { fetch: () => held, read: {}, methods: methods(api, { available: () => offered }) });
    const reading = data.refresh('members').catch(() => {});
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } });
    offered = false;
    fail(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    await reading;
    expect(await asking).toMatchObject({ state: 'error', error: { code: 'DATA_UNSUPPORTED' } });
    expect(api.byUserIds).not.toHaveBeenCalled();
  });

  it('takes a complete ingest the store kept only part of as no whole read', async () => {
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend(), recordSchema: { type: 'object', required: ['id', 'name'] } });
    const data = createDataService({ resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: () => 1_000_000 });
    const api = server([member(1), member(2)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    await data.ingest('members', [member(1), { id: '2', user_id: 102 }], { complete: true });
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['102'] } }, { mode: 'visible' });
    expect(api.asked.map((call) => call.user_ids)).toEqual([['102']]);
  });

  it('keeps a keyed read already on its way from storing a person a lookup found gone', async () => {
    const { data } = service();
    const api = server([]);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    data.source('members', {
      fetch: async (wanted) => { if (wanted.key !== undefined) { await held; return member(2); } return { rows: [] }; },
      methods: methods(api, { field: 'user_id' }),
    });
    const keyed = data.refresh({ collection: 'members', key: '2' }, { mode: 'visible' });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['102'] } }, { mode: 'visible' });
    release();
    await keyed;
    expect(await ids(data)).toEqual([]);
  });

  it('takes a whole read as covering only lookups asked as the form of the account it was read as', async () => {
    let shown = { id: 'p1', form: 'team' };
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    const data = createDataService({
      resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: () => 1_000_000, principal: () => shown,
    });
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    await data.refresh('members', { mode: 'visible' });
    shown = { id: 'p1', form: 'member' };
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    expect(api.asked.map((call) => call.user_ids)).toEqual([['101']]);
    shown = { id: 'p1', form: 'team' };
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    expect(api.asked).toHaveLength(1);
  });

  it('keeps protection from a lookup\'s gone people whose markers were evicted: a read from before reads again', async () => {
    const { data } = service();
    const api = server([]);
    let calls = 0;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    data.source('members', {
      fetch: async (wanted) => {
        if (wanted.key === undefined) return { rows: [] };
        calls += 1;
        if (calls === 1) { await held; return member(2); }
        return null;
      },
      methods: methods(api, { field: 'user_id', params: { user_ids: { type: 'ids', max: 200 } } }),
    });
    const keyed = data.refresh({ collection: 'members', key: '2' }, { mode: 'visible' });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['102'] } }, { mode: 'visible' });
    for (let batch = 0; batch < 26; batch += 1) {
      const ids = Array.from({ length: 200 }, (_, n) => String(10_000 + (batch * 200) + n));
      await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ids } }, { mode: 'visible' }); // eslint-disable-line no-await-in-loop
    }
    release();
    await keyed;
    expect(await ids(data)).toEqual([]);
    expect(calls).toBe(2);
  });

  it('takes a complete ingest as a whole read that answers every id within the cadence', async () => {
    const { data } = service();
    const api = server([member(1)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
    await data.ingest('members', [member(1)], { complete: true });
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    expect(api.byUserIds).not.toHaveBeenCalled();
  });

  it('sends nothing when its service is retired while it waits on a whole read it joined', async () => {
    const { data } = service();
    let fail;
    const held = new Promise((resolve, reject) => { fail = reject; });
    held.catch(() => {});
    const api = server([member(1)]);
    data.source('members', { fetch: () => held, read: {}, methods: methods(api) });
    const reading = data.refresh('members').catch(() => {});
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' }).catch((error) => error);
    data.dispose();
    fail(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    await reading;
    expect(await asking).toMatchObject({ code: 'DATA_RETIRED' });
    expect(api.byUserIds).not.toHaveBeenCalled();
  });

  it('sends nothing as another principal when the account changed while it waited', async () => {
    let shown = { id: 'p1' };
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    const data = createDataService({
      resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: () => 1_000_000, isOnline: () => true, principal: () => shown,
    });
    let fail;
    const held = new Promise((resolve, reject) => { fail = reject; });
    const api = server([member(1)]);
    data.source('members', { fetch: () => held, read: {}, methods: methods(api) });
    const reading = data.refresh('members').catch(() => {});
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' }).catch((error) => error);
    shown = { id: 'p2' };
    fail(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    await reading;
    await asking;
    expect(api.byUserIds).not.toHaveBeenCalled();
  });

  it('starts its own lookup when the wait ends, so an ask of the same ids just after joins it', async () => {
    let at = 1_000_000;
    const { data } = service({ at: () => at });
    let fail;
    const held = new Promise((resolve, reject) => { fail = reject; });
    let release;
    const slow = new Promise((resolve) => { release = resolve; });
    const api = server([member(1)]);
    const byUserIds = vi.fn(async (params, context) => { await slow; return api.byUserIds(params, context); });
    data.source('members', { fetch: () => held, read: {}, methods: methods({ byUserIds }) });
    const reading = data.refresh('members').catch(() => {});
    const first = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    at += 2 * MINUTE;
    fail(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    await reading;
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    const second = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    release();
    await Promise.all([first, second]);
    expect(byUserIds).toHaveBeenCalledTimes(1);
  });

  it('answers in the group its ids belong to, though idle groups were cleared while it waited', async () => {
    const { data } = service();
    let fail;
    const held = new Promise((resolve, reject) => { fail = reject; });
    const api = server([member(1)]);
    const search = vi.fn(async () => []);
    data.source('members', {
      fetch: () => held,
      read: {},
      methods: { ...methods(api), search: { params: { q: { type: 'string', max: 20 } }, fetch: search } },
    });
    const reading = data.refresh('members').catch(() => {});
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    for (let n = 0; n < 501; n += 1) await data.refresh({ collection: 'members', method: 'search', params: { q: `q${n}` } }); // eslint-disable-line no-await-in-loop
    fail(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    await reading;
    await asking;
    expect(api.byUserIds).toHaveBeenCalledTimes(1);
    await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
    expect(api.byUserIds).toHaveBeenCalledTimes(1);
  });

  it('sends its own lookup when the whole read it joined stored nothing', async () => {
    let at = 1_000_000;
    const { data } = service({ at: () => at });
    let release;
    let held = Promise.resolve();
    const api = server([member(1)]);
    data.source('members', { fetch: async () => { await held; return null; }, read: {}, methods: methods(api, { cadenceMs: 1000 }) });
    expect((await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } })).state).toBe('fresh');
    at += 2000;
    held = new Promise((resolve) => { release = resolve; });
    const reading = data.refresh('members');
    const asking = data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } });
    release();
    await reading;
    expect((await asking).state).toBe('fresh');
    expect(api.byUserIds).toHaveBeenCalledTimes(2);
  });

  it('answers an ask whose ids are all fresh within the cadence as fresh, whatever another id\'s read or a moment unoffered left', async () => {
    const { data } = service();
    let offered = true;
    const api = server([member(1), member(2)]);
    const byUserIds = vi.fn(async (params, context) => {
      if (params.user_ids.includes('102')) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
      return api.byUserIds(params, context);
    });
    data.source('members', {
      fetch: api.whole, read: {}, methods: methods({ byUserIds }, { available: () => offered }),
    });
    const ask = (userIds, options) => data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: userIds } }, options);
    await expect(ask(['101'])).resolves.toMatchObject({ state: 'fresh', error: null });
    await expect(ask(['102'])).resolves.toMatchObject({ state: 'error', error: { status: 503 } });
    const calls = byUserIds.mock.calls.length;
    await expect(ask(['101'])).resolves.toMatchObject({ state: 'fresh', error: null });
    await expect(ask(['101'], { mode: 'visible' })).resolves.toMatchObject({ state: 'fresh', error: null });
    offered = false;
    await expect(ask(['101'])).resolves.toMatchObject({ state: 'error', error: { code: 'DATA_UNSUPPORTED' } });
    offered = true;
    await expect(ask(['101'])).resolves.toMatchObject({ state: 'fresh', error: null });
    expect(byUserIds.mock.calls.length).toBe(calls);
  });

  it('fetches an id again within the cadence once the store\'s bound evicted its row, and keeps an id answered absent fresh', async () => {
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend(), maxRows: 2 });
    const data = createDataService({
      resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: () => 1_000_000, principal: { id: 'p1' },
    });
    const api = server([member(1), member(2), member(3)]);
    data.source('members', { fetch: api.whole, read: {}, methods: methods(api, { field: 'user_id' }) });
    const ask = (userIds) => data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: userIds } }, { mode: 'visible' });
    await ask(['101']);
    await ask(['102', '103']);
    expect(await ids(data)).toEqual(['2', '3']);
    await ask(['101']);
    expect(api.byUserIds).toHaveBeenCalledTimes(3);
    expect(api.byUserIds.mock.calls[2][0].user_ids).toEqual(['101']);
    expect(await data.read('members', '1')).toMatchObject({ id: '1', user_id: 101 });
    await ask(['199']);
    await ask(['199']);
    expect(api.byUserIds).toHaveBeenCalledTimes(4);
  });

  it('stores what a search\'s retry reads after its callers were answered at the deadline, and never an older one over a newer', async () => {
    const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
    const jobs = [];
    const scheduler = {
      request: (job) => new Promise((resolve, reject) => { jobs.push({ job, resolve, reject }); }),
    };
    const data = createDataService({
      resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: () => 1_000_000, principal: { id: 'p1' }, scheduler,
    });
    const search = vi.fn(async ({ q }) => [member(q === 'ada' ? 1 : 2, { name: q })]);
    data.source('members', {
      fetch: vi.fn(async () => []), read: {},
      methods: { search: { params: { q: { type: 'string', max: 40 } }, fetch: search } },
    });
    const ask = (q) => data.refresh({ collection: 'members', method: 'search', params: { q } }, { mode: 'visible' });
    const first = ask('ada');
    await vi.waitFor(() => expect(jobs).toHaveLength(1));
    jobs[0].reject(Object.assign(new Error('Refresh took too long'), { code: 'REFRESH_TIMEOUT', retryable: true }));
    await expect(first).rejects.toMatchObject({ code: 'REFRESH_TIMEOUT' });
    await jobs[0].job.run(() => true);
    expect(await data.read('members', '1')).toMatchObject({ name: 'ada' });
    const older = ask('bob');
    await vi.waitFor(() => expect(jobs).toHaveLength(2));
    jobs[1].reject(Object.assign(new Error('Refresh took too long'), { code: 'REFRESH_TIMEOUT', retryable: true }));
    await expect(older).rejects.toMatchObject({ code: 'REFRESH_TIMEOUT' });
    const newer = ask('bob');
    await vi.waitFor(() => expect(jobs).toHaveLength(3));
    await jobs[1].job.run(() => true);
    expect(await data.read('members', '2')).toBeNull();
    jobs[2].resolve(await jobs[2].job.run(() => true));
    await newer;
    expect(await data.read('members', '2')).toMatchObject({ name: 'bob' });
  });

  describe('range methods that prune (prunesWhere), a complete answer, and fromNow', () => {
    const shift = (id, day, extra = {}) => ({ id: String(id), day, ...extra });
    const inRange = (row, { from, to }) => row.day >= from && row.day <= to;
    function shifts(rows, { complete = true } = {}) {
      const byRange = vi.fn(async ({ from, to }) => ({
        rows: rows.filter((row) => row.day >= from && row.day <= to).map((row) => ({ ...row })), ...(complete ? {} : { complete: false }),
      }));
      return byRange;
    }
    const range = (from, to) => ({ collection: 'members', method: 'byRange', params: { from, to } });
    const declare = (data, byRange, extra = {}) => data.source('members', {
      fetch: async () => ({ rows: [] }),
      read: {},
      methods: {
        byRange: {
          params: { from: { type: 'date' }, to: { type: 'date' } }, fetch: byRange, cadenceMs: 5 * MINUTE, prunesWhere: inRange, ...extra,
        },
      },
    });

    it('removes the stored rows in its range that a complete answer left out, and none outside it', async () => {
      const { data } = service();
      declare(data, shifts([shift(1, '2026-10-05')]));
      await data.ingest('members', [shift(1, '2026-10-05'), shift(2, '2026-10-06'), shift(3, '2026-10-20')]);
      await data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible' });
      expect(await ids(data)).toEqual(['1', '3']);
    });

    it('stores nothing from an answer that says it is not complete: no rows and no removals', async () => {
      const { data } = service();
      const byRange = shifts([shift(1, '2026-10-05', { name: 'New' }), shift(4, '2026-10-07')], { complete: false });
      declare(data, byRange);
      await data.ingest('members', [shift(1, '2026-10-05'), shift(2, '2026-10-06')]);
      const answer = await data.refresh(range('2026-10-05', '2026-10-11'));
      expect(byRange).toHaveBeenCalledTimes(1);
      expect(await ids(data)).toEqual(['1', '2']);
      expect((await data.read('members', '1')).name).toBeUndefined();
      expect(answer).toMatchObject({ truncated: true });
      expect(answer.state).not.toBe('fresh');
    });

    it('never removes a row with an unsent change, nor one written on this device after the read began', async () => {
      const { data, store } = service();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const byRange = vi.fn(async () => { await gate; return { rows: [] }; });
      declare(data, byRange);
      await data.ingest('members', [shift(1, '2026-10-05'), shift(2, '2026-10-06'), shift(3, '2026-10-07')]);
      await store.put({ ...shift(1, '2026-10-05'), name: 'Unsent' });
      const pending = data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible' });
      await vi.waitFor(() => expect(byRange).toHaveBeenCalled());
      await data.ingest('members', [shift(2, '2026-10-06', { name: 'Written since' })]);
      release();
      await pending;
      expect(await ids(data)).toEqual(['1', '2']);
    });

    it('keeps a row it removed from coming back through a read that began before it', async () => {
      const { data } = service();
      declare(data, shifts([]));
      await data.ingest('members', [shift(1, '2026-10-05')]);
      let releaseOld;
      const oldGate = new Promise((resolve) => { releaseOld = resolve; });
      data.source('members', {
        fetch: async () => { await oldGate; return { rows: [shift(1, '2026-10-05')] }; },
        read: {},
        methods: {
          byRange: {
            params: { from: { type: 'date' }, to: { type: 'date' } }, fetch: shifts([]), cadenceMs: 5 * MINUTE, prunesWhere: inRange,
          },
        },
      });
      const older = data.refresh('members', { mode: 'visible' });
      await data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible' });
      expect(await ids(data)).toEqual([]);
      releaseOld();
      await older.catch(() => {});
      expect(await ids(data)).toEqual([]);
    });

    it('treats a predicate that throws as not covering the row', async () => {
      const { data } = service();
      declare(data, shifts([]), { prunesWhere: (row) => { if (row.id === '2') throw new Error('bad row'); return true; } });
      await data.ingest('members', [shift(1, '2026-10-05'), shift(2, '2026-10-06')]);
      await data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible' });
      expect(await ids(data)).toEqual(['2']);
    });

    it('refuses prunesWhere that is not a function, or on a batched method; accepts a method with no params', () => {
      const { data } = service();
      const fetch = async () => [];
      expect(() => data.source('members', { fetch, methods: { byRange: { params: { from: { type: 'date' } }, fetch, prunesWhere: true } } }))
        .toThrow(expect.objectContaining({ code: 'DATA_INVALID' }));
      expect(() => data.source('members', { fetch, methods: { byIds: { params: { ids: { type: 'ids' } }, batch: 'ids', fetch, prunesWhere: () => true } } }))
        .toThrow(expect.objectContaining({ code: 'DATA_INVALID' }));
      expect(() => data.source('members', { fetch, methods: { byRange: { params: { from: { type: 'date' } }, fetch, unknownOption: 1 } } }))
        .toThrow(expect.objectContaining({ code: 'DATA_INVALID' }));
      expect(() => data.source('members', { fetch, methods: { parents: { fetch } } }))
        .toThrow(expect.objectContaining({ code: 'DATA_INVALID' }));
      expect(() => data.source('members', { fetch, methods: { parents: { params: {}, fetch } } })).not.toThrow();
    });

    it('runs a method with no params', async () => {
      const { data } = service();
      const parents = vi.fn(async () => ({ rows: [shift(7, '2026-01-01', { repeat: 'weekly' })] }));
      data.source('members', {
        fetch: async () => ({ rows: [] }), read: {}, methods: { parents: { params: {}, fetch: parents, prunesWhere: (row) => row.repeat === 'weekly' } },
      });
      await data.ingest('members', [shift(8, '2026-02-01', { repeat: 'weekly' }), shift(9, '2026-02-01')]);
      await data.refresh({ collection: 'members', method: 'parents', params: {} }, { mode: 'visible' });
      expect(parents).toHaveBeenCalledTimes(1);
      expect(await ids(data)).toEqual(['7', '9']);
    });

    it('fromNow reads again within the cadence and never joins a read already in flight; without it, both answer', async () => {
      const { data } = service();
      let release;
      let gate = new Promise((resolve) => { release = resolve; });
      const byRange = vi.fn(async () => { await gate; return { rows: [] }; });
      declare(data, byRange);
      const first = data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible' });
      await vi.waitFor(() => expect(byRange).toHaveBeenCalledTimes(1));
      const joined = data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible' });
      const own = data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible', fromNow: true });
      await vi.waitFor(() => expect(byRange).toHaveBeenCalledTimes(2));
      release();
      await Promise.all([first.catch(() => {}), joined.catch(() => {}), own]);
      gate = Promise.resolve();
      await data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible' });
      expect(byRange).toHaveBeenCalledTimes(2);
      await data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible', fromNow: true });
      expect(byRange).toHaveBeenCalledTimes(3);
    });

    function heldService({ writeMark, reuseSinceWriteMs } = {}) {
      const held = [];
      const scheduler = { request: (job) => new Promise((resolve, reject) => { held.push(() => Promise.resolve(job.run(() => true)).then(resolve, reject)); }) };
      const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
      const data = createDataService({
        resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: () => 1_000_000, principal: { id: 'p1' }, scheduler, writeMark, reuseSinceWriteMs,
      });
      const ask = (options = {}) => data.refresh(range('2026-10-05', '2026-10-11'), {
        mode: 'visible', priority: 'high', fromNow: true, sinceWrite: true, ...options,
      });
      return { data, held, ask };
    }

    it('fromNow with sinceWrite joins a read of the same params still queued, unless the read is weaker than the ask', async () => {
      const { data, held, ask } = heldService();
      const byRange = vi.fn(async () => ({ rows: [] }));
      declare(data, byRange, { cadenceMs: 0 });
      const asks = [ask(), ask(), ask({ priority: 'normal' })];
      expect(held).toHaveLength(1);
      await held[0]();
      expect((await Promise.all(asks)).map((answer) => answer.state)).toEqual(['fresh', 'fresh', 'fresh']);
      expect(byRange).toHaveBeenCalledTimes(1);
      const weak = ask({ priority: 'normal' });
      ask({ priority: 'visible' }).catch(() => {});
      expect(held).toHaveLength(3);
      weak.catch(() => {});
    });

    it('fromNow with sinceWrite joins a read already begun only while no write was sent or settled since it began', async () => {
      let mark = 0;
      const { data, held, ask } = heldService({ writeMark: () => mark });
      let release;
      let gate = new Promise((resolve) => { release = resolve; });
      const byRange = vi.fn(async () => { await gate; return { rows: [] }; });
      declare(data, byRange, { cadenceMs: 0 });
      const first = ask();
      const running = held[0]();
      await vi.waitFor(() => expect(byRange).toHaveBeenCalledTimes(1));
      const joined = ask();
      expect(held).toHaveLength(1);
      mark += 1;
      const after = ask();
      expect(held).toHaveLength(2);
      release();
      await running;
      gate = Promise.resolve();
      await held[1]();
      expect((await Promise.all([first.catch((error) => error), joined.catch((error) => error), after])).at(-1).state).toBe('fresh');
      expect(byRange).toHaveBeenCalledTimes(2);
    });

    it('fromNow with sinceWrite is answered by the last read of the same params within reuseSinceWriteMs, until a write', async () => {
      let mark = 0;
      let at = 1_000_000;
      const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
      const data = createDataService({
        resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: () => at, principal: { id: 'p1' },
        writeMark: () => mark, reuseSinceWriteMs: 5000,
      });
      const byRange = vi.fn(async () => ({ rows: [shift(1, '2026-10-05')] }));
      declare(data, byRange, { cadenceMs: 0 });
      const ask = () => data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible', fromNow: true, sinceWrite: true });
      await ask();
      at += 3000;
      expect(await ask()).toMatchObject({ state: 'fresh', keys: ['1'] });
      expect(byRange).toHaveBeenCalledTimes(1);
      mark += 1;
      await ask();
      expect(byRange).toHaveBeenCalledTimes(2);
      at += 5000;
      await ask();
      expect(byRange).toHaveBeenCalledTimes(3);
    });

    it('never answers from the last read without both a write mark and a reuse window', async () => {
      const make = (options, extra) => {
        const store = createDataStore({ name: 'members', backend: createMemoryStoreBackend() });
        const data = createDataService({
          resolve: (name) => (name === 'members' ? { store, decl: { keyPath: 'id' } } : null), now: () => 1_000_000, principal: { id: 'p1' }, ...options,
        });
        const byRange = vi.fn(async () => ({ rows: [] }));
        declare(data, byRange, { cadenceMs: 0, ...extra });
        return { data, byRange };
      };
      const twice = async ({ data, byRange }) => {
        await data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible', fromNow: true, sinceWrite: true });
        await data.refresh(range('2026-10-05', '2026-10-11'), { mode: 'visible', fromNow: true, sinceWrite: true });
        return byRange.mock.calls.length;
      };
      expect(await twice(make({ reuseSinceWriteMs: 5000 }))).toBe(2);
      expect(await twice(make({ writeMark: () => 0 }))).toBe(2);
    });

    it('fromNow with sinceWrite never joins a read already begun without a write mark', async () => {
      const { data, held, ask } = heldService();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const byRange = vi.fn(async () => { await gate; return { rows: [] }; });
      declare(data, byRange, { cadenceMs: 0 });
      const first = ask();
      const running = held[0]();
      await vi.waitFor(() => expect(byRange).toHaveBeenCalledTimes(1));
      const after = ask();
      expect(held).toHaveLength(2);
      release();
      await running;
      await held[1]();
      await Promise.all([first.catch(() => {}), after]);
      expect(byRange).toHaveBeenCalledTimes(2);
    });

    it('fromNow without sinceWrite reads on its own: a newer ask replaces one still queued, whose caller is dropped', async () => {
      const { data, held, ask } = heldService({ writeMark: () => 0, reuseSinceWriteMs: 5000 });
      const byRange = vi.fn(async () => ({ rows: [] }));
      declare(data, byRange, { cadenceMs: 0 });
      const older = ask({ sinceWrite: false }).catch((error) => error);
      const newer = ask({ sinceWrite: false });
      expect(held).toHaveLength(2);
      await held[0]().catch(() => {});
      await held[1]();
      expect(await older).toMatchObject({ code: 'REFRESH_DROPPED', retryable: false });
      expect(await newer).toMatchObject({ state: 'fresh' });
      expect(byRange).toHaveBeenCalledTimes(1);
      const again = ask({ sinceWrite: false });
      expect(held).toHaveLength(3);
      await held[2]();
      expect(await again).toMatchObject({ state: 'fresh' });
      expect(byRange).toHaveBeenCalledTimes(2);
      expect(await ask()).toMatchObject({ state: 'fresh' });
      expect(held).toHaveLength(3);
    });

    it('shares a forced method read only with other callers at the same refresh generation', async () => {
      const { data, held, ask } = heldService();
      const byRange = vi.fn(async () => ({ rows: [] }));
      declare(data, byRange, { cadenceMs: 0 });
      const old = ask({ sinceWrite: false, refreshGeneration: 1 }).catch((error) => error);
      const current = ask({ sinceWrite: false, refreshGeneration: 2 }).catch((error) => error);
      const joined = ask({ sinceWrite: false, refreshGeneration: 2 }).catch((error) => error);
      expect(held).toHaveLength(2);
      await held[0]().catch(() => {});
      await held[1]();
      expect(await old).toMatchObject({ code: 'REFRESH_DROPPED' });
      expect(await current).toMatchObject({ state: 'fresh' });
      expect(await joined).toMatchObject({ state: 'fresh' });
      expect(byRange).toHaveBeenCalledTimes(1);
    });

    it('a forced fromNow ask replaces a queued sinceWrite read and the panels that joined it', async () => {
      const { data, held, ask } = heldService({ writeMark: () => 0 });
      const byRange = vi.fn(async () => ({ rows: [] }));
      declare(data, byRange, { cadenceMs: 0 });
      const panels = [ask(), ask()].map((asked) => asked.catch((error) => error));
      expect(held).toHaveLength(1);
      const forced = ask({ sinceWrite: false });
      expect(held).toHaveLength(2);
      await held[0]().catch(() => {});
      await held[1]();
      expect((await Promise.all(panels)).map((answer) => answer.code)).toEqual(['REFRESH_DROPPED', 'REFRESH_DROPPED']);
      expect(await forced).toMatchObject({ state: 'fresh' });
      expect(byRange).toHaveBeenCalledTimes(1);
    });

    it('fromNow on a batched method fetches ids fresh within the cadence again', async () => {
      const { data } = service();
      const api = server([member(1)]);
      data.source('members', { fetch: api.whole, read: {}, methods: methods(api) });
      await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
      await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible' });
      expect(api.byUserIds).toHaveBeenCalledTimes(1);
      await data.refresh({ collection: 'members', method: 'byUserIds', params: { user_ids: ['101'] } }, { mode: 'visible', fromNow: true });
      expect(api.byUserIds).toHaveBeenCalledTimes(2);
    });
  });
});
