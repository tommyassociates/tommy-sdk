// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { createBroker, createFakeIssuer } from '../../actions-runtime/src/index.js';
import { createDataService, createDataStore, createMemoryStoreBackend } from '../src/index.js';

function heldScheduler() {
  const held = [];
  return {
    held,
    request(job) { return new Promise((resolve, reject) => { held.push({ job, resolve, reject }); }); },
    async run() {
      for (const { job, resolve, reject } of held.splice(0)) {
        if (job.valid && !job.valid()) reject(Object.assign(new Error('Refresh no longer current'), { code: 'REFRESH_DROPPED' }));
        else {
          try { resolve(await job.run(() => true)); } catch (error) { reject(error); } // eslint-disable-line no-await-in-loop
        }
      }
    },
  };
}

function service() {
  const scheduler = heldScheduler();
  const store = createDataStore({ name: 'active', backend: createMemoryStoreBackend() });
  const data = createDataService({
    resolve: (name) => (name === 'active' ? { store, decl: { keyPath: 'id' } } : null),
    principal: { id: 'p1' },
    foreground: () => true,
    scheduler,
  });
  const fetch = vi.fn(async () => [{ id: '1' }]);
  const byPage = vi.fn(async () => [{ id: '2' }]);
  const byIds = vi.fn(async ({ ids }) => ids.map((id) => ({ id })));
  data.source('active', {
    fetch,
    methods: {
      byPage: { params: { name: { type: 'string' } }, fetch: byPage },
      byIds: { params: { ids: { type: 'ids', max: 5 } }, batch: 'ids', fetch: byIds },
    },
  });
  return { data, scheduler, fetch, byPage };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

describe('a collection refresh with stillWanted', () => {
  it('is dropped before it runs once its asker no longer wants it', async () => {
    const { data, scheduler, fetch } = service();
    let wanted = true;
    const read = data.refresh('active', { mode: 'visible', fromNow: true, stillWanted: () => wanted });
    expect(scheduler.held).toHaveLength(1);
    expect(scheduler.held[0].job.valid()).toBe(true);
    wanted = false;
    expect(scheduler.held[0].job.valid()).toBe(false);
    await scheduler.run();
    await expect(read).rejects.toMatchObject({ code: 'REFRESH_DROPPED' });
    expect(fetch).not.toHaveBeenCalled();
    expect(data.status('active').state).not.toBe('error');
  });

  it('stays valid while any asker of the read still wants it', async () => {
    const { data, scheduler, fetch } = service();
    let first = true;
    const second = true;
    const a = data.refresh('active', { mode: 'visible', stillWanted: () => first });
    const b = data.refresh('active', { mode: 'visible', stillWanted: () => second });
    expect(scheduler.held).toHaveLength(1);
    first = false;
    expect(scheduler.held[0].job.valid()).toBe(true);
    await scheduler.run();
    await Promise.all([a, b]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('stays valid for good once an asker without stillWanted joins', async () => {
    const { data, scheduler, fetch } = service();
    let wanted = true;
    const a = data.refresh('active', { mode: 'visible', stillWanted: () => wanted });
    const b = data.refresh('active', { mode: 'visible' });
    wanted = false;
    expect(scheduler.held[0].job.valid()).toBe(true);
    await scheduler.run();
    await Promise.all([a, b]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps stillWanted for a read queued after one already in flight', async () => {
    const { data, scheduler, fetch } = service();
    let wanted = true;
    const first = data.refresh('active', { mode: 'visible' });
    const after = data.refresh('active', { mode: 'visible', fromNow: true, stillWanted: () => wanted });
    await scheduler.run();
    await first;
    await settle();
    expect(scheduler.held).toHaveLength(1);
    wanted = false;
    expect(scheduler.held[0].job.valid()).toBe(false);
    await scheduler.run();
    await expect(after).rejects.toMatchObject({ code: 'REFRESH_DROPPED' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('never starts a read queued after another once its asker has gone', async () => {
    const { data, scheduler, fetch } = service();
    let wanted = true;
    const first = data.refresh('active', { mode: 'visible' });
    const after = data.refresh('active', { mode: 'visible', fromNow: true, stillWanted: () => wanted });
    wanted = false;
    await scheduler.run();
    await first;
    await expect(after).rejects.toMatchObject({ code: 'REFRESH_DROPPED' });
    expect(scheduler.held).toHaveLength(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reads once begun even if its asker leaves meanwhile', async () => {
    const { data, scheduler, fetch } = service();
    let wanted = true;
    const read = data.refresh('active', { mode: 'visible', fromNow: true, stillWanted: () => wanted });
    const [{ job, resolve }] = scheduler.held.splice(0);
    let checked = null;
    const running = job.run(() => { checked = job.valid(); return checked; });
    wanted = false;
    resolve(await running);
    await read;
    expect(checked).toBe(true);
    expect(job.valid()).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a stillWanted that is not a function', async () => {
    const { data } = service();
    await expect(data.refresh('active', { stillWanted: true })).rejects.toMatchObject({ code: 'DATA_INVALID' });
  });

  it('runs as before without stillWanted', async () => {
    const { data, scheduler, fetch } = service();
    const read = data.refresh('active', { mode: 'visible', fromNow: true });
    expect(scheduler.held[0].job.valid()).toBe(true);
    await scheduler.run();
    await read;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('a refresh method with stillWanted', () => {
  const page = { collection: 'active', method: 'byPage', params: { name: 'recent' } };

  it('is dropped before it runs once its asker no longer wants it', async () => {
    const { data, scheduler, byPage } = service();
    let wanted = true;
    const read = data.refresh(page, { mode: 'visible', fromNow: true, stillWanted: () => wanted });
    expect(scheduler.held).toHaveLength(1);
    expect(scheduler.held[0].job.valid()).toBe(true);
    wanted = false;
    expect(scheduler.held[0].job.valid()).toBe(false);
    await scheduler.run();
    await expect(read).rejects.toMatchObject({ code: 'REFRESH_DROPPED', retryable: false });
    expect(byPage).not.toHaveBeenCalled();
    const status = data.status(page);
    expect(status.state).toBe('stale');
    expect(status.error).toBeNull();
  });

  it('starts no read when its asker has already gone', async () => {
    const { data, scheduler, byPage } = service();
    await expect(data.refresh(page, { mode: 'visible', fromNow: true, stillWanted: () => false }))
      .rejects.toMatchObject({ code: 'REFRESH_DROPPED' });
    expect(scheduler.held).toHaveLength(0);
    expect(byPage).not.toHaveBeenCalled();
  });

  it('stays valid while a joined asker still wants it', async () => {
    const { data, scheduler, byPage } = service();
    let first = true;
    const a = data.refresh(page, { mode: 'visible', stillWanted: () => first });
    const b = data.refresh(page, { mode: 'visible', stillWanted: () => true });
    expect(scheduler.held).toHaveLength(1);
    first = false;
    expect(scheduler.held[0].job.valid()).toBe(true);
    await scheduler.run();
    await Promise.all([a, b]);
    expect(byPage).toHaveBeenCalledTimes(1);
  });

  it('stays valid for good once an asker without stillWanted joins', async () => {
    const { data, scheduler, byPage } = service();
    let wanted = true;
    const a = data.refresh(page, { mode: 'visible', stillWanted: () => wanted });
    const b = data.refresh(page, { mode: 'visible' });
    wanted = false;
    expect(scheduler.held[0].job.valid()).toBe(true);
    await scheduler.run();
    await Promise.all([a, b]);
    expect(byPage).toHaveBeenCalledTimes(1);
  });

  it('reads once begun even if its asker leaves meanwhile', async () => {
    const { data, scheduler, byPage } = service();
    let wanted = true;
    const read = data.refresh(page, { mode: 'visible', fromNow: true, stillWanted: () => wanted });
    const [{ job, resolve }] = scheduler.held.splice(0);
    let checked = null;
    const running = job.run(() => { checked = job.valid(); return checked; });
    wanted = false;
    resolve(await running);
    await read;
    expect(checked).toBe(true);
    expect(byPage).toHaveBeenCalledTimes(1);
    expect(data.status(page).state).toBe('fresh');
  });

  it('exposes whether a running method may issue a continuation as its askers leave or join', async () => {
    const { data, scheduler, byPage } = service();
    let interested = true;
    let methodContext;
    let finish;
    byPage.mockImplementation((_params, context) => {
      methodContext = context;
      return new Promise((resolve) => { finish = resolve; });
    });
    const first = data.refresh(page, { mode: 'visible', stillWanted: () => interested });
    const [{ job, resolve }] = scheduler.held.splice(0);
    const running = job.run(job.valid);
    await settle();
    const before = methodContext.canContinue?.();
    interested = false;
    const afterRetirement = methodContext.canContinue?.();
    const joined = data.refresh(page, { mode: 'visible', stillWanted: () => true });
    const afterJoin = methodContext.canContinue?.();

    finish([{ id: '2' }]);
    resolve(await running);
    await Promise.all([first, joined]);
    expect([before, afterRetirement, afterJoin]).toEqual([true, false, true]);
    expect(byPage).toHaveBeenCalledOnce();
    data.dispose();
  });

  it('tracks visible method demand separately from a running shared result', async () => {
    const { data, scheduler, byPage } = service();
    let firstWants = true;
    let secondWants = true;
    let finish;
    byPage.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const first = data.refresh(page, { mode: 'visible', stillWanted: () => firstWants });
    const [{ job, resolve }] = scheduler.held.splice(0);
    const running = job.run(job.valid);
    await settle();
    expect(job.visibleDemand()).toBe(true);
    firstWants = false;
    expect(job.visibleDemand()).toBe(false);
    expect(job.valid()).toBe(true);

    const second = data.refresh(page, { mode: 'visible', stillWanted: () => secondWants });
    expect(job.visibleDemand()).toBe(true);
    secondWants = false;
    expect(job.visibleDemand()).toBe(false);
    expect(scheduler.held).toHaveLength(0);
    finish([{ id: '2' }]);
    resolve(await running);
    await Promise.all([first, second]);
    expect(byPage).toHaveBeenCalledOnce();
    expect(data.status(page).state).toBe('fresh');
  });

  it('unions authenticated cross-MP caller visibility without restarting a scoped read', async () => {
    const { data, scheduler, byPage } = service();
    scheduler.raise = vi.fn(() => true);
    const visible = new Map([['dashboard-1', false], ['calendar-1', true]]);
    const issuer = createFakeIssuer();
    const resolveVisibility = vi.fn(({ instanceId }) =>
      visible.has(instanceId) ? () => visible.get(instanceId) : null);
    const broker = createBroker({ capabilityService: issuer, enforceConditionScopes: true,
      conditionCallerVisibility: resolveVisibility });
    const mp = id => ({ id, version: '1.0.0', publisher: { type: 'first_party' },
      triggers: {}, activities: {}, actions: {}, conditions: {} });
    const provider = mp('scheduling');
    provider.conditions.shifts_in_range = {
      description: 'Reads a scope', inputSchema: { type: 'object' }, returnSchema: { type: 'array' }, latencyBudgetMs: 5000,
    };
    let asks = 0;
    broker.registerMp(provider, { handlers: { conditions: {
      shifts_in_range: async (_args, { visibleWhile }) => {
        asks += 1;
        const answer = await data.refresh(page, { mode: 'visible', ...(visibleWhile ? { visibleWhile } : {}) });
        return answer.keys;
      },
    } } });
    broker.registerMp(mp('dashboard'));
    broker.registerMp(mp('calendar'));
    const caller = async (id, scopes = ['read:shifts']) => {
      const instanceId = id + '-1';
      const capabilityToken = await issuer.issue(id, '1.0.0', 'team-1', scopes, instanceId);
      return () => broker.query({ sourceMpId: id, instanceId, capabilityToken,
        condition: 'scheduling.shifts_in_range', args: {} });
    };
    const denied = await caller('calendar', []);
    await expect(denied()).rejects.toMatchObject({ code: 'PermissionDenied' });
    expect(resolveVisibility).not.toHaveBeenCalled();

    const dashboard = await caller('dashboard');
    const calendar = await caller('calendar');
    let finish;
    byPage.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const first = dashboard().catch(error => error);
    for (let i = 0; i < 30 && scheduler.held.length === 0; i += 1) await settle();
    const [{ job, resolve }] = scheduler.held.splice(0);
    const running = job.run(job.valid);
    await settle();
    let second;
    try {
      expect(job.visibleDemand()).toBe(false);
      second = calendar();
      for (let i = 0; i < 30 && asks < 2; i += 1) await settle();
      expect(asks).toBe(2);
      expect(job.visibleDemand()).toBe(true);
      expect(scheduler.raise).toHaveBeenCalledWith(job.key, expect.objectContaining({ visible: true }));
      visible.set('dashboard-1', true);
      visible.set('calendar-1', false);
      expect(job.visibleDemand()).toBe(true);
      visible.set('dashboard-1', false);
      expect(job.visibleDemand()).toBe(false);
      expect(job.valid()).toBe(true);
      expect(scheduler.held).toHaveLength(0);
    } finally {
      finish([{ id: '2' }]);
      resolve(await running);
      await Promise.all([first, second]);
    }
    expect(await first).toEqual(['2']);
    expect(await second).toEqual(['2']);
    expect(await data.read('active', ['2'])).toEqual([{ id: '2' }]);
    expect(byPage).toHaveBeenCalledOnce();
    expect(resolveVisibility.mock.calls.map(([caller]) => caller.instanceId)).toEqual(['dashboard-1', 'calendar-1']);
  });

  it('asks the scheduler to raise an already running silent method when a visible caller joins', async () => {
    const { data, scheduler, byPage } = service();
    scheduler.raise = vi.fn(() => true);
    let shown = true;
    let finish;
    byPage.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const silent = data.refresh(page, { mode: 'silent' });
    const [{ job, resolve }] = scheduler.held.splice(0);
    const running = job.run(job.valid);
    await settle();
    expect(job.visibleDemand()).toBe(false);

    const visible = data.refresh(page, { mode: 'visible', visibleWhile: () => shown });
    expect(scheduler.raise).toHaveBeenCalledWith(job.key, expect.objectContaining({ visible: true }));
    expect(job.visibleDemand()).toBe(true);
    shown = false;
    expect(job.visibleDemand()).toBe(false);
    expect(job.valid()).toBe(true);

    finish([{ id: '2' }]);
    resolve(await running);
    await Promise.all([silent, visible]);
    expect(byPage).toHaveBeenCalledOnce();
  });

  it('retains a dashboard transport while a detached view yields to visible work', async () => {
    const { data, scheduler, byPage } = service();
    let shown = true;
    const dashboard = data.refresh(page, { mode: 'visible', visibleWhile: () => shown });
    const [{ job }] = scheduler.held;
    expect(job.visibleDemand()).toBe(true);
    shown = false;
    const silent = data.refresh(page);
    expect(job.visibleDemand()).toBe(false);
    expect(job.valid()).toBe(true);
    await scheduler.run();
    await Promise.all([dashboard, silent]);
    expect(byPage).toHaveBeenCalledOnce();
    expect(data.status(page).state).toBe('fresh');
  });

  it('treats an asker that throws as no longer waiting', async () => {
    const { data, scheduler, byPage } = service();
    const read = data.refresh(page, { mode: 'visible', fromNow: true, stillWanted: () => { throw new Error('gone'); } })
      .catch((error) => error);
    expect(scheduler.held).toHaveLength(0);
    expect(await read).toMatchObject({ code: 'REFRESH_DROPPED' });
    expect(byPage).not.toHaveBeenCalled();
  });

  it('rejects stillWanted on a batched method', async () => {
    const { data } = service();
    await expect(data.refresh({ collection: 'active', method: 'byIds', params: { ids: ['1'] } }, { stillWanted: () => true }))
      .rejects.toMatchObject({ code: 'DATA_UNSUPPORTED' });
  });

  it('rejects a stillWanted that is not a function', async () => {
    const { data } = service();
    await expect(data.refresh(page, { stillWanted: 1 })).rejects.toMatchObject({ code: 'DATA_INVALID' });
  });
});
