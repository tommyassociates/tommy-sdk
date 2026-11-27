import { describe, it, expect, vi } from 'vitest';
import { TommyError } from '@tommy/sdk';
import { createBroker, createFakeIssuer, createDurableQueue, createHostStoreQueue } from '../src/index.js';

const submit = ({ keepRefused = false, maxFiles } = {}) => ({
  description: 'submit a document',
  inputSchema: {
    type: 'object',
    properties: { documentTypeId: { type: 'string' }, files: { type: 'array', items: { type: 'object' } } },
  },
  sideEffect: 'server_write',
  idempotency: 'client_key',
  offlineReplayable: true,
  keepRefused,
  attachments: { fields: ['files'], ...(maxFiles ? { maxFiles } : {}) },
  retry: { maxAttempts: 1 },
});

/** The host's attachment store as the broker sees it: kept refs, pins by key, released by outcome. */
function fakeAttachments(queue) {
  const kept = new Map();
  const events = [];
  const keyOf = ({ sourceMpId, activity, idempotencyKey }) => `${sourceMpId}|${activity}|${idempotencyKey}`;
  return {
    kept,
    events,
    keep(ref, sourceMpId, extra = {}) { kept.set(ref, { ref, sourceMpId, name: `${ref}.jpg`, size: 3, type: 'image/jpeg', pin: null, ...extra }); },
    async pin(request) {
      events.push(['pin', request.refs]);
      for (const ref of request.refs) {
        const row = kept.get(ref);
        if (!row || row.sourceMpId !== request.sourceMpId) throw Object.assign(new Error('not here'), { code: 'ATTACHMENT_NOT_FOUND' });
        if (row.pin && row.pin !== keyOf(request)) throw Object.assign(new Error('pinned'), { code: 'ATTACHMENT_IN_USE' });
      }
      for (const ref of request.refs) kept.get(ref).pin = keyOf(request);
    },
    async settle(request) {
      const rowsLeft = queue ? queue.all().filter((row) => row.envelope?.idempotencyKey === request.idempotencyKey).length : null;
      events.push(['settle', request.state, request.keep, rowsLeft]);
      for (const [ref, row] of kept) {
        if (row.pin !== keyOf(request)) continue;
        if (request.state === 'unconfirmed') row.hold = true;
        else if (request.state === 'refused' && request.keep) row.refused = true;
        else if (request.state === 'released') row.pin = null;
        else if (request.state === 'expired') row.expired = true;
        else kept.delete(ref);
      }
    },
    describe(request) {
      const rows = [...kept.values()].filter((row) => row.pin === keyOf(request));
      return rows.length ? rows.map(({ ref, name, size, type }) => ({ ref, name, size, type })) : null;
    },
    progress: () => 0.5,
    // The native transport: keys it holds, with an optional Retry-After wait, and its cancel answer.
    native: new Map(),
    cancels: [],
    cancelAnswer: async () => ({ cancelled: true }),
    transport(request) { return this.native.get(keyOf(request)) || null; },
    async cancelTransfer(request) {
      this.cancels.push(keyOf(request));
      const answer = await this.cancelAnswer(request);
      if (answer.cancelled) this.native.delete(keyOf(request));
      return answer;
    },
    hold(request, extra = {}) { this.native.set(keyOf(request), extra); },
  };
}

async function page({
  online = false, serverInvoke = vi.fn(async () => ({ result: { documentId: 'd-1' } })), keepRefused = false, store = true, queue = null, maxFiles,
  now, options = {}, tenant = 'team-1',
} = {}) {
  const issuer = createFakeIssuer();
  const offlineQueue = queue || createDurableQueue({ storage: null, held: new Set() });
  const attachments = store ? fakeAttachments(offlineQueue) : null;
  let identity = {};
  const broker = createBroker({
    capabilityService: issuer,
    serverInvoke,
    online,
    sleep: async () => {},
    ...(now ? { now, setTimer: () => 0, clearTimer: () => {} } : {}),
    offlineQueue,
    ...(attachments ? { attachmentStore: attachments } : {}),
    queueOwner: () => ({ tenantId: 'team-1', person: '5', accountType: 'TeamMember', accountId: '9' }),
    replayEnvelope: async (envelope) => ({ ...envelope, ...identity }),
    ...options,
  });
  const manifest = (id) => ({
    id, version: '1.0.0', publisher: { type: 'first_party' }, triggers: {}, conditions: {},
    activities: { submit_document: submit({ keepRefused, maxFiles }) }, actions: {},
  });
  broker.registerMp(manifest('documents'), { handlers: { activities: {} } });
  broker.registerMp(manifest('forms'), { handlers: { activities: {} } });
  const token = await issuer.issue('documents', '1.0.0', tenant, [], 'i-d');
  identity = { capabilityToken: token, instanceId: 'i-d' };
  const invoke = (key, files, extra = {}) => broker.invoke({
    sourceMpId: 'documents', instanceId: 'i-d', capabilityToken: token, activity: 'documents.submit_document',
    args: { documentTypeId: '7', files }, idempotencyKey: key, ...extra,
  });
  return { broker, invoke, attachments, serverInvoke, offlineQueue, issuer };
}

