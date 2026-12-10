import { describe, it, expect, vi } from 'vitest';
import { TommyError } from '@tommy/sdk';
import { createBroker, createFakeIssuer, createDurableQueue } from '../src/index.js';

// S5-43i: a write kept while a Location Manager views one location goes out in that view,
// even after they pick another; the view is not part of who owns the write.
const save = () => ({
  description: 'a save',
  inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
  sideEffect: 'server_write',
  idempotency: 'client_key',
  offlineReplayable: true,
  retry: { maxAttempts: 1 },
});

const viewA = { viewLocation: '41', viewSegment: 'lm:41' };
const viewB = { viewLocation: '42', viewSegment: 'lm:42' };
const member = (view) => ({
  tenantId: 'team-1', person: '5', accountType: 'TeamMember', accountId: '90', ...view,
});

async function page({ online = false, serverInvoke = vi.fn(async () => ({ result: { ok: true } })) } = {}) {
  const issuer = createFakeIssuer();
  const holder = { value: member(viewA) };
  let identity = {};
  const broker = createBroker({
    capabilityService: issuer,
    serverInvoke,
    online,
    sleep: async () => {},
    offlineQueue: createDurableQueue({ storage: null, held: new Set() }),
    queueOwner: () => holder.value,
    replayEnvelope: async (envelope) => ({ ...envelope, ...identity }),
  });
  broker.registerMp({
    id: 'leave', version: '1.0.0', publisher: { type: 'first_party' }, triggers: {}, conditions: {},
    activities: { save: save() }, actions: {},
  }, { handlers: { activities: {} } });
  const token = await issuer.issue('leave', '1.0.0', 'team-1', [], 'i-1');
  identity = { capabilityToken: token, instanceId: 'i-1' };
  const invoke = (key, extra = {}) => broker.invoke({
    sourceMpId: 'leave', capabilityToken: token, instanceId: 'i-1', activity: 'leave.save', args: { note: 'n' }, idempotencyKey: key, ...extra,
  });
  return { broker, invoke, serverInvoke, holder };
}

describe('a kept write goes out in the view it was made in', () => {
  it('a write queued viewing A is sent as A after the person switches to B', async () => {
    const { broker, invoke, serverInvoke, holder } = await page();
    await invoke('k-1');
    holder.value = member(viewB);
    broker.setOnline(true);
    await broker.drainOfflineQueue();
    expect(serverInvoke).toHaveBeenCalledTimes(1);
    expect(serverInvoke.mock.calls[0][0].queuedView).toEqual(viewA);
  });

  it('the view does not decide who owns the write: viewing B still sends it', async () => {
    const { broker, invoke, serverInvoke, holder } = await page();
    await invoke('k-1');
    holder.value = member(viewB);
    broker.setOnline(true);
    await broker.drainOfflineQueue();
    expect(serverInvoke).toHaveBeenCalledTimes(1);
  });

  it('a write sent at once names no kept view', async () => {
    const { invoke, serverInvoke } = await page({ online: true });
    await invoke('k-1');
    expect(serverInvoke).toHaveBeenCalledTimes(1);
    expect(serverInvoke.mock.calls[0][0]).not.toHaveProperty('queuedView');
  });

  it('a queue owner with no view keeps no view', async () => {
    const { broker, invoke, serverInvoke, holder } = await page();
    holder.value = { tenantId: 'team-1', person: '5', accountType: 'Team', accountId: '1' };
    await invoke('k-1');
    broker.setOnline(true);
    await broker.drainOfflineQueue();
    expect(serverInvoke.mock.calls[0][0]).not.toHaveProperty('queuedView');
  });

  it('a Mini Program cannot name the view its write is sent in', async () => {
    const { broker, invoke, serverInvoke } = await page();
    await invoke('k-1', { queuedView: viewB, restoreView: viewB });
    broker.setOnline(true);
    await broker.drainOfflineQueue();
    expect(serverInvoke.mock.calls[0][0].queuedView).toEqual(viewA);
  });

  it('an unconfirmed write is confirmed in the view it was sent in', async () => {
    let answer = () => { throw new TommyError({ code: 'Timeout', message: 'no answer', retryable: false }); };
    const serverInvoke = vi.fn(async () => answer());
    const { broker, invoke, holder } = await page({ online: true, serverInvoke });
    await invoke('k-1').catch(() => {});
    expect(broker.writeOutcome('leave', 'save', 'k-1')).toMatchObject({ state: 'unconfirmed' });
    holder.value = member(viewB);
    answer = () => ({ result: { ok: true } });
    await broker.confirmWriteOutcome('leave', 'save', 'k-1');
    const confirm = serverInvoke.mock.calls.at(-1)[0];
    expect(confirm.queuedView).toEqual(viewA);
  });
});
