import { expect, it, vi } from 'vitest';
import { createBroker, createDurableQueue, createFakeIssuer } from '../src/index.js';

const key = '31bf2317-c8dd-49b0-a0a2-cd7568a35f40';

it.each(['custody_event', 'fault_report', 'equipment_custody'])('restores %s with broker provenance after eight days', async (name) => {
  const kiosk = name === 'equipment_custody';
  const source = kiosk ? 'time-clock' : 'assets';
  const rows = new Map();
  const storage = {
    getItem: (k) => rows.get(k) ?? null,
    setItem: (k, value) => rows.set(k, String(value)),
    removeItem: (k) => rows.delete(k),
  };
  const start = 1700000000000;
  let clock = start;
  const now = () => clock;
  const serverInvoke = vi.fn(async () => ({ status: 'succeeded', result: { ok: true } }));
  async function runtime(online) {
    const issuer = createFakeIssuer({ now });
    const capabilityToken = await issuer.issue(source, '1.0.0', 'team-A', [], 'equipment');
    const queue = createDurableQueue({ storage, now, held: new Set() });
    const broker = createBroker({ hostApiLevel: 28, capabilityService: issuer, online, now, serverInvoke,
      offlineQueue: queue, replayEnvelope: async (envelope) => ({ ...envelope, capabilityToken }) });
    broker.registerMp({
      id: source, version: '1.0.0', publisher: { type: 'first_party' },
      activities: { [name]: { inputSchema: { type: 'object' }, sideEffect: 'server_write',
        offlineReplayable: true, durable: true, idempotency: 'client_key', retry: { maxAttempts: 1 } } },
    });
    return { broker, queue, send: (uuid) => broker.invoke({
      sourceMpId: source, instanceId: 'equipment', capabilityToken, activity: `${source}.${name}`,
      args: kiosk ? { ticket: 'private-ticket', events: [{ uuid }] } : { uuid, asset_id: 27, replay: true }, idempotencyKey: uuid,
    }) };
  }
  const offline = await runtime(false);
  expect((await offline.send(key)).status).toBe('queued_offline');
  expect(serverInvoke).not.toHaveBeenCalled();
  if (kiosk) {
    expect(offline.broker.queuedWrites(source)[0].args).toEqual({});
    expect(JSON.stringify(await offline.broker.records.query({}))).not.toContain('private-ticket');
  }
  clock += 8 * 86400000;
  const restored = await runtime(true);
  expect(restored.queue.all()).toHaveLength(1);
  expect(await restored.broker.drainOfflineQueue()).toEqual([expect.objectContaining({ ok: true })]);
  expect(serverInvoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    idempotencyKey: key, restoreContext: expect.objectContaining({ replayed: true, queuedAt: start, mpId: source }),
  }));
  if (kiosk) {
    expect(serverInvoke.mock.calls[0][0].args.ticket).toBe('private-ticket');
    expect(JSON.stringify(await restored.broker.records.query({}))).not.toContain('private-ticket');
  }
  expect(restored.queue.all()).toEqual([]);
  await restored.send('8caaf4c7-a829-4c25-8b77-78bbbb306759');
  expect(serverInvoke).toHaveBeenCalledTimes(2);
  expect(serverInvoke.mock.calls[1][0]).not.toHaveProperty('restoreContext');
});