const fileRef = (ref) => ({ ref, name: `${ref}.jpg`, size: 3, type: 'image/jpeg' });

const KEY = (key) => ({ sourceMpId: 'documents', activity: 'documents.submit_document', idempotencyKey: key });
const DAY = 24 * 60 * 60 * 1000;

describe('a write whose send native holds (A8)', () => {
  it('shows transport background on a sending receipt with native progress, and null when native does not hold it', async () => {
    const { broker, invoke, attachments } = await page();
    attachments.keep('a-1', 'documents');
    await invoke('k-1', [fileRef('a-1')]);
    expect(broker.queuedWrites('documents')[0]).toMatchObject({ state: 'queued', transport: null });
    attachments.hold(KEY('k-1'));
    expect(broker.queuedWrites('documents')[0]).toMatchObject({
      state: 'sending', transport: 'background', progress: 0.5, retryAt: null, throttled: false,
    });
  });

  it('a write without files keeps the level-20 shape', async () => {
    const { broker, invoke } = await page();
    await invoke('k-2', []);
    expect(broker.queuedWrites('documents')[0]).not.toHaveProperty('transport');
  });

  it('a native Retry-After shows retryAt and throttled on the sending receipt, until it passes', async () => {
    const clock = { t: 1_000_000 };
    const { broker, invoke, attachments } = await page({ now: () => clock.t });
    attachments.keep('a-1', 'documents');
    await invoke('k-1', [fileRef('a-1')]);
    attachments.hold(KEY('k-1'), { retryAt: 1_090_000, throttled: true });
    expect(broker.queuedWrites('documents')[0]).toMatchObject({ state: 'sending', transport: 'background', retryAt: 1_090_000, throttled: true });
    clock.t = 1_090_000;
    expect(broker.queuedWrites('documents')[0]).toMatchObject({ state: 'sending', retryAt: null, throttled: false });
  });

  it('a held JavaScript send still shows no wait', async () => {
    const { broker, invoke, attachments, offlineQueue } = await page();
    attachments.keep('a-1', 'documents');
    await invoke('k-1', [fileRef('a-1')]);
    offlineQueue.hold(offlineQueue.all()[0].seq);
    expect(broker.queuedWrites('documents')[0]).toMatchObject({ state: 'sending', transport: null, retryAt: null, throttled: false });
  });

  it('a row native holds is not replayed and does not hold up the rows after it', async () => {
    const { broker, invoke, attachments, serverInvoke } = await page();
    attachments.keep('a-1', 'documents');
    await invoke('k-1', [fileRef('a-1')]);
    await invoke('k-2', []);
    attachments.hold(KEY('k-1'));
    broker.setOnline(true);
    await broker.drainOfflineQueue();
    expect(serverInvoke).toHaveBeenCalledTimes(1);
    expect(serverInvoke.mock.calls[0][0].idempotencyKey).toBe('k-2');
    expect(broker.queuedWrites('documents')).toMatchObject([{ state: 'sending', transport: 'background' }]);
  });

  it('an aged file row native held is expired by the drain, never replayed, its names kept and transport null', async () => {
    const clock = { t: 1_000_000 };
    const queue = createDurableQueue({ storage: null, held: new Set(), now: () => clock.t });
    const { broker, invoke, attachments, serverInvoke } = await page({ now: () => clock.t, queue });
    attachments.keep('a-1', 'documents');
    await invoke('k-1', [fileRef('a-1')]);
    attachments.hold(KEY('k-1'));
    clock.t += 7 * DAY;
    broker.setOnline(true);
    await broker.drainOfflineQueue();
    expect(serverInvoke).not.toHaveBeenCalled();
    expect(broker.queuedWrites('documents')).toEqual([]);
    expect(attachments.kept.get('a-1')).toMatchObject({ expired: true });
    expect(attachments.cancels).toEqual([]);
  });
});

