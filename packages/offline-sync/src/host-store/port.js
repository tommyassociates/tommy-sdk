import {
  HOST_STORE_VERSION, MAX_ROWS, MAX_READ_BYTES, bytes, closed, integer,
  validateOpen, validateRead, validateCommit, storageError, failureReason, fail, readFailure,
  retirementMatcher, validateQuery, validateMigration, validateInspect, validatePurge,
  indexedValues, indexValues, indexEntry, lruEntry, namespaceLabel, labelDomain, ownerKey, HOST_STORE_FEATURES, FRAGMENT_LABEL,
} from './protocol.js';

const handleRegistry = new Set();
const cleanupRegistry = new Set();
const clone = (value) => JSON.parse(JSON.stringify(value));
const next = (value) => { if (!integer(value) || value >= Number.MAX_SAFE_INTEGER) throw storageError('write-failed'); return value + 1; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const indexSubset = (left, right) => Object.entries(left)
  .every(([name, fields]) => Object.hasOwn(right, name) && same(fields, right[name]));
const getMany = (tx, table, keys) => (typeof tx.getMany === 'function'
  ? tx.getMany(table, keys)
  : Promise.all(keys.map((key) => tx.get(table, key))));
const SCAN = 100;
function rowWriter(tx, ordered) {
  if (!ordered) return { tx, settle: async () => {} };
  const asked = [];
  const ask = (operation) => {
    const pending = operation();
    pending.catch(() => {});
    asked.push(pending);
    return undefined;
  };
  return {
    tx: {
      ...tx,
      put: (table, row) => ask(() => tx.put(table, row)),
      delete: (table, key) => ask(() => tx.delete(table, key)),
    },
    settle: () => Promise.all(asked.splice(0)),
  };
}
export const MIGRATION_LEASE_MS = 30000;
const META = 'm';
const BODY = 'b';
const INDEX = 'x';
const DATE_INDEX = { kind: 'd', indexes: 'dateIndexes', revision: 'dateIndexRevision', build: 'dateIndexBuild', entries: 'dateIndex' };
const COMPOUND_DATE_INDEX = { kind: 'q', indexes: 'compoundDateIndexes', revision: 'compoundDateIndexRevision', build: 'compoundDateIndexBuild', entries: 'compoundDateIndex' };
const SPARSE_INDEX = { kind: 'p', indexes: 'sparseIndexes', revision: 'sparseIndexRevision', build: 'sparseIndexBuild', entries: 'sparseIndex' };
const LOOKUP_INDEX = { kind: 'u', indexes: 'lookupIndexes', revision: 'lookupIndexRevision', build: 'lookupIndexBuild', entries: 'lookupIndex' };
// An engine with only single-field lookups cannot advance the compound revision.
const COMPOUND_LOOKUP_INDEX = { kind: 'v', indexes: 'compoundLookupIndexes', revision: 'compoundLookupIndexRevision', build: 'compoundLookupIndexBuild', entries: 'compoundLookupIndex' };
const MEMBERSHIP_INDEX = { kind: 'w', indexes: 'membershipIndexes', revision: 'membershipIndexRevision', build: 'membershipIndexBuild', entries: 'membershipIndex' };
const DERIVED_INDEXES = [DATE_INDEX, COMPOUND_DATE_INDEX, SPARSE_INDEX, LOOKUP_INDEX, COMPOUND_LOOKUP_INDEX, MEMBERSHIP_INDEX];
const MEMBERSHIP_VALUES = 64;
const MEMBERSHIP_BATCH = 32;
const MEMBERSHIP_OVERFLOW_PAGE = 8;
const UNINDEXED_MEMBERSHIP = indexValues([null]);
const postingsOf = (encoded) => (encoded === undefined ? [] : Array.isArray(encoded) ? encoded : [encoded]);
const membershipList = (value, path) => path.reduce((record, field) => record?.[field], value);
const CARRY_IN = { kind: 'c', state: 'carryInIndex', entries: 'carryIn' };
const SCOPED_CARRY_IN = { kind: 'j', state: 'scopedCarryInIndex', entries: 'scopedCarryIn' };
const SPARSE_CARRY_IN = { kind: 'h', state: 'sparseCarryInIndex', entries: 'sparseCarryIn' };
const CARRY_INDEXES = [CARRY_IN, SCOPED_CARRY_IN, SPARSE_CARRY_IN];
const LRU = 't';
const DATE_BIAS = 1n << 53n;

function dateSubject(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && value.length <= 256 && /^[1-9][0-9]*$/.test(value) ? value : null;
}

const midpoint = (point, half) => point - point % (half * 2n) + half;
const nodeKey = (node) => node.toString(16).padStart(14, '0');
function carryKey(range, entry) {
  const split = entry.indexOf('\u0001');
  return [...range, entry.slice(0, split), entry.slice(split + 1)];
}

function carryEntries(fields, value, id) {
  const [start, end] = fields.map((field) => Date.parse(value[field]));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end) return [];
  const low = BigInt(start) + DATE_BIAS;
  const high = BigInt(end) + DATE_BIAS;
  // A shift spans its smallest binary time boundary. Store it once in each
  // endpoint order; a point lookup only needs boundaries on its own path.
  const half = 1n << BigInt((low ^ high).toString(2).length - 1);
  const node = nodeKey(midpoint(low, half));
  return [
    `start${node}\u0001${indexValues([start])}\u0000${id}`,
    `end${node}\u0001${indexValues([end])}\u0000${id}`,
  ];
}

const carryScopeKey = (index, subject) => `${index}:${subject}:`;
const matchesSparseRule = (rule, value) => value[rule.emptyField] == null && rule.values.includes(value[rule.field]);
function carryPostings(family, fields, value, id) {
  if (family === CARRY_IN) return carryEntries(fields, value, id);
  if (family === SPARSE_CARRY_IN) {
    return Object.entries(fields).flatMap(([index, rule]) => {
      if (!matchesSparseRule(rule, value)) return [];
      const scope = carryScopeKey(index, '');
      return carryEntries([rule.window.start, rule.window.end], value, id).map((entry) => scope + entry);
    });
  }
  return Object.entries(fields).flatMap(([index, [field, start, end]]) => {
    const subject = dateSubject(value[field]);
    if (subject === null) return [];
    const scope = carryScopeKey(index, subject);
    return carryEntries([start, end], value, id).map((entry) => scope + entry);
  });
}

// Normalized read rows, shared by selectors, never by authority checks.
function createReadProjection(maxEntries) {
  const snapshots = new Map();
  let size = 0;
  let count = 0;
  const clear = () => { snapshots.clear(); size = 0; count = 0; };
  const drop = (id) => {
    const entry = snapshots.get(id);
    if (!entry) return;
    size -= entry.bytes;
    count -= entry.rows.size + entry.scans.size;
    snapshots.delete(id);
  };
  function wrap(tx, store, epoch) {
    const id = JSON.stringify(store.key);
    const stamp = JSON.stringify([epoch, store.generation, store.revision, store.migration]);
    if (snapshots.get(id)?.stamp !== stamp) drop(id);
    const held = snapshots.get(id) || { stamp, rows: new Map(), scans: new Map(), bytes: 0 };
    snapshots.delete(id);
    snapshots.set(id, held);
    const keep = (map, key, value) => {
      if (snapshots.get(id) !== held) return;
      const json = JSON.stringify(value ?? null);
      const cost = bytes(key) + bytes(json);
      if (cost > 8 * 1024 * 1024) return;
      const old = map.get(key);
      if (old) { size -= old.cost; held.bytes -= old.cost; } else count += 1;
      map.set(key, { json, cost });
      size += cost;
      held.bytes += cost;
      while (size > 8 * 1024 * 1024 || count > maxEntries || snapshots.size > 64) drop(snapshots.keys().next().value);
    };
    const parsed = (entry) => (entry ? JSON.parse(entry.json) ?? undefined : undefined);
    const many = async (table, keys) => {
      if (table !== 'rows') return getMany(tx, table, keys);
      const ids = keys.map(key => JSON.stringify(key));
      const entries = ids.map(id => held.rows.get(id));
      const missing = [];
      entries.forEach((entry, index) => { if (!entry) missing.push(index); });
      if (!missing.length) return entries.map(parsed);
      const rows = await getMany(tx, table, missing.map(index => keys[index]));
      const answer = entries.map(parsed);
      rows.forEach((row, at) => {
        keep(held.rows, ids[missing[at]], row);
        answer[missing[at]] = row;
      });
      return answer;
    };
    return {
      ...tx,
      getMany: many,
      async scan(table, prefix, options) {
        if (table !== 'rows') return tx.scan(table, prefix, options);
        const key = JSON.stringify([prefix, options]);
        const answer = held.scans.get(key);
        if (answer) {
          const entries = JSON.parse(answer.json).map(rowKey => held.rows.get(JSON.stringify(rowKey)));
          if (entries.every(Boolean)) return entries.map(parsed);
        }
        const rows = await tx.scan(table, prefix, options);
        rows.forEach(row => keep(held.rows, JSON.stringify(row.key), row));
        keep(held.scans, key, rows.map(row => row.key));
        return rows;
      },
    };
  }
  return {
    wrap, clear, forget: (owner, namespace) => drop(JSON.stringify([owner, namespace])),
    forgetOwner(owner) {
      for (const id of snapshots.keys()) if (JSON.parse(id)[0] === owner) drop(id);
    },
  };
}

