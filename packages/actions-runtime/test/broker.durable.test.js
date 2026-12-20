import { describe, it, expect, vi } from 'vitest';
import { createBroker, createFakeIssuer, createDurableQueue } from '../src/index.js';

function fakeStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
    _raw: data,
  };
}

async function setup(hostApiLevel = 28) {
  const storage = fakeStorage();
  let clock = 1;
  const now = () => clock;
  const queue = createDurableQueue({ storage, now });
  const issuer = createFakeIssuer();
  const serverInvoke = vi.fn();
  const attachmentStore = { describe: vi.fn(() => [{ id: 'device-file' }]), settle: vi.fn() };
  const broker = createBroker({ hostApiLevel, attachmentStore,
    replayEnvelope: async (envelope) => ({ ...envelope, instanceId: 'live', capabilityToken: token }), capabilityService: issuer, offlineQueue: queue, online: false, serverInvoke, now, idempotencyLedger: null });
  const activity = {
    description: 'report', inputSchema: { type: 'object' }, resultSchema: { type: 'object' },
    sideEffect: 'server_write', idempotency: 'client_key', offlineReplayable: true, retry: { maxAttempts: 1 },
  };
  broker.registerMp({ id: 'assets', version: '1.0.0', publisher: { type: 'first_party' },
    activities: { fault_report: { ...activity, durable: true }, ordinary: activity } });
  const token = await issuer.issue('assets', '1.0.0', 'team-3', [], 'live');
  return {
    queue, broker, serverInvoke, attachmentStore,
    send: (name = 'fault_report') => broker.invoke({
      sourceMpId: 'assets', activity: `assets.${name}`, args: { photo: 'device-file' }, idempotencyKey: `key-${name}`,
      instanceId: 'live', capabilityToken: token,
    }),
    restart() {
      clock += 8 * 86400000;
      return createDurableQueue({ storage, now });
    },
  };
}

describe('equipment queue admission', () => {
  it('retains a photo and refuses discard after eight days', async () => {
    const { broker, queue, restart, send } = await setup();
    await send();
    const [row] = queue.all();
    expect(row.durable).toBe(true);
    expect(await broker.discardQueuedWrite('assets', row.id)).toBe(false);
    expect(restart().all()[0].envelope.args.photo).toBe('device-file');
  });

  it('preserves the normal expiry on older hosts', async () => {
    const { send, restart } = await setup(27);
    await send();
    expect(restart().all()).toHaveLength(0);
  });

  it('reserves capacity for equipment even when ordinary writes have filled the partition', async () => {
    const { queue, send } = await setup();
    queue.push({ sourceMpId: 'assets', bytes: 5 * 1024 * 1024, envelope: {} });
    await send();
    await expect(send('ordinary')).rejects.toMatchObject({ code: 'Offline_QueueFull' });
    expect(queue.all()).toHaveLength(2);
  });
});

it('keeps aged photos and refused equipment writes until a successful replay', async () => {
  const { send, restart, broker, serverInvoke, queue, attachmentStore } = await setup();
  await send();
  restart();
  serverInvoke.mockRejectedValueOnce(Object.assign(new Error('refused'), { status: 422 }));
  broker.setOnline(true);
  await broker.drainOfflineQueue();
  expect(serverInvoke).toHaveBeenCalledTimes(1);
  expect(queue.all()).toHaveLength(1);
  expect(attachmentStore.settle).not.toHaveBeenCalled();
  expect(await broker.discardQueuedWrite('assets', queue.all()[0].id)).toBe(false);
  serverInvoke.mockResolvedValueOnce({ status: 'succeeded', result: {} });
  await broker.drainOfflineQueue();
  expect(queue.all()).toHaveLength(0);
  expect(serverInvoke).toHaveBeenCalledTimes(2);
});