describe('discarding a write native holds (A10)', () => {
  async function heldPage(options = {}) {
    const ctx = await page(options);
    ctx.attachments.keep('a-1', 'documents');
    await ctx.invoke('k-1', [fileRef('a-1')]);
    const row = ctx.offlineQueue.all()[0];
    ctx.offlineQueue.hold(row.seq);
    ctx.attachments.hold(KEY('k-1'));
    return { ...ctx, row };
  }

  it('without native a held row is still refused', async () => {
    const { broker, invoke, attachments, offlineQueue } = await page();
    attachments.keep('a-1', 'documents');
    await invoke('k-1', [fileRef('a-1')]);
    offlineQueue.hold(offlineQueue.all()[0].seq);
    const [receipt] = broker.queuedWrites('documents');
    expect(await broker.discardQueuedWrite('documents', receipt.id)).toBe(false);
    expect(offlineQueue.all()).toHaveLength(1);
  });

  it('claims the held row, cancels, then removes it and deletes its files', async () => {
    const { broker, attachments, offlineQueue, row } = await heldPage();
    expect(await broker.discardQueuedWrite('documents', row.id)).toBe(true);
    expect(attachments.cancels).toEqual(['documents|documents.submit_document|k-1']);
    expect(offlineQueue.all()).toEqual([]);
    expect(offlineQueue.isHeld(row)).toBe(false);
    expect(attachments.kept.has('a-1')).toBe(false);
  });

  it('a claimed row never drains and does not block the later rows of its Mini Program', async () => {
    const ctx = await heldPage();
    const { broker, invoke, attachments, serverInvoke, offlineQueue, row } = ctx;
    await invoke('k-2', []);
    let finish;
    attachments.cancelAnswer = () => new Promise((resolve) => { finish = () => resolve({ cancelled: true }); });
    const discarding = broker.discardQueuedWrite('documents', row.id);
    await vi.waitFor(() => expect(attachments.cancels).toHaveLength(1));
    broker.setOnline(true);
    await broker.drainOfflineQueue();
    expect(serverInvoke).toHaveBeenCalledTimes(1);
    expect(serverInvoke.mock.calls[0][0].idempotencyKey).toBe('k-2');
    finish();
    expect(await discarding).toBe(true);
    expect(offlineQueue.all()).toEqual([]);
    expect(serverInvoke.mock.calls.every(([call]) => call.idempotencyKey !== 'k-1')).toBe(true);
  });

  it('a transfer already finishing keeps the write: nothing is removed and the answer is WRITE_FINISHING', async () => {
    const { broker, attachments, offlineQueue, row } = await heldPage();
    attachments.cancelAnswer = async () => ({ cancelled: false, reason: 'finishing' });
    expect(await broker.discardQueuedWrite('documents', row.id)).toBe(false);
    expect(await broker.discardQueuedWrite('documents', row.id, { detail: true })).toEqual({ ok: false, code: 'WRITE_FINISHING', retryable: false });
    expect(offlineQueue.all()).toHaveLength(1);
    expect(offlineQueue.isHeld(row)).toBe(true);
    expect(attachments.kept.get('a-1')).toBeDefined();
    expect(broker.queuedWrites('documents')[0]).toMatchObject({ state: 'sending', transport: 'background' });
  });

  it('a cancel that throws keeps the write', async () => {
    const { broker, attachments, offlineQueue, row } = await heldPage();
    attachments.cancelAnswer = async () => { throw new Error('plugin gone'); };
    expect(await broker.discardQueuedWrite('documents', row.id, { detail: true })).toEqual({ ok: false });
    expect(offlineQueue.all()).toHaveLength(1);
  });

  it('a claim with a sibling row of the same key keeps the files', async () => {
    const { broker, invoke, attachments, offlineQueue, row } = await heldPage();
    await invoke('k-1', [fileRef('a-1')]);
    expect(offlineQueue.all()).toHaveLength(2);
    expect(await broker.discardQueuedWrite('documents', row.id)).toBe(true);
    expect(offlineQueue.all()).toHaveLength(1);
    expect(attachments.kept.get('a-1')).toMatchObject({ pin: 'documents|documents.submit_document|k-1' });
  });

  it('a removal that fails after the cancel leaves the row claimed, never sent, and a later discard removes it', async () => {
    const { broker, attachments, serverInvoke, offlineQueue, row } = await heldPage();
    const remove = offlineQueue.remove;
    let failing = true;
    offlineQueue.remove = (seq) => (failing ? false : remove(seq));
    expect(await broker.discardQueuedWrite('documents', row.id)).toBe(false);
    attachments.native.clear();
    offlineQueue.release(row.seq);
    broker.setOnline(true);
    await broker.drainOfflineQueue();
    expect(serverInvoke).not.toHaveBeenCalled();
    failing = false;
    expect(await broker.discardQueuedWrite('documents', row.id)).toBe(true);
    expect(attachments.cancels).toHaveLength(1);
    expect(offlineQueue.all()).toEqual([]);
    expect(attachments.kept.has('a-1')).toBe(false);
  });
});
