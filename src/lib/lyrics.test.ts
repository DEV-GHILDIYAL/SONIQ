import type { Track } from '@/sources/types';
import { mockFetch } from '@/test/mockFetch';

const mockDisk = new Map<string, ArrayBuffer>();
jest.mock('./fileKvCache', () => ({
  FileKvCache: class {
    get = async (k: string) => mockDisk.get(k);
    set = async (k: string, v: ArrayBuffer) => void mockDisk.set(k, v);
  },
}));
const mockCaptions = jest.fn();
jest.mock('@/sources/registry', () => ({ getCaptions: () => mockCaptions() }));
jest.mock('./updates', () => ({ currentVersion: () => '1.2.3' }));

const song = { title: 'Believer', artist: 'Imagine Dragons', durationSec: 204 };
const record = {
  trackName: 'Believer',
  artistName: 'Imagine Dragons',
  duration: 204,
  plainLyrics: 'First things first',
  syncedLyrics: '[00:01.00]First things first',
};

/** A fresh copy of the module is an app restart: memory is gone, the disk stays. */
const restart = () => {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('./lyrics') as typeof import('./lyrics');
};

beforeEach(() => mockDisk.clear());
afterEach(() => jest.restoreAllMocks());

it('looks a song up once, then serves it and its offset from disk', async () => {
  const fetch = mockFetch([['lrclib.net', [record]]]);
  const first = restart();
  const got = await first.loadLyrics('a', song);
  expect(got.lyrics?.synced).toEqual([{ timeSec: 1, text: 'First things first' }]);
  expect(fetch).toHaveBeenCalledTimes(1);
  const init = (fetch.mock.calls[0] as unknown[])[1] as RequestInit;
  expect(init.headers).toMatchObject({ 'User-Agent': expect.stringContaining('SONIQ v1.2.3') });
  await first.saveLyricsOffset('a', 1.5);

  // Offline after a restart: only the disk can answer.
  mockFetch([['lrclib.net', new Error('offline')]]);
  expect((await restart().loadLyrics('a', song)).offsetSec).toBe(1.5);
});

it('remembers "not found" for 7 days', async () => {
  const fetch = mockFetch([['lrclib.net', []]]);
  const { loadLyrics } = restart();
  expect((await loadLyrics('a', song)).lyrics).toBeNull();
  const calls = fetch.mock.calls.length;
  await loadLyrics('a', song);
  expect(fetch).toHaveBeenCalledTimes(calls);

  const later = Date.now() + 8 * 24 * 60 * 60 * 1000;
  jest.spyOn(Date, 'now').mockReturnValue(later);
  await loadLyrics('a', song);
  expect(fetch.mock.calls.length).toBeGreaterThan(calls);
});

it('does not remember a failed lookup', async () => {
  mockFetch([['lrclib.net', new Error('offline')]]);
  const { loadLyrics } = restart();
  await expect(loadLyrics('a', song)).rejects.toThrow(/network/i);
  mockFetch([['lrclib.net', [record]]]);
  expect((await loadLyrics('a', song)).lyrics).not.toBeNull();
});

describe('measured timing', () => {
  const track = { id: 'a', source: 'youtube', ...song } as Track;
  const text = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen';
  const load = async () => {
    mockFetch([['lrclib.net', [{ ...record, syncedLyrics: `[00:01.00]${text}` }]]]);
    const lyrics = restart();
    await lyrics.loadLyrics('a', song);
    return lyrics;
  };
  beforeEach(() => mockCaptions.mockReset().mockResolvedValue([{ timeSec: 5, text }]));

  it('is saved, and measured only once', async () => {
    const lyrics = await load();
    expect((await lyrics.measureLyricsOffset(track))?.offsetSec).toBe(4);
    await lyrics.saveLyricsOffset('a', 0);
    expect(await lyrics.measureLyricsOffset(track)).toBeNull();
    expect((await lyrics.loadLyrics('a', song)).offsetSec).toBe(0);
  });

  it("never replaces the listener's own correction, even one made meanwhile", async () => {
    const lyrics = await load();
    mockCaptions.mockImplementation(async () => {
      await lyrics.saveLyricsOffset('a', 2.5);
      return [{ timeSec: 5, text }];
    });
    expect(await lyrics.measureLyricsOffset(track)).toBeNull();
    expect((await lyrics.loadLyrics('a', song)).offsetSec).toBe(2.5);
  });

  it('tries again next time when captions could not be loaded', async () => {
    const lyrics = await load();
    mockCaptions.mockRejectedValueOnce(new Error('429'));
    await expect(lyrics.measureLyricsOffset(track)).rejects.toThrow('429');
    expect((await lyrics.measureLyricsOffset(track))?.offsetSec).toBe(4);
  });
});

it('waits as long as the server asks after a 429', async () => {
  const fetch = jest.fn(async () => ({
    ok: false,
    status: 429,
    headers: new Headers({ 'Retry-After': '30' }),
  }));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  const { loadLyrics } = restart();
  await expect(loadLyrics('a', song)).rejects.toThrow(/busy/);
  await expect(loadLyrics('b', song)).rejects.toThrow(/busy/);
  expect(fetch).toHaveBeenCalledTimes(1);

  const later = Date.now() + 31_000;
  jest.spyOn(Date, 'now').mockReturnValue(later);
  mockFetch([['lrclib.net', [record]]]);
  expect((await loadLyrics('a', song)).lyrics).not.toBeNull();
});
