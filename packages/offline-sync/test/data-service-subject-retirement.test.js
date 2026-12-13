// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDataService, createDataStore, createMemoryStoreBackend } from '../src/index';
import { createHostStoreChangeFeed, observeHostStorePort, retirementEvent } from '../src/host-store/index.js';

const ORIGIN = 'https://api.example.test';
const SHOWN = JSON.stringify(['location-view-v1', 'TeamMember:44', 'lm:12,13;subtree']);
const RETIRED = JSON.stringify(['location-view-v1', 'TeamMember:44', 'pending']);
const ownerOf = (subjectKey) => JSON.stringify([ORIGIN, '31', 'TeamMember', '44', subjectKey]);

const stopped = [];
afterEach(() => stopped.splice(0).forEach((stop) => stop()));

function serviceOn(feed, subjectKey) {
  const store = createDataStore({ name: 'locations', backend: createMemoryStoreBackend() });
  const fetch = vi.fn(async () => [{ id: '12' }, { id: '13' }]);
  const data = createDataService({
    resolve: (name) => (name === 'locations' ? { store, decl: { keyPath: 'id' } } : null),
    feed,
    changeOwner: ownerOf(subjectKey),
    now: () => 1000,
  });
  stopped.push(() => data.dispose());
  data.source('locations', { fetch, read: {} });
  return { data, fetch };
}

describe('retiring one subject of a viewer', () => {
  it('announces the subject it retired', () => {
    expect(retirementEvent({ authorityOrigin: ORIGIN, viewerId: '31', subjectKey: RETIRED }))
      .toEqual({ type: 'purge', principal: JSON.stringify([ORIGIN, '31']), subjectKey: RETIRED });
  });

  it('leaves the copy on show fresh and its read whole; the retired copy and a sign-out still lose coverage', async () => {
    const feed = createHostStoreChangeFeed({ BroadcastChannelImpl: null });
    stopped.push(() => feed.close());
    const port = observeHostStorePort({ retirePrincipal: async () => ({ ok: true }) }, feed);
    const shown = serviceOn(feed, SHOWN);
    const retired = serviceOn(feed, RETIRED);
    await shown.data.refresh('locations', { mode: 'visible' });
    await retired.data.refresh('locations', { mode: 'visible' });

    await port.retirePrincipal({ authorityOrigin: ORIGIN, viewerId: '31', subjectKey: RETIRED });
    expect(shown.data.status('locations')).toMatchObject({ state: 'fresh', syncedAt: 1000 });
    expect(retired.data.status('locations')).toMatchObject({ state: 'stale', syncedAt: null });

    await port.retirePrincipal({ authorityOrigin: ORIGIN, viewerId: '31' });
    expect(shown.data.status('locations')).toMatchObject({ state: 'stale', syncedAt: null });
  });

  it('lets a whole read in flight on the copy on show land when another copy is retired meanwhile', async () => {
    const feed = createHostStoreChangeFeed({ BroadcastChannelImpl: null });
    stopped.push(() => feed.close());
    const port = observeHostStorePort({ retirePrincipal: async () => ({ ok: true }) }, feed);
    const shown = serviceOn(feed, SHOWN);
    let answer;
    shown.fetch.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const reading = shown.data.refresh('locations', { mode: 'visible' });
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    await port.retirePrincipal({ authorityOrigin: ORIGIN, viewerId: '31', subjectKey: RETIRED });
    answer([{ id: '12' }, { id: '13' }]);
    await expect(reading).resolves.not.toThrow();
    expect(shown.data.status('locations')).toMatchObject({ state: 'fresh' });
    expect((await shown.data.read('locations')).map((row) => row.id)).toEqual(['12', '13']);
  });
});