export function createHostStorePort({ database, backend = 'indexeddb', now = () => Date.now(), randomId = () => globalThis.crypto.randomUUID() } = {}) {
  if (!database?.transaction || !['indexeddb', 'capacitor_sqlite', 'electron_sqlite', 'volatile'].includes(backend)) throw storageError('unavailable');
  const handles = new Map();
  // Each browser row can occupy two projection entries, for metadata and body.
  const projection = createReadProjection(backend === 'indexeddb' ? 8192 : 4096);
  const reading = new Map();
  const ordered = database.ordered === true;
  function forget(id, handle) {
    projection.forget(handle.owner, handle.namespace);
    handles.delete(id);
    handleRegistry.delete(handle);
  }
  function getHandle(id) {
    const handle = typeof id === 'string' && handles.get(id);
    if (handle?.closed) forget(id, handle);
    if (!handle || handle.closed) throw storageError('retired');
    return handle;
  }
  async function current(tx, handle, expectedEpoch, { migrating = false } = {}) {
    if (handle.closed) throw storageError('retired');
    const owner = await tx.get('owners', handle.owner);
    const store = await tx.get('stores', [handle.owner, handle.namespace]);
    if (!owner || !store || owner.epoch !== expectedEpoch || owner.epoch !== handle.epoch
      || store.generation !== handle.generation || (!migrating && store.migration)) throw storageError('retired');
    return store;
  }
  function prefix(owner, namespace, generation, kind) { return [owner, namespace, generation, kind]; }
  function rowKey(owner, namespace, generation, kind, key) { return [owner, namespace, generation, kind, key]; }
  const storeIndexes = (store) => (store.preservedIndexes
    ? { ...store.indexes, ...store.preservedIndexes } : store.indexes || {});
  const derivedCurrent = (store, family) => store[family.revision] === store.revision;
  const derivedBuildCurrent = (store, family) => store[family.build]?.revision === store.revision;
  function bumpIndexedRevision(store) {
    const revision = next(store.revision);
    for (const family of DERIVED_INDEXES) {
      if (derivedCurrent(store, family)) store[family.revision] = revision;
      if (derivedBuildCurrent(store, family)) store[family.build].revision = revision;
    }
    for (const family of CARRY_INDEXES) {
      if (store[family.state]?.revision === store.revision) store[family.state].revision = revision;
    }
    store.revision = revision;
  }
  const preservedCurrent = (store) => store.preservedIndexRevision === store.revision;
  async function unlink(tx, store, generation, metadata, nextDerived = {}, nextCarry = {}) {
    const [owner, namespace] = store.key;
    for (const [name, encoded] of Object.entries(metadata.index || {})) {
      await tx.delete('rows', rowKey(owner, namespace, generation, INDEX, indexEntry(name, encoded, metadata.id)));
    }
    for (const family of DERIVED_INDEXES) {
      for (const [name, encoded] of Object.entries(metadata[family.entries] || {})) {
        const next = nextDerived[family.entries]?.[name];
        if (same(next, encoded)) continue;
        const kept = new Set(postingsOf(next));
        for (const posting of postingsOf(encoded)) {
          if (!kept.has(posting)) await tx.delete('rows', rowKey(owner, namespace, generation, family.kind, indexEntry(name, posting, metadata.id)));
        }
      }
    }
    for (const family of CARRY_INDEXES) {
      const range = prefix(owner, namespace, generation, family.kind);
      for (const entry of metadata[family.entries] || []) {
        if (!nextCarry[family.entries]?.includes(entry)) await tx.delete('rows', carryKey(range, entry));
      }
    }
    if (metadata.lru !== undefined) await tx.delete('rows', rowKey(owner, namespace, generation, LRU, metadata.lru));
  }
  function derivedEntries(family, indexes, value) {
    if (family === MEMBERSHIP_INDEX) {
      const entries = {};
      for (const [name, path] of Object.entries(indexes)) {
        const list = membershipList(value, path);
        if (!list) continue;
        if (!Array.isArray(list) || list.length > MEMBERSHIP_VALUES) {
          entries[name] = [UNINDEXED_MEMBERSHIP];
          continue;
        }
        if (!list.length) continue;
        try { entries[name] = [...new Set(list.map((item) => indexValues([String(item)])))]; }
        catch (_) { entries[name] = [UNINDEXED_MEMBERSHIP]; }
      }
      return entries;
    }
    if (family === SPARSE_INDEX) {
      const entries = {};
      for (const [name, rule] of Object.entries(indexes)) {
        if (!matchesSparseRule(rule, value)) continue;
        if (!rule.window) entries[name] = '';
        else {
          const start = Date.parse(value[rule.window.start]);
          if (Number.isFinite(start)) entries[name] = indexValues([start]);
        }
      }
      return entries;
    }
    if (family === LOOKUP_INDEX || family === COMPOUND_LOOKUP_INDEX) {
      const postings = {};
      for (const [name, fields] of Object.entries(indexes)) {
        const parts = fields.map((field) => value[field]);
        if (parts.some((part) => part == null)) continue;
        try { postings[name] = indexValues(parts.map(String)); } catch (_) { /* Unqueryable ID. */ }
      }
      return postings;
    }
    const dates = {};
    for (const [name, fields] of Object.entries(indexes)) {
      const time = Date.parse(value?.[fields.at(-1)]);
      if (!Number.isFinite(time)) continue;
      if (fields.length === 1) {
        dates[name] = indexValues([time]);
      } else {
        const subject = dateSubject(value?.[fields[0]]);
        if (subject !== null) dates[name] = indexValues([subject, time]);
      }
    }
    return dates;
  }
  async function linkDerived(tx, store, generation, id, family, dates, previousDates = {}) {
    const [owner, namespace] = store.key;
    for (const [name, encoded] of Object.entries(dates)) {
      if (same(previousDates[name], encoded)) continue;
      const prior = new Set(postingsOf(previousDates[name]));
      for (const posting of postingsOf(encoded)) {
        if (!prior.has(posting)) await tx.put('rows', { key: rowKey(owner, namespace, generation, family.kind, indexEntry(name, posting, id)), target: id });
      }
    }
  }
  async function linkCarryIn(tx, store, generation, id, family, entries, previous = []) {
    const range = prefix(...store.key, generation, family.kind);
    for (const entry of entries) {
      if (!previous.includes(entry)) await tx.put('rows', { key: carryKey(range, entry), target: id });
    }
  }
  async function advanceCarryIn(tx, store, family, fields) {
    const changed = store[family.state] && !same(store[family.state].fields, fields);
    if (changed && family !== SPARSE_CARRY_IN) throw storageError('unavailable');
    if (changed || store[family.state]?.revision !== store.revision) {
      store[family.state] = { fields, revision: store.revision, cursor: null, ready: false, clearing: true };
    }
    const index = store[family.state];
    if (index.ready) return true;
    if (index.clearing) {
      const prior = await tx.scan('rows', prefix(...store.key, store.generation, family.kind), { limit: SCAN + 1 });
      for (const row of prior.slice(0, SCAN)) await tx.delete('rows', row.key);
      index.clearing = prior.length > SCAN;
      if (index.clearing) {
        await tx.put('stores', store);
        return false;
      }
    }
    const metadata = await tx.scan('rows', prefix(...store.key, store.generation, META), { after: index.cursor, limit: SCAN + 1 });
    const batch = metadata.slice(0, SCAN);
    const bodies = await getMany(tx, 'rows', batch.map((row) => rowKey(...store.key, store.generation, BODY, row.id)));
    const writer = rowWriter(tx, ordered);
    for (const [at, row] of batch.entries()) {
      if (typeof bodies[at]?.json !== 'string') throw storageError('read-failed');
      const entries = carryPostings(family, fields, JSON.parse(bodies[at].json), row.id);
      await linkCarryIn(writer.tx, store, store.generation, row.id, family, entries);
      if (entries.length) row[family.entries] = entries;
      else delete row[family.entries];
      await writer.tx.put('rows', row);
    }
    await writer.settle();
    index.ready = metadata.length <= SCAN;
    index.cursor = index.ready ? null : batch.at(-1).id;
    await tx.put('stores', store);
    return index.ready;
  }
  async function carryInPage(tx, handle, store, input, family, fields, scope) {
    const { lower, limit, afterKey } = input;
    let cursor = null;
    if (afterKey != null) {
      try { cursor = JSON.parse(afterKey); } catch (_) { throw storageError('unserializable'); }
      if (!Array.isArray(cursor) || cursor.length !== (scope ? 5 : 4) || (scope && cursor[4] !== scope)
        || cursor[0] !== lower || !integer(cursor[1])
        || !integer(cursor[2]) || cursor[2] > 53 || typeof cursor[3] !== 'string') throw storageError('unserializable');
      if (cursor[1] !== store.revision) throw storageError('conflict');
    }
    if (!await advanceCarryIn(tx, store, family, fields)) return readFailure(scope ? 'index-building' : 'unavailable');
    const range = prefix(handle.owner, handle.namespace, store.generation, family.kind);
    const point = BigInt(lower) + DATE_BIAS;
    const time = indexValues([lower]);
    const entries = [];
    for (let level = cursor?.[2] ?? 0; level <= 53 && entries.length <= limit; level += 1) {
      const node = midpoint(point, 1n << BigInt(level));
      const early = point < node;
      const head = `${scope}${early ? 'start' : 'end'}${nodeKey(node)}`;
      const resumed = cursor?.[2] === level ? cursor[3] : null;
      if (resumed !== null && !/^n[0-9a-f]{16}\u0000[\s\S]+$/.test(resumed)) throw storageError('unserializable');
      const page = await tx.scan('rows', [...range, head], { after: resumed ?? (early ? null : time), limit: limit + 1 - entries.length });
      for (const entry of page) {
        const key = entry.key[5];
        if (early && key >= time) break;
        const position = [lower, store.revision, level, key];
        if (scope) position.push(scope);
        entries.push({ id: entry.target, cursor: JSON.stringify(position) });
      }
    }
    const rows = await getMany(tx, 'rows', entries.map(({ id }) => rowKey(handle.owner, handle.namespace, store.generation, META, id)));
    if (rows.some((row) => !row)) throw storageError('read-failed');
    return readRows(tx, handle, store, rows.map((row, i) => ({ ...row, cursor: entries[i].cursor })), {
      limit, keyed: false, metadataOnly: false, cursorOf: (row) => row.cursor, includeAged: input.includeAged === true,
    });
  }
  async function ensureDerivedIndexes(tx, store, family, indexes) {
    const sameIndexes = same(store[family.indexes], indexes);
    if (derivedCurrent(store, family) && sameIndexes) return true;
    const [owner, namespace] = store.key;
    const { generation } = store;
    if (!derivedBuildCurrent(store, family) || !sameIndexes) {
      store[family.indexes] = indexes;
      store[family.revision] = null;
      store[family.build] = { revision: store.revision, after: null, clearing: true };
    }
    const build = store[family.build];
    const writer = rowWriter(tx, ordered);
    if (build.clearing) {
      const prior = await tx.scan('rows', prefix(owner, namespace, generation, family.kind), { limit: SCAN + 1 });
      for (const row of prior.slice(0, SCAN)) await writer.tx.delete('rows', row.key);
      await writer.settle();
      build.clearing = prior.length > SCAN;
      if (prior.length) {
        await tx.put('stores', store);
        return false;
      }
    }
    const limit = family === MEMBERSHIP_INDEX ? MEMBERSHIP_BATCH : SCAN;
    const page = await tx.scan('rows', prefix(owner, namespace, generation, META), { after: build.after, limit: limit + 1 });
    const batch = page.slice(0, limit);
    const bodies = await getMany(tx, 'rows', batch.map((row) => rowKey(owner, namespace, generation, BODY, row.id)));
    for (const [at, metadata] of batch.entries()) {
      if (typeof bodies[at]?.json !== 'string') throw storageError('read-failed');
      const dates = derivedEntries(family, indexes, JSON.parse(bodies[at].json));
      await linkDerived(writer.tx, store, generation, metadata.id, family, dates);
      if (Object.keys(dates).length) metadata[family.entries] = dates;
      else delete metadata[family.entries];
      await writer.tx.put('rows', metadata);
    }
    await writer.settle();
    if (page.length > limit) {
      build.after = batch.at(-1).id;
      await tx.put('stores', store);
      return false;
    }
    // Rebuilds touch only derived entries and metadata. Other handles see the new revision.
    const hadPreserved = preservedCurrent(store);
    bumpIndexedRevision(store);
    store[family.revision] = store.revision;
    if (hadPreserved) store.preservedIndexRevision = store.revision;
    delete store[family.build];
    await tx.put('stores', store);
    return true;
  }
  async function ensurePreservedIndexes(tx, store, indexes) {
    if (preservedCurrent(store) && same(store.preservedIndexes, indexes)) return;
    const columns = Object.entries(indexes);
    const [owner, namespace] = store.key;
    const { generation } = store;
    const metadataPrefix = prefix(owner, namespace, generation, META);
    let after = null;
    do {
      const page = await tx.scan('rows', metadataPrefix, { after, limit: SCAN + 1 });
      const batch = page.slice(0, SCAN);
      const bodies = await getMany(tx, 'rows', batch.map((row) => rowKey(owner, namespace, generation, BODY, row.id)));
      const writer = rowWriter(tx, ordered);
      for (const [at, row] of batch.entries()) {
        if (typeof bodies[at]?.json !== 'string') throw storageError('read-failed');
        const value = JSON.parse(bodies[at].json);
        const index = { ...row.index };
        for (const [name, fields] of columns) {
          const encoded = indexedValues(fields, value);
          if (same(index[name], encoded)) continue;
          if (index[name]) {
            await writer.tx.delete('rows', rowKey(owner, namespace, generation, INDEX, indexEntry(name, index[name], row.id)));
            delete index[name];
          }
          if (encoded === null) continue;
          index[name] = encoded;
          await writer.tx.put('rows', { key: rowKey(owner, namespace, generation, INDEX, indexEntry(name, encoded, row.id)), target: row.id });
        }
        await writer.tx.put('rows', { ...row, index });
      }
      await writer.settle();
      after = page.length > SCAN ? batch.at(-1).id : null;
    } while (after !== null);
    store.preservedIndexes = indexes;
    bumpIndexedRevision(store);
    store.preservedIndexRevision = store.revision;
    await tx.put('stores', store);
  }
  async function link(tx, store, generation, id, value, updatedAt, dirty) {
    const [owner, namespace] = store.key;
    const index = {};
    for (const [name, fields] of Object.entries(storeIndexes(store))) {
      const encoded = indexedValues(fields, value);
      if (encoded === null) continue;
      index[name] = encoded;
      await tx.put('rows', { key: rowKey(owner, namespace, generation, INDEX, indexEntry(name, encoded, id)), target: id });
    }
    let lru;
    if (store.evict === 'lru' && !dirty) {
      lru = lruEntry(updatedAt, id);
      await tx.put('rows', { key: rowKey(owner, namespace, generation, LRU, lru), target: id });
    }
    return { index, lru };
  }
  async function discard(tx, store, metadata, { count = true } = {}) {
    const [owner, namespace] = store.key;
    await unlink(tx, store, store.generation, metadata);
    await tx.delete('rows', metadata.key);
    await tx.delete('rows', rowKey(owner, namespace, store.generation, BODY, metadata.id));
    if (!count) return;
    store.rowCount -= 1;
    store.bytes -= metadata.bytes;
    if (metadata.dirty) store.dirtyCount = Math.max(0, (store.dirtyCount || 0) - 1);
  }
  // A store declared without write times keeps no clock reading on itself or its rows.
  const stamp = (store) => (store?.noWriteTimes ? 0 : now());
  async function writeRow(tx, store, generation, { key, value, json }, old, { syncedAt } = {}) {
    const [owner, namespace] = store.key;
    // A key written again after removal never takes a revision it held.
    const revision = next(Math.max(old?.revision || 0, store.revision || 0));
    const valueBytes = bytes(json);
    const wireBytes = bytes({ key, value, revision, bytes: valueBytes });
    const updatedAt = stamp(store);
    const dirty = !!value._dirty;
    const dates = {};
    for (const family of DERIVED_INDEXES) {
      if (!derivedCurrent(store, family) && !(derivedBuildCurrent(store, family) && !store[family.build].clearing)) continue;
      const entries = derivedEntries(family, store[family.indexes], value);
      if (Object.keys(entries).length) dates[family.entries] = entries;
    }
    const carry = {};
    for (const family of CARRY_INDEXES) {
      const index = store[family.state];
      if (index?.revision !== store.revision || index.clearing) continue;
      const entries = carryPostings(family, index.fields, value, key);
      if (entries.length) carry[family.entries] = entries;
    }
    if (old) await unlink(tx, store, generation, old, dates, carry);
    const links = await link(tx, store, generation, key, value, updatedAt, dirty);
    for (const family of DERIVED_INDEXES) {
      if (dates[family.entries]) await linkDerived(tx, store, generation, key, family, dates[family.entries], old?.[family.entries]);
    }
    for (const family of CARRY_INDEXES) {
      if (carry[family.entries]) await linkCarryIn(tx, store, generation, key, family, carry[family.entries], old?.[family.entries]);
    }
    await tx.put('rows', { key: rowKey(owner, namespace, generation, META, key), id: key, revision, bytes: valueBytes, wireBytes, dirty, updatedAt,
      ...(Object.keys(links.index).length ? { index: links.index } : {}), ...(links.lru !== undefined ? { lru: links.lru } : {}),
      ...dates,
      ...carry,
      ...(syncedAt !== undefined ? { syncedAt } : {}) });
    await tx.put('rows', { key: rowKey(owner, namespace, generation, BODY, key), json });
    return { valueBytes, dirty };
  }
  async function purgeOwner(tx, ownerKey) {
    const owner = await tx.get('owners', ownerKey);
    if (!owner) return;
    await tx.put('owners', { ...owner, epoch: next(owner.epoch) });
    await tx.deletePrefix('rows', [ownerKey]);
    await tx.deletePrefix('stores', [ownerKey]);
  }
  async function cacheCapacity(tx, target, targetBytes) {
    if (target.policy !== 'ordinary_chat_fragments') return;
    const stored = await tx.byIndex('stores', 'policy', 'ordinary_chat_fragments', 22);
    const others = stored.filter((row) => JSON.stringify(row.key) !== JSON.stringify(target.key)).sort((a, b) => a.touchedAt - b.touchedAt);
    let total = targetBytes + others.reduce((sum, row) => sum + row.bytes, 0);
    let count = others.length + 1;
    while ((total > 64 * 1024 * 1024 || count > 20) && others.length) {
      const evicted = others.shift();
      const siblings = await tx.scan('stores', [evicted.key[0]], { limit: 2 });
      if (siblings.some((row) => row.policy !== 'ordinary_chat_fragments')) throw storageError('quota');
      await purgeOwner(tx, evicted.key[0]);
      total -= evicted.bytes;
      count -= 1;
    }
    if (total > 64 * 1024 * 1024 || count > 20) throw storageError('quota');
  }
  // Least recently written first; never dirty, never a row this commit writes.
  async function lruVictims(tx, store, protect, wanted) {
    const [owner, namespace] = store.key;
    const victims = [];
    let after = null;
    while (victims.length < wanted) {
      const entries = await tx.scan('rows', prefix(owner, namespace, store.generation, LRU), { after, limit: SCAN + 1 });
      for (const entry of entries.slice(0, SCAN)) {
        if (victims.length >= wanted) break;
        if (protect.has(entry.target)) continue;
        const metadata = await tx.get('rows', rowKey(owner, namespace, store.generation, META, entry.target));
        if (metadata && !metadata.dirty) victims.push({ metadata, updatedAt: metadata.updatedAt });
      }
      if (entries.length <= SCAN) break;
      after = entries[SCAN - 1].key[4];
    }
    return victims;
  }
  async function domainSiblings(tx, store) {
    const [owner] = store.key;
    return (await tx.scan('stores', [owner], { limit: 1001 }))
      .filter((row) => row.evict === 'lru' && row.policy === 'cache' && row.domain === store.domain && !same(row.key, store.key));
  }
  const heldBytes = (row) => (row.migration ? Math.max(row.bytes, row.migration.bytes || 0) : row.bytes);
  // Authored rows are never candidates, so drafts and the outbox are never evicted.
  async function domainCapacity(tx, store, projectedBytes, protect, evicted) {
    const own = { rows: 0, bytes: 0 };
    if (store.evict !== 'lru' || store.domainMaxBytes === null || store.domainMaxBytes === undefined) return own;
    const siblings = await domainSiblings(tx, store);
    const members = siblings.filter((row) => !row.migration);
    let total = siblings.reduce((sum, row) => sum + heldBytes(row), 0) + projectedBytes;
    const touched = new Set();
    const removed = new Set();
    for (let round = 0; total > store.domainMaxBytes && round < 20; round += 1) {
      const heads = [];
      for (const member of [store, ...members]) {
        const victims = await lruVictims(tx, member, member === store ? protect : new Set(), SCAN);
        victims.filter((victim) => !removed.has(JSON.stringify([member.key, victim.metadata.id])))
          .forEach((victim) => heads.push({ member, ...victim }));
      }
      if (!heads.length) break;
      heads.sort((a, b) => a.updatedAt - b.updatedAt);
      for (const victim of heads) {
        if (total <= store.domainMaxBytes) break;
        const isOwn = victim.member === store;
        await discard(tx, victim.member, victim.metadata, { count: !isOwn });
        removed.add(JSON.stringify([victim.member.key, victim.metadata.id]));
        total -= victim.metadata.bytes;
        if (isOwn) { own.rows += 1; own.bytes += victim.metadata.bytes; } else touched.add(victim.member);
        evicted.push({ label: victim.member.label, key: victim.metadata.id });
      }
    }
    for (const member of touched) {
      member.revision = next(member.revision);
      await tx.put('stores', member);
    }
    if (total > store.domainMaxBytes) throw storageError('quota');
    return own;
  }
  async function migrationCapacity(tx, store, projectedBytes, maxBytes) {
    if (maxBytes !== null && maxBytes !== undefined && projectedBytes > maxBytes) throw storageError('quota');
    if (store.evict !== 'lru' || store.domainMaxBytes === null || store.domainMaxBytes === undefined) return;
    const total = (await domainSiblings(tx, store)).reduce((sum, row) => sum + heldBytes(row), 0) + projectedBytes;
    if (total > store.domainMaxBytes) throw storageError('quota');
  }
  async function wholeReadRefusal(tx, handle, store, input) {
    const limits = input.wholeReadLimits;
    if (!limits || !integer(store.rowCount) || !integer(store.bytes)
      || (store.rowCount <= limits.rows && store.bytes <= limits.bytes)) return null;
    const proof = {
      epoch: handle.epoch, storeRevision: store.revision, rows: [], nextKey: null, wholeReadRefusal: true, expiresAt: null,
    };
    const ageLimit = handle.options.limits.maxAgeMs;
    if (input.includeAged || handle.options.policy === 'authored' || ageLimit === null || store.rowCount === store.dirtyCount) return proof;
    if (store.evict !== 'lru') return null;
    // A visible read can use the committed totals while even the oldest clean row is eligible.
    const [owner, namespace] = store.key;
    const [oldest] = await tx.scan('rows', prefix(owner, namespace, store.generation, LRU), { limit: 1 });
    if (!oldest) return null;
    const metadata = await tx.get('rows', rowKey(owner, namespace, store.generation, META, oldest.target));
    if (!metadata || metadata.dirty || metadata.lru !== oldest.key[4]) return null;
    const expiresAt = Math.min(metadata.updatedAt + ageLimit, Number.MAX_SAFE_INTEGER);
    return Number.isSafeInteger(expiresAt) && expiresAt > now() ? { ...proof, expiresAt } : null;
  }
  async function readRows(tx, handle, store, metadata, {
    limit, keyed, metadataOnly, cursorOf, includeAged = false, includeExpiry = false, tailCursor = null,
  }) {
    const result = {
      epoch: handle.epoch, storeRevision: store.revision, rows: [], nextKey: tailCursor,
      ...(includeExpiry ? { expiresAt: Number.MAX_SAFE_INTEGER } : {}),
    };
    const ageLimit = includeAged || handle.options.policy === 'authored' ? null : handle.options.limits.maxAgeMs;
    let earliest = Infinity;
    const included = [];
    let scanned = 0;
    let lastScanned = null;
    let encodedBytes = bytes(result);
    const tailBytes = tailCursor === null ? 4 : bytes(JSON.stringify(tailCursor));
    for (const row of metadata) {
      if (scanned >= limit) break;
      if (!row) { scanned += 1; continue; }
      const expiresAt = ageLimit === null || row.dirty ? Infinity : row.updatedAt + ageLimit;
      if (expiresAt !== Infinity && expiresAt <= now()) {
        scanned += 1;
        lastScanned = cursorOf(row);
        continue;
      }
      const rowBytes = metadataOnly ? bytes({ key: row.id, value: null, revision: row.revision, bytes: row.bytes }) : row.wireBytes;
      if (!integer(rowBytes)) throw storageError('read-failed');
      const continuationBytes = keyed ? 0 : bytes(JSON.stringify(cursorOf(row))) - tailBytes;
      if (encodedBytes + rowBytes + (included.length ? 1 : 0) + Math.max(0, continuationBytes) > MAX_READ_BYTES) {
        if (keyed || !scanned) throw storageError('payload-capacity');
        break;
      }
      encodedBytes += rowBytes + (included.length ? 1 : 0);
      included.push(row);
      if (includeExpiry) earliest = Math.min(earliest, expiresAt);
      scanned += 1;
      lastScanned = cursorOf(row);
    }
    if (includeExpiry) result.expiresAt = Number.isFinite(earliest) ? Math.min(earliest, Number.MAX_SAFE_INTEGER) : null;
    if (!keyed && scanned < metadata.length) result.nextKey = lastScanned;
    const [owner, namespace] = [handle.owner, handle.namespace];
    const bodies = metadataOnly ? []
      : await getMany(tx, 'rows', included.map((row) => rowKey(owner, namespace, store.generation, BODY, row.id)));
    for (const [index, row] of included.entries()) {
      let value = null;
      if (!metadataOnly) {
        const body = bodies[index];
        if (!body || typeof body.json !== 'string') throw storageError('read-failed');
        try { value = JSON.parse(body.json); } catch (_) { throw storageError('read-failed'); }
      }
      result.rows.push({ key: row.id, value, revision: row.revision, bytes: row.bytes });
    }
    return result;
  }

  async function overflowMembershipPage(tx, store, { index, afterKey, headPrefix, path, value }) {
    if (afterKey != null && !afterKey.startsWith(headPrefix)) throw storageError('unserializable');
    const [owner, namespace] = store.key;
    const { generation } = store;
    const range = prefix(owner, namespace, generation, MEMBERSHIP_INDEX.kind);
    const bucket = indexEntry(index, UNINDEXED_MEMBERSHIP, '');
    const after = afterKey == null ? bucket.slice(0, -1) : bucket + afterKey.slice(headPrefix.length);
    const page = (await tx.scan('rows', range, { after, limit: MEMBERSHIP_OVERFLOW_PAGE + 1 }))
      .filter((entry) => entry.key[4].startsWith(bucket));
    if (!page.length) return { matches: [], through: null };
    const metadata = await getMany(tx, 'rows', page.slice(0, MEMBERSHIP_OVERFLOW_PAGE)
      .map(({ target }) => rowKey(owner, namespace, generation, META, target)));
    const batch = [];
    let bodyBytes = 0;
    for (const row of metadata) {
      if (!integer(row?.bytes)) throw storageError('read-failed');
      bodyBytes += row.bytes;
      if (bodyBytes > MAX_READ_BYTES) break;
      batch.push(row);
    }
    if (!batch.length) throw storageError('payload-capacity');
    const bodies = await getMany(tx, 'rows', batch.map(({ id }) => rowKey(owner, namespace, generation, BODY, id)));
    const matches = [];
    for (const [offset, { id }] of batch.entries()) {
      if (typeof bodies[offset]?.json !== 'string') throw storageError('read-failed');
      const list = membershipList(JSON.parse(bodies[offset].json), path);
      if (!Array.isArray(list)) throw storageError('unavailable');
      if (list.some((part) => String(part) === value)) matches.push({ key: [...range, headPrefix + id], target: id });
    }
    // Regular postings past this key wait until all preceding overflow rows have been checked.
    const through = batch.length < page.length ? headPrefix + batch.at(-1).id : null;
    return { matches, through };
  }
  async function principalStores(tx, selector) {
    const matchesSubject = retirementMatcher(selector);
    const principal = JSON.stringify([selector.authorityOrigin, selector.viewerId]);
    const stores = [];
    await tx.eachIndex('owners', 'principal', principal, async (owner) => {
      if (!matchesSubject(owner.identity.subjectKey)) return;
      const rows = await tx.scan('stores', [owner.key], { limit: 1001 });
      rows.forEach((row) => stores.push({ owner, store: row }));
    });
    return stores;
  }
  async function selectedStore(tx, selector, id) {
    let wanted;
    try { wanted = JSON.parse(id); } catch (_) { throw storageError('unserializable'); }
    const found = (await principalStores(tx, selector)).find(({ store }) => same(store.key, wanted));
    if (!found) throw storageError('retired');
    return found;
  }
  async function scanMetadata(tx, store, visit) {
    const [owner, namespace] = store.key;
    let after = null;
    for (;;) {
      const rows = await tx.scan('rows', prefix(owner, namespace, store.generation, META), { after, limit: SCAN + 1 });
      for (const row of rows.slice(0, SCAN)) { if (await visit(row) === false) return; }
      if (rows.length <= SCAN) return;
      after = rows[SCAN - 1].id;
    }
  }
  function describe(owner, store) {
    const { identity } = owner;
    const [, storeName] = JSON.parse(store.key[1]);
    const label = store.label || namespaceLabel({ mpId: identity.mpId, storeName, policy: store.policy });
    return {
      id: JSON.stringify(store.key), label, domain: labelDomain(label), policy: store.policy,
      accountType: identity.accountType, accountId: identity.accountId, tenantId: identity.tenantId,
      subjectKey: identity.subjectKey ?? null,
      schemaVersion: store.schemaVersion, rowCount: store.rowCount, bytes: store.bytes,
      dirtyCount: store.dirtyCount ?? null, touchedAt: store.touchedAt ?? null, syncedAt: store.syncedAt ?? null,
      evict: store.evict || 'none', indexes: Object.keys(storeIndexes(store)), migrating: !!store.migration,
    };
  }
  const port = {
    version: HOST_STORE_VERSION,
    features: HOST_STORE_FEATURES,
    openHandles() { return handles.size; },
    async open(input) {
      const identity = validateOpen(input);
      const frozen = clone(input);
      const handle = { ...identity, options: frozen, closed: false, port };
      const state = await database.transaction('readwrite', async (tx) => {
        let owner = await tx.get('owners', identity.owner);
        if (input.expectedEpoch !== undefined && owner?.epoch !== input.expectedEpoch) throw storageError('retired');
        if (!owner) { owner = { key: identity.owner, epoch: 0, principal: JSON.stringify([input.identity.authorityOrigin, input.identity.viewerId]), identity: clone(input.identity) }; await tx.put('owners', owner); }
        const key = [identity.owner, identity.namespace];
        if (input.policy === 'ordinary_chat_fragments') {
          const siblings = await tx.scan('stores', [identity.owner], { limit: 2 });
          if (siblings.some((row) => JSON.stringify(row.key) !== JSON.stringify(key))) throw storageError('unserializable');
        }
        const label = namespaceLabel({ mpId: input.identity.mpId, storeName: input.storeName, policy: input.policy });
        let store = await tx.get('stores', key);
        const heldIndexes = store?.indexes || {};
        const preserve = input.preserveCacheIndexes === true;
        // Keep the base declaration readable by engines that ignore the extra index registry.
        const indexes = preserve ? heldIndexes : identity.indexes;
        const declared = { indexes, evict: identity.evict, domainMaxBytes: identity.domainMaxBytes, label, domain: labelDomain(label) };
        let migration = null;
        const schemaFingerprint = input.schemaFingerprint ?? null;
        const downgrade = !!store && store.schemaVersion > input.schemaVersion;
        if (store && (store.policy !== input.policy || (downgrade && schemaFingerprint === null))) throw storageError('unavailable');
        if (store && store.dirtyCount === undefined) {
          let dirty = 0;
          await scanMetadata(tx, store, (metadata) => { if (metadata.dirty) dirty += 1; });
          store.dirtyCount = dirty;
        }
        const schemaChanged = !!store && schemaFingerprint !== null && (store.schemaFingerprint ?? null) !== null
          && store.schemaFingerprint !== schemaFingerprint;
        const versionChanged = !!store && store.schemaVersion !== input.schemaVersion;
        if (preserve && (!indexSubset(heldIndexes, identity.indexes) || !indexSubset(store?.preservedIndexes || {}, identity.indexes))) {
          throw storageError('unavailable');
        }
        const extra = preserve ? Object.fromEntries(Object.entries(identity.indexes).filter(([name]) => !Object.hasOwn(indexes, name))) : null;
        const reshaped = store && (!same(heldIndexes, indexes) || (store.evict || 'none') !== declared.evict);
        const source = store?.schemaFingerprint ? { fromFingerprint: store.schemaFingerprint } : {};
        if (store && input.policy === 'authored' && (versionChanged || store.migration || schemaChanged || reshaped)) {
          // Authored and unsent rows are never dropped: the caller migrates them.
          migration = { from: store.schemaVersion, to: input.schemaVersion, ...source };
        } else if (store && (store.migration || (input.policy !== 'authored' && (store.fingerprint !== input.cacheFingerprint
          || versionChanged || reshaped || schemaChanged)))) {
          if (store.migration || (store.dirtyCount ?? 0) > 0) {
            const grant = store.fingerprint !== input.cacheFingerprint
              ? { cacheFingerprintChanged: true, fromCacheFingerprint: store.fingerprint ?? null } : {};
            migration = { from: store.schemaVersion, to: input.schemaVersion, ...source, ...grant };
          } else {
            await tx.deletePrefix('rows', [identity.owner, identity.namespace]);
            store = { ...store, generation: next(store.generation), revision: next(store.revision), rowCount: 0, bytes: 0, dirtyCount: 0,
              fingerprint: input.cacheFingerprint, schemaVersion: input.schemaVersion, schemaFingerprint, migration: null,
              preservedIndexes: {}, preservedIndexRevision: null, ...declared };
          }
        }
        if (store && !migration && schemaFingerprint !== null && store.schemaFingerprint !== schemaFingerprint) store.schemaFingerprint = schemaFingerprint;
        if (!store) {
          store = { key, generation: 0, revision: 0, rowCount: 0, bytes: 0, dirtyCount: 0,
            schemaVersion: input.schemaVersion, policy: input.policy, fingerprint: input.cacheFingerprint, schemaFingerprint, ...declared };
          for (const family of DERIVED_INDEXES) {
            if (Object.keys(identity[family.indexes]).length) {
              store[family.indexes] = identity[family.indexes];
              store[family.revision] = 0;
            }
          }
          if (identity.carryInIndex) store.carryInIndex = { fields: identity.carryInIndex, revision: 0, cursor: null, ready: true };
          if (Object.keys(identity.scopedCarryInIndexes).length) {
            store.scopedCarryInIndex = { fields: identity.scopedCarryInIndexes, revision: 0, cursor: null, ready: true };
          }
          if (Object.keys(identity.sparseCarryInIndexes).length) {
            store.sparseCarryInIndex = { fields: identity.sparseCarryInIndexes, revision: 0, cursor: null, ready: true };
          }
        } else if (!migration) Object.assign(store, { domainMaxBytes: declared.domainMaxBytes, label, domain: declared.domain });
        if (!migration && extra && Object.keys(extra).length) await ensurePreservedIndexes(tx, store, extra);
        if (identity.writeTimes === false) store.noWriteTimes = true; else delete store.noWriteTimes;
        store.touchedAt = stamp(store);
        await cacheCapacity(tx, store, store.bytes);
        await tx.put('stores', store);
        return { epoch: owner.epoch, generation: store.generation, storeRevision: store.revision, migration };
      });
      Object.assign(handle, state);
      const id = randomId();
      if (typeof id !== 'string' || !id || id.length > 128 || handles.has(id)) throw storageError('unavailable');
      handles.set(id, handle);
      handleRegistry.add(handle);
      return { handle: id, backend, durable: backend !== 'volatile', epoch: state.epoch, storeRevision: state.storeRevision,
        ...(state.migration ? { migration: state.migration } : {}) };
    },
    async read(input) {
      if (!validateRead(input)) return readFailure('unserializable');
      try {
        const handle = getHandle(input.handle);
        return await database.transaction('readonly', async (transaction) => {
          let tx = transaction;
          const store = await current(tx, handle, input.expectedEpoch, { migrating: !!handle.migration });
          if (input.wholeReadLimits) {
            const bound = await wholeReadRefusal(tx, handle, store, input);
            if (handle.closed) throw storageError('retired');
            if (bound) return bound;
          }
          tx = projection.wrap(tx, store, handle.epoch);
          const metadata = input.keys ? (await getMany(tx, 'rows', input.keys.map((key) => rowKey(handle.owner, handle.namespace, store.generation, META, key)))).filter(Boolean)
            : await tx.scan('rows', prefix(handle.owner, handle.namespace, store.generation, META), { after: input.afterKey, limit: input.limit + 1 });
          const result = await readRows(tx, handle, store, metadata, { limit: input.keys ? MAX_ROWS : input.limit, keyed: !!input.keys,
            metadataOnly: !!input.metadataOnly, cursorOf: (row) => row.id,
            includeAged: input.includeAged === true, includeExpiry: input.includeExpiry === true });
          if (handle.closed) throw storageError('retired');
          return result;
        });
      } catch (error) {
        const handle = handles.get(input.handle);
        if (handle) projection.forget(handle.owner, handle.namespace);
        return readFailure(failureReason(error, 'read-failed'));
      }
    },
    async query(input) {
      if (!validateQuery(input)) return readFailure('unserializable');
      try {
        const handle = getHandle(input.handle);
        const scopedCarry = Object.hasOwn(handle.scopedCarryInIndexes, input.index);
        const sparseCarry = Object.hasOwn(handle.sparseCarryInIndexes, input.index);
        if (scopedCarry || sparseCarry || (handle.carryInIndex && input.index === 'carryIn')) {
          const subject = scopedCarry && input.prefix?.length === 1 ? dateSubject(input.prefix[0]) : null;
          if (!Number.isSafeInteger(input.lower) || Math.abs(input.lower) > 8.64e15 || Object.hasOwn(input, 'equals')
            || Object.hasOwn(input, 'upper') || (scopedCarry ? subject === null : Object.hasOwn(input, 'prefix'))) {
            throw storageError('unserializable');
          }
          const family = sparseCarry ? SPARSE_CARRY_IN : scopedCarry ? SCOPED_CARRY_IN : CARRY_IN;
          const fields = sparseCarry ? handle.sparseCarryInIndexes : scopedCarry ? handle.scopedCarryInIndexes : handle.carryInIndex;
          const scope = sparseCarry ? carryScopeKey(input.index, '') : scopedCarry ? carryScopeKey(input.index, subject) : '';
          return await database.transaction('readwrite', async (tx) => {
            const store = await current(tx, handle, input.expectedEpoch);
            const result = await carryInPage(tx, handle, store, input, family, fields, scope);
            if (handle.closed) throw storageError('retired');
            return result;
          });
        }
        const derivedIndex = DERIVED_INDEXES.find((family) => Object.hasOwn(handle[family.indexes], input.index));
        const preserved = handle.options.preserveCacheIndexes === true && Object.hasOwn(handle.indexes, input.index);
        return await database.transaction(derivedIndex || preserved ? 'readwrite' : 'readonly', async (transaction) => {
          let tx = transaction;
          const store = await current(tx, handle, input.expectedEpoch);
          const indexedFields = derivedIndex ? handle[derivedIndex.indexes][input.index] : (preserved ? storeIndexes(store) : store.indexes || {})[input.index];
          const fields = derivedIndex === SPARSE_INDEX ? (indexedFields.window ? [indexedFields.window.start] : []) : indexedFields;
          const membership = derivedIndex === MEMBERSHIP_INDEX;
          const width = membership ? 1 : fields?.length;
          let head = input.equals || input.prefix || [];
          const bounded = Object.hasOwn(input, 'lower') || Object.hasOwn(input, 'upper');
          if (!fields || head.length > width || (input.equals && head.length !== width)
            || (bounded && head.length >= width)) throw storageError('unserializable');
          const exactLookup = membership || derivedIndex === LOOKUP_INDEX || derivedIndex === COMPOUND_LOOKUP_INDEX;
          if (exactLookup) {
            if (!input.equals || head.some((part) => !['string', 'number', 'boolean'].includes(typeof part)
              || (typeof part === 'number' && !Number.isFinite(part)))) throw storageError('unserializable');
            head = head.map(String);
          }
          if (derivedIndex === COMPOUND_DATE_INDEX) {
            const subject = dateSubject(head[0]);
            if (subject === null) throw storageError('unserializable');
            head = [subject, ...head.slice(1)];
          }
          const dateHead = derivedIndex === COMPOUND_DATE_INDEX ? head.slice(1) : head;
          if (derivedIndex && !exactLookup && (!dateHead.every(Number.isFinite)
            || (Object.hasOwn(input, 'lower') && !Number.isFinite(input.lower))
            || (Object.hasOwn(input, 'upper') && !Number.isFinite(input.upper)))) throw storageError('unserializable');
          const base = `${input.index}\u0000`;
          const headEncoded = head.length ? indexValues(head) : null;
          // Include the separator so `s1` never matches `s12`.
          const headPrefix = headEncoded === null ? base
            : `${base}${headEncoded}${head.length < width ? '\u0001' : '\u0000'}`;
          const lower = Object.hasOwn(input, 'lower') ? indexValues([input.lower]) : null;
          const upper = Object.hasOwn(input, 'upper') ? indexValues([input.upper]) : null;
          if (derivedIndex) {
            const indexes = handle[derivedIndex.indexes];
            const rebuild = !derivedCurrent(store, derivedIndex) || !same(store[derivedIndex.indexes], indexes);
            const ready = await ensureDerivedIndexes(tx, store, derivedIndex, indexes);
            if (handle.closed) throw storageError('retired');
            if (!ready) return readFailure('index-building');
            if (rebuild && input.afterKey != null) return readFailure('conflict');
          } else if (preserved && Object.hasOwn(store.preservedIndexes || {}, input.index)) {
            await ensurePreservedIndexes(tx, store, store.preservedIndexes);
          }
          tx = projection.wrap(tx, store, handle.epoch);
          const overflow = membership ? await overflowMembershipPage(tx, store, {
            index: input.index, afterKey: input.afterKey, headPrefix, path: fields, value: head[0],
          }) : null;
          const through = overflow?.through ?? null;
          const start = lower === null ? headPrefix.slice(0, -1) : `${headPrefix}${lower}`;
          const within = (entry) => {
            if (!entry.startsWith(headPrefix)) return false;
            if (upper === null) return true;
            const rest = entry.slice(headPrefix.length);
            const cut = rest.search(/[\u0000\u0001]/);
            return (cut === -1 ? rest : rest.slice(0, cut)) <= upper;
          };
          const entries = [];
          const page = await tx.scan('rows', prefix(handle.owner, handle.namespace, store.generation, derivedIndex?.kind ?? INDEX), {
            after: input.afterKey ?? start, limit: input.limit + 1,
          });
          for (const entry of page) {
            if (!within(entry.key[4]) || (through !== null && entry.key[4] > through)) break;
            entries.push(entry);
          }
          if (overflow?.matches.length) {
            entries.push(...overflow.matches);
            entries.sort((a, b) => (a.key[4] < b.key[4] ? -1 : a.key[4] > b.key[4] ? 1 : 0));
            if (entries.length > input.limit + 1) entries.length = input.limit + 1;
          }
          const metadata = await getMany(tx, 'rows', entries.map((entry) => rowKey(handle.owner, handle.namespace, store.generation, META, entry.target)));
          const ordered = entries.map((entry, index) => metadata[index] && { ...metadata[index], cursor: entry.key[4] });
          const result = await readRows(tx, handle, store, ordered, { limit: input.limit, keyed: false, metadataOnly: false,
            cursorOf: (row) => row.cursor, includeAged: input.includeAged === true, tailCursor: through });
          if (handle.closed) throw storageError('retired');
          return result;
        });
      } catch (error) {
        const handle = handles.get(input.handle);
        if (handle) projection.forget(handle.owner, handle.namespace);
        return readFailure(failureReason(error, 'read-failed'));
      }
    },
    async commit(input) {
      try {
        const changes = validateCommit(input);
        const handle = getHandle(input.handle);
        if (handle.migration) throw storageError('unavailable');
        return await database.transaction('readwrite', async (tx) => {
          const store = await current(tx, handle, input.expectedEpoch);
          if (store.revision !== input.expectedStoreRevision) throw storageError('conflict');
          const { maxRows, maxBytes } = handle.options.limits;
          const plans = [];
          let rowCount = store.rowCount;
          let totalBytes = store.bytes;
          const metaKeys = changes.map((change) => rowKey(handle.owner, handle.namespace, store.generation, META, change.key));
          const olds = ordered || typeof tx.getMany === 'function' ? await getMany(tx, 'rows', metaKeys) : null;
          for (const [index, change] of changes.entries()) {
            const old = olds ? olds[index] : await tx.get('rows', metaKeys[index]);
            const valueBytes = change.op === 'put' ? bytes(change.json) : 0;
            rowCount += change.op === 'put' ? (old ? 0 : 1) : (old ? -1 : 0);
            totalBytes += valueBytes - (old?.bytes || 0);
            plans.push({ change, old });
          }
          const evicted = [];
          const protect = new Set(changes.map((change) => change.key));
          const within = () => rowCount <= maxRows && (maxBytes === null || totalBytes <= maxBytes);
          if (store.evict === 'lru' && !within()) {
            const victims = await lruVictims(tx, store, protect, Math.max(rowCount - maxRows, 0) || store.rowCount);
            for (const victim of victims) {
              if (within()) break;
              await discard(tx, store, victim.metadata, { count: false });
              rowCount -= 1;
              totalBytes -= victim.metadata.bytes;
              evicted.push({ label: store.label, key: victim.metadata.id });
            }
          }
          if (rowCount > maxRows && rowCount > store.rowCount) throw storageError('row-capacity');
          if (maxBytes !== null && totalBytes > maxBytes) throw storageError('quota');
          const own = await domainCapacity(tx, store, totalBytes, protect, evicted);
          rowCount -= own.rows;
          totalBytes -= own.bytes;
          await cacheCapacity(tx, store, totalBytes);
          let dirtyCount = store.dirtyCount || 0;
          const writer = rowWriter(tx, ordered);
          for (const { change, old } of plans) {
            if (change.op === 'delete') {
              if (old) { await discard(writer.tx, store, old, { count: false }); dirtyCount -= old.dirty ? 1 : 0; }
              continue;
            }
            const { dirty } = await writeRow(writer.tx, store, store.generation, change, old, { syncedAt: input.syncedAt });
            dirtyCount += (dirty ? 1 : 0) - (old?.dirty ? 1 : 0);
          }
          await writer.settle();
          if (handle.closed) throw storageError('retired');
          store.rowCount = rowCount;
          store.bytes = totalBytes;
          store.dirtyCount = Math.max(0, dirtyCount);
          const retainedPreserved = preservedCurrent(store);
          bumpIndexedRevision(store);
          if (retainedPreserved) store.preservedIndexRevision = store.revision;
          store.touchedAt = stamp(store);
          if (input.syncedAt !== undefined) store.syncedAt = input.syncedAt;
          await tx.put('stores', store);
          return { ok: true, epoch: handle.epoch, storeRevision: store.revision, ...(evicted.length ? { evicted } : {}) };
        });
      } catch (error) { return fail(failureReason(error)); }
    },
    async retire(input) {
      if (!closed(input, ['handle', 'mode']) || !['close', 'purge_owner'].includes(input.mode)) throw storageError('unserializable');
      const handle = handles.get(input.handle);
      if (!handle) throw storageError('retired');
      if (input.mode === 'close') { handle.closed = true; forget(input.handle, handle); return { retired: true, purged: false }; }
      for (const other of handleRegistry) { if (other.owner === handle.owner) other.closed = true; }
      await database.transaction('readwrite', async (tx) => {
        await purgeOwner(tx, handle.owner);
      });
      for (const other of handleRegistry) { if (other.owner === handle.owner) handleRegistry.delete(other); }
      handles.forEach((entry, id) => { if (entry.closed) handles.delete(id); });
      return { retired: true, purged: true };
    },
    async migration(input) {
      const changes = validateMigration(input);
      const handle = getHandle(input.handle);
      if (!handle.migration) throw storageError('unserializable');
      return database.transaction('readwrite', async (tx) => {
        const store = await current(tx, handle, input.expectedEpoch, { migrating: true });
        const [owner, namespace] = store.key;
        const declaredShape = validateOpen(handle.options);
        const indexes = handle.options.preserveCacheIndexes ? store.indexes || {} : declaredShape.indexes;
        const preservedIndexes = handle.options.preserveCacheIndexes
          ? Object.fromEntries(Object.entries(declaredShape.indexes).filter(([name]) => !Object.hasOwn(indexes, name))) : null;
        const target = { ...store, indexes, preservedIndexes, evict: declaredShape.evict, domainMaxBytes: declaredShape.domainMaxBytes };
        if (input.phase === 'begin') {
          const held = store.migration;
          if (held && held.token !== handle.migrationToken && (held.leaseUntil ?? 0) > now()) throw storageError('busy');
          const generation = next(Math.max(store.generation, held?.generation ?? 0));
          if (held) await tx.deletePrefix('rows', [owner, namespace, held.generation]);
          handle.migrationToken = randomId();
          store.migration = { from: store.schemaVersion, to: handle.options.schemaVersion, generation, rowCount: 0, bytes: 0, dirtyCount: 0,
            token: handle.migrationToken, leaseUntil: now() + MIGRATION_LEASE_MS };
          await tx.put('stores', store);
          return { ok: true, generation };
        }
        if (!store.migration || store.migration.to !== handle.options.schemaVersion
          || !handle.migrationToken || store.migration.token !== handle.migrationToken) throw storageError('conflict');
        store.migration.leaseUntil = now() + MIGRATION_LEASE_MS;
        const { generation } = store.migration;
        if (input.phase === 'abort') {
          await tx.deletePrefix('rows', [owner, namespace, generation]);
          store.migration = null;
          await tx.put('stores', store);
          return { ok: true };
        }
        if (input.phase === 'write') {
          for (const change of changes) {
            const old = await tx.get('rows', rowKey(owner, namespace, generation, META, change.key));
            const { valueBytes, dirty } = await writeRow(tx, target, generation, change, old);
            store.migration.rowCount += old ? 0 : 1;
            store.migration.bytes += valueBytes - (old?.bytes || 0);
            store.migration.dirtyCount += (dirty ? 1 : 0) - (old?.dirty ? 1 : 0);
          }
          if (store.migration.rowCount > handle.options.limits.maxRows) throw storageError('row-capacity');
          await migrationCapacity(tx, target, store.migration.bytes, handle.options.limits.maxBytes);
          await tx.put('stores', store);
          return { ok: true };
        }
        await migrationCapacity(tx, target, store.migration.bytes, handle.options.limits.maxBytes);
        await tx.deletePrefix('rows', [owner, namespace, store.generation]);
        const done = { ...store, generation, schemaVersion: store.migration.to, indexes: target.indexes, rowCount: store.migration.rowCount,
          bytes: store.migration.bytes, dirtyCount: store.migration.dirtyCount, revision: next(store.revision), migration: null, touchedAt: stamp(store),
          ...(store.policy === 'authored' ? {} : { fingerprint: handle.options.cacheFingerprint }),
          ...(handle.options.schemaFingerprint != null ? { schemaFingerprint: handle.options.schemaFingerprint } : {}),
          evict: target.evict, domainMaxBytes: target.domainMaxBytes, preservedIndexes,
          preservedIndexRevision: preservedIndexes ? next(store.revision) : null };
        await tx.put('stores', done);
        for (const other of handleRegistry) { if (other !== handle && other.owner === handle.owner && other.namespace === handle.namespace) other.closed = true; }
        handle.generation = generation;
        handle.migration = null;
        return { ok: true, epoch: handle.epoch, storeRevision: done.revision };
      }).catch((error) => fail(failureReason(error)));
    },
    // Never MP-reachable.
    async inspect(input) {
      validateInspect(input);
      try {
        return await database.transaction('readonly', async (tx) => {
          if (input.op === 'stores') {
            const stores = await principalStores(tx, input.selector);
            const described = [];
            for (const { owner, store } of stores) {
              const row = describe(owner, store);
              if (row.dirtyCount === null) {
                let dirty = 0;
                await scanMetadata(tx, store, (metadata) => { if (metadata.dirty) dirty += 1; });
                row.dirtyCount = dirty;
              }
              described.push(row);
            }
            return { ok: true, stores: described.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0)) };
          }
          const { store } = await selectedStore(tx, input.selector, input.store);
          const limit = input.limit ?? 50;
          const picked = [];
          let nextKey = null;
          const after = input.afterKey ?? null;
          await scanMetadata(tx, store, (metadata) => {
            if (after !== null && metadata.id <= after) return true;
            if (input.op === 'pending' && !metadata.dirty) return true;
            if (picked.length >= limit) { nextKey = picked.at(-1).id; return false; }
            picked.push(metadata);
            return true;
          });
          const [owner, namespace] = store.key;
          const bodies = await getMany(tx, 'rows', picked.map((row) => rowKey(owner, namespace, store.generation, BODY, row.id)));
          const rows = picked.map((row, index) => {
            let value = null;
            try { value = JSON.parse(bodies[index]?.json); } catch (_) { value = null; }
            return { key: row.id, value, revision: row.revision, bytes: row.bytes, dirty: !!row.dirty, updatedAt: row.updatedAt, syncedAt: row.syncedAt ?? null };
          });
          return { ok: true, rows, nextKey };
        });
      } catch (error) { return readFailure(failureReason(error, 'read-failed')); }
    },
    // Authored stores stay unless `force` is set.
    async purge(input) {
      validatePurge(input);
      try {
        let named = {};
        const removed = await database.transaction('readwrite', async (tx) => {
          const { owner: account, store } = await selectedStore(tx, input.selector, input.store);
          named = { owner: ownerKey(account.identity), label: describe(account, store).label };
          if (store.policy === 'authored' && !input.force) return [];
          const [owner, namespace] = store.key;
          if (input.keys) {
            const rows = (await getMany(tx, 'rows', input.keys.map((key) => rowKey(owner, namespace, store.generation, META, key))))
              .filter((metadata) => metadata && (input.force || !metadata.dirty));
            for (const metadata of rows) await discard(tx, store, metadata);
            if (rows.length) {
              store.revision = next(store.revision);
              store.touchedAt = stamp(store);
              await tx.put('stores', store);
            }
            return rows.map((metadata) => metadata.id);
          }
          if (input.force) {
            const keys = [];
            await scanMetadata(tx, store, (metadata) => { keys.push(metadata.id); });
            await tx.deletePrefix('rows', [owner, namespace]);
            await tx.put('stores', { ...store, migration: null, revision: next(store.revision), rowCount: 0, bytes: 0, dirtyCount: 0, touchedAt: stamp(store) });
            return keys;
          }
          const doomed = [];
          await scanMetadata(tx, store, (metadata) => { if (!metadata.dirty) doomed.push(metadata); });
          for (const metadata of doomed) await discard(tx, store, metadata);
          store.revision = next(store.revision);
          store.touchedAt = stamp(store);
          await tx.put('stores', store);
          return doomed.map((metadata) => metadata.id);
        });
        return { ok: true, removed, ...named };
      } catch (error) { return fail(failureReason(error)); }
    },
  };
  for (const name of ['read', 'query']) {
    const read = port[name];
    port[name] = async (input) => {
      if (!(name === 'read' ? validateRead(input) : validateQuery(input))) return readFailure('unserializable');
      const key = JSON.stringify([name, Object.keys(input).sort().map(field => [field, input[field]])]);
      if (reading.size >= 128 && !reading.has(key)) return read(input);
      if (!reading.has(key)) {
        const pending = read(input);
        reading.set(key, pending);
        pending.finally(() => { if (reading.get(key) === pending) reading.delete(key); }).catch(() => {});
      }
      return clone(await reading.get(key));
    };
  }
  for (const name of ['open', 'commit', 'retire', 'migration', 'purge']) {
    const write = port[name];
    port[name] = async (...args) => {
      reading.clear();
      const previous = handles.get(args[0]?.handle);
      try {
        const result = await write(...args);
        if (result?.ok === false) projection.clear();
        if (name === 'retire') {
          if (args[0]?.mode === 'purge_owner' && previous) projection.forgetOwner(previous.owner);
        } else if (name === 'purge' && result?.ok) projection.forget(...JSON.parse(args[0].store));
        else {
          const handle = handles.get(name === 'open' ? result?.handle : args[0]?.handle);
          if (handle) projection.forget(handle.owner, handle.namespace);
        }
        return result;
      } catch (error) { projection.clear(); throw error; }
      finally { reading.clear(); }
    };
  }
  cleanupRegistry.add(async (selector) => {
    reading.clear();
    projection.clear();
    const { authorityOrigin, viewerId } = selector;
    const matchesSubject = retirementMatcher(selector);
    const principal = JSON.stringify([authorityOrigin, viewerId]);
    for (const handle of handleRegistry) {
      const identity = handle.options.identity;
      if (identity.authorityOrigin === authorityOrigin && identity.viewerId === viewerId && matchesSubject(identity.subjectKey)) handle.closed = true;
    }
    await database.transaction('readwrite', (tx) => tx.eachIndex('owners', 'principal', principal, async (owner) => {
      if (matchesSubject(owner.identity.subjectKey)) await purgeOwner(tx, owner.key);
    }));
  });
  return Object.freeze(port);
}

export async function retireHostStorePrincipal(selector) {
  retirementMatcher(selector);
  let failure;
  // One unavailable adapter must not prevent the remaining owners being fenced.
  for (const cleanup of cleanupRegistry) {
    try { await cleanup(selector); } catch (error) { failure ||= error; }
  }
  if (failure) throw failure;
}

export const HOST_STORE_CHANNEL = 'tommy-host-store-v2';
const MAX_KEYS = 100;
const randomOrigin = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
const TYPES = new Set(['commit', 'evict', 'migrate', 'purge']);
const eventValid = (event) => event && typeof event === 'object' && TYPES.has(event.type)
  && typeof event.origin === 'string' && (event.principal === undefined || typeof event.principal === 'string');

export function createHostStoreChangeFeed({
  channelName = HOST_STORE_CHANNEL,
  BroadcastChannelImpl = globalThis.BroadcastChannel,
  origin = randomOrigin(),
  now = () => Date.now(),
} = {}) {
  const listeners = new Set();
  let channel = null;
  const deliver = (event) => {
    [...listeners].forEach((listener) => { try { listener(event); } catch (_) { /* listener isolation */ } });
  };
  try { if (typeof BroadcastChannelImpl === 'function') channel = new BroadcastChannelImpl(channelName); } catch (_) { channel = null; }
  // Node's channel would otherwise hold the process open (tests, tooling).
  channel?.unref?.();
  if (channel) {
    channel.onmessage = (message) => {
      const event = message?.data;
      if (eventValid(event) && event.origin !== origin) deliver({ ...event, remote: true });
    };
  }
  return {
    origin,
    crossTab: !!channel,
    // An event names the keys it changed only when it can name them all.
    publish(event) {
      const { keys, truncated: _truncated, keysByLabel, ...rest } = event;
      const listed = Array.isArray(keys) ? (keys.length <= MAX_KEYS ? { keys: [...keys] } : { truncated: true }) : {};
      const lists = keysByLabel && typeof keysByLabel === 'object' ? Object.entries(keysByLabel) : [];
      if (lists.length && lists.every(([, list]) => Array.isArray(list)) && lists.reduce((sum, [, list]) => sum + list.length, 0) <= MAX_KEYS) {
        listed.keysByLabel = Object.fromEntries(lists.map(([label, list]) => [label, [...list]]));
      }
      const stamped = { ...rest, ...listed, origin, at: now() };
      if (!eventValid(stamped)) return;
      deliver({ ...stamped, remote: false });
      try { channel?.postMessage(stamped); } catch (_) { /* another tab can refresh on focus */ }
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    close() {
      listeners.clear();
      try { channel?.close(); } catch (_) { /* already closed */ }
      channel = null;
    },
  };
}

export function retirementEvent(selector) {
  const principal = JSON.stringify([selector.authorityOrigin, selector.viewerId]);
  if (Object.hasOwn(selector, 'cacheSession')) return { type: 'purge', principal, label: FRAGMENT_LABEL };
  if (Object.hasOwn(selector, 'subjectKey')) return { type: 'purge', principal, subjectKey: selector.subjectKey };
  return { type: 'purge', principal };
}

export function observeHostStorePort(port, feed) {
  const opened = new Map();
  const principalOf = (selector) => JSON.stringify([selector.authorityOrigin, selector.viewerId]);
  const target = (input) => ({
    owner: ownerKey(input.identity),
    label: namespaceLabel({ mpId: input.identity.mpId, storeName: input.storeName, policy: input.policy }),
    principal: principalOf(input.identity),
  });
  const wrapped = { ...port };
  wrapped.open = async (input) => {
    const result = await port.open(input);
    if (result?.handle) opened.set(result.handle, target(input));
    return result;
  };
  wrapped.commit = async (input) => {
    const result = await port.commit(input);
    const namespace = opened.get(input?.handle);
    if (result?.ok !== false && namespace) {
      if (input.changes.length) feed.publish({ type: 'commit', ...namespace, keys: input.changes.map((change) => change.key), storeRevision: result.storeRevision });
      if (result.evicted?.length) {
        const keysByLabel = {};
        result.evicted.forEach((row) => { (keysByLabel[row.label] ||= []).push(row.key); });
        feed.publish({ type: 'evict', principal: namespace.principal, owner: namespace.owner, labels: Object.keys(keysByLabel),
          keys: result.evicted.map((row) => row.key), keysByLabel });
      }
    }
    return result;
  };
  wrapped.retire = async (input) => {
    const namespace = opened.get(input?.handle);
    const result = await port.retire(input);
    if (namespace && input.mode === 'close') opened.delete(input.handle);
    if (namespace && result?.purged) feed.publish({ type: 'purge', owner: namespace.owner, principal: namespace.principal });
    return result;
  };
  wrapped.migration = async (input) => {
    const result = await port.migration(input);
    const namespace = opened.get(input?.handle);
    if (namespace && input?.phase === 'complete' && result?.ok !== false) feed.publish({ type: 'migrate', ...namespace });
    return result;
  };
  if (typeof port.purge === 'function') {
    wrapped.purge = async (input) => {
      const { owner, label, ...result } = (await port.purge(input)) || {};
      if (result.ok) {
        feed.publish({
          type: 'purge',
          principal: principalOf(input.selector),
          ...(typeof owner === 'string' ? { owner } : {}),
          ...(typeof label === 'string' ? { label } : {}),
          store: input.store,
          keys: result.removed
        });
      }
      return result;
    };
  }
  if (typeof port.retirePrincipal === 'function') {
    wrapped.retirePrincipal = async (selector) => {
      const result = await port.retirePrincipal(selector);
      feed.publish(retirementEvent(selector));
      return result;
    };
  }
  wrapped.feed = feed;
  return Object.freeze(wrapped);
}
