import { isTrackUnavailable } from '@/lib/errors';
import { MediaDownloadError } from '@/lib/mediaCache';
import { useSourceHealthStore } from '@/store/sourceHealthStore';
import { __resetYouTubeForTests, createYouTubeSource } from './youtube';

const mockSearch = jest.fn();
const mockGetBasicInfo = jest.fn();
const mockGetLyrics = jest.fn();
const mockDownload = jest.fn();
const mockCached = jest.fn();
const mockClearSession = jest.fn();
const mockCreate = jest.fn();

jest.mock('@/lib/mediaCache', () => ({
  downloadMedia: (...args: unknown[]) => mockDownload(...args),
  getCachedMedia: (...args: unknown[]) => mockCached(...args),
  MediaDownloadError: class extends Error {
    status?: number;
    constructor(message: string, httpStatus?: number) {
      super(message);
      this.status = httpStatus;
    }
  },
}));

jest.mock('@/lib/fileKvCache', () => ({
  FileKvCache: class {
    cache_dir = 'test';
    clear = () => mockClearSession();
  },
}));

jest.mock('youtubei.js', () => ({
  Innertube: {
    create: async (options: unknown) => {
      mockCreate(options);
      return {
        search: mockSearch,
        getBasicInfo: mockGetBasicInfo,
        music: { getLyrics: mockGetLyrics },
      };
    },
  },
  YTNodes: {
    Video: class {
      video_id: string;
      title: string;
      duration = { seconds: 100 };
      constructor(raw: { videoId: string; title: string }) {
        this.video_id = raw.videoId;
        this.title = raw.title;
      }
    },
  },
  Constants: { CLIENTS: { VISIONOS: { USER_AGENT: 'vision-ua' } } },
}));

const track = {
  id: 'youtube:abcdefghijk',
  title: 'Safal',
  artist: 'Emiway',
  durationSec: 174,
  source: 'youtube' as const,
};

const info = (status = 'OK', reason = '') => ({
  playability_status: { status, reason },
  chooseFormat: () => ({
    itag: 140,
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    content_length: 2_800_000,
    url: 'https://rr1.googlevideo.com/videoplayback?c=VISIONOS',
    decipher: async () => '',
  }),
});

/** Statuses of the stream URL checks, in order; the last one repeats. */
function mockUrlStatus(...statuses: number[]) {
  const fn = jest.fn(async () => {
    const status = statuses.length > 1 ? statuses.shift() : statuses[0];
    return { ok: status === 200, status } as Response;
  });
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

/** Route-based fetch mock for the server fallback. */
function mockServer(routes: Record<string, [number, unknown]>) {
  const fn = jest.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const hit = Object.entries(routes).find(([path]) => url.includes(path));
    const [status, body] = hit?.[1] ?? [404, {}];
    return { ok: status < 300, status, headers: new Headers(), json: async () => body } as Response;
  });
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => {
  __resetYouTubeForTests();
  mockSearch.mockReset();
  mockGetBasicInfo.mockReset();
  mockDownload.mockReset().mockResolvedValue('file:///cache/youtube/abcdefghijk.m4a');
  mockCached.mockReset().mockReturnValue(null);
  mockCreate.mockClear();
  mockClearSession.mockClear();
  mockUrlStatus(200);
  useSourceHealthStore.setState({ bySource: {} });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('youtube source (on-device, VISIONOS)', () => {
  const source = createYouTubeSource();

  it('reads automatic captions word by word, and pauses after a refusal', async () => {
    const caption_tracks = [
      { kind: undefined, base_url: 'https://yt.test/timedtext?lang=en&fmt=srv3' },
      { kind: 'asr', base_url: 'https://yt.test/timedtext?lang=hi&fmt=srv3' },
    ];
    mockGetBasicInfo.mockResolvedValue({ ...info(), captions: { caption_tracks } });
    const events = [
      { tStartMs: 4720, segs: [{ utf8: 'hola' }, { utf8: ' amigo', tOffsetMs: 920 }] },
    ];
    const fetch = mockServer({ 'lang=hi&fmt=json3': [200, { events: [...events, {}] }] });
    expect(await source.getCaptions?.(track)).toEqual([
      { timeSec: 4.72, text: 'hola' },
      { timeSec: 5.64, text: ' amigo' },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);

    const refused = mockServer({ timedtext: [429, {}] });
    await expect(source.getCaptions?.(track)).rejects.toThrow('429');
    await expect(source.getCaptions?.(track)).rejects.toThrow('paused');
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it('tells a song without lyrics from a failed lookup', async () => {
    mockGetLyrics.mockResolvedValueOnce({ description: { toString: () => 'Hola\n' } });
    expect(await source.getPlainLyrics?.(track)).toBe('Hola');
    mockGetLyrics.mockRejectedValueOnce(new Error('Could not find target tab.'));
    expect(await source.getPlainLyrics?.(track)).toBe('');
    mockGetLyrics.mockRejectedValueOnce(
      Object.assign(new Error('Lyrics not available'), { info: 'abcdefghijk' }),
    );
    expect(await source.getPlainLyrics?.(track)).toBe('');
    mockGetLyrics.mockRejectedValueOnce(new Error('Network request failed'));
    await expect(source.getPlainLyrics?.(track)).rejects.toThrow('Network');
  });

  it('searches on-device and drops items without duration', async () => {
    mockSearch.mockResolvedValue({
      videos: [
        {
          video_id: 'abcdefghijk',
          title: { toString: () => 'Safal' },
          author: { name: 'Emiway Bantai' },
          duration: { seconds: 174 },
        },
        { video_id: 'live1234567', title: { toString: () => 'Live' }, duration: { seconds: 0 } },
      ],
    });
    const tracks = await source.search('safal', 10);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({ id: 'youtube:abcdefghijk', artist: 'Emiway Bantai' });
  });

  it('hands over each song while the search answer is still arriving', async () => {
    const pieces = [
      '{"items":[{"videoRenderer":{"videoId":"one","title":"One"}},{"videoRen',
      'derer":{"videoId":"two","title":"Two"}}',
      ']}',
    ].map((text) => new TextEncoder().encode(text));
    const net = jest.fn(async (..._args: unknown[]) => ({
      ok: true,
      status: 200,
      headers: {},
      body: {
        getReader: () => ({
          read: async () => ({ done: pieces.length === 0, value: pieces.shift() }),
        }),
      },
    }));
    globalThis.fetch = net as unknown as typeof fetch;
    let whole: unknown;
    mockSearch.mockImplementation(async (query: string) => {
      const options = mockCreate.mock.calls.at(-1)?.[0] as { fetch: typeof fetch };
      const res = await options.fetch('https://www.youtube.com/youtubei/v1/search?alt=json', {
        body: JSON.stringify({ query }),
      });
      whole = await res.json();
      return { videos: [] };
    });
    const { signal } = new AbortController();
    const seen: string[] = [];
    await source.search('hola', 10, signal, (tracks) => {
      seen.push(tracks.map((t) => t.title).join());
    });
    expect(seen).toEqual(['One', 'One,Two']);
    expect(whole).toMatchObject({ items: [{}, {}] });
    expect(net.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit', signal });
  });

  it('maps lockup results with content_id and metadata title', async () => {
    mockSearch.mockResolvedValue({
      videos: [
        {
          type: 'LockupView',
          content_id: 'abcdefghijk',
          content_type: 'VIDEO',
          metadata: { title: { toString: () => 'Safal' } },
          duration: { seconds: 0, text: '2:54' },
          content_image: { image: [{ url: 'https://img.example/safal.jpg' }] },
        },
      ],
    });
    await expect(source.search('safal', 10)).resolves.toMatchObject([
      {
        id: 'youtube:abcdefghijk',
        title: 'Safal',
        durationSec: 174,
        artworkUrl: 'https://img.example/safal.jpg',
      },
    ]);
  });

  it('reads duration from badge, keeps unknown length and skips shorts/live', async () => {
    mockSearch.mockResolvedValue({
      videos: [
        {
          type: 'LockupView',
          content_id: 'badge123456',
          content_type: 'VIDEO',
          metadata: { title: { toString: () => 'Badge song' } },
          content_image: { overlays: [{ badges: [{ text: '3:22' }] }] },
        },
        {
          type: 'LockupView',
          content_id: 'unknown1234',
          content_type: 'VIDEO',
          metadata: { title: { toString: () => 'Unknown length' } },
        },
        {
          type: 'LockupView',
          content_id: 'short123456',
          content_type: 'SHORT',
          metadata: { title: { toString: () => 'Short' } },
        },
        {
          type: 'LockupView',
          content_id: 'live1234567',
          content_type: 'VIDEO',
          metadata: { title: { toString: () => 'Live now' } },
          content_image: { overlays: [{ badges: [{ text: 'LIVE' }] }] },
        },
      ],
    });
    const tracks = await source.search('songs', 10);
    expect(tracks.map((t) => t.id)).toEqual(['youtube:badge123456', 'youtube:unknown1234']);
    expect(tracks[0]?.durationSec).toBe(202);
    expect(tracks[1]?.durationSec).toBe(0);
  });

  it('marks health broken when the self-test search has no playable videos', async () => {
    mockSearch.mockResolvedValue({ videos: [] });
    const health = await source.checkHealth!();
    expect(health).toMatchObject({ ok: false, stage: 'on-device' });
    expect(health.details.join('\n')).toContain('nodes: none');
  });

  it('resolves with the VISIONOS client and downloads with its User-Agent', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    await expect(source.getStreamUrl(track)).resolves.toBe('file:///cache/youtube/abcdefghijk.m4a');
    expect(mockGetBasicInfo).toHaveBeenCalledWith('abcdefghijk', { client: 'VISIONOS' });
    expect(mockDownload).toHaveBeenCalledWith(
      'https://rr1.googlevideo.com/videoplayback?c=VISIONOS',
      'youtube',
      'abcdefghijk.m4a',
      2_800_000,
      { headers: { 'User-Agent': 'vision-ua' } },
    );
  });

  it('plays from cache without asking YouTube', async () => {
    mockCached.mockReturnValue('file:///cache/youtube/abcdefghijk.m4a');
    await expect(source.getStreamUrl(track)).resolves.toBe('file:///cache/youtube/abcdefghijk.m4a');
    expect(mockGetBasicInfo).not.toHaveBeenCalled();
  });

  it('shares one download between two getStreamUrl calls', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    await Promise.all([source.getStreamUrl(track), source.getStreamUrl(track)]);
    expect(mockDownload).toHaveBeenCalledTimes(1);
  });

  it('streams directly with the VISIONOS User-Agent and caches in background', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    await expect(source.getPlaybackSource!(track)).resolves.toEqual({
      uri: 'https://rr1.googlevideo.com/videoplayback?c=VISIONOS',
      headers: { 'User-Agent': 'vision-ua' },
      canDownloadFallback: true,
    });
    expect(mockDownload).toHaveBeenCalledTimes(1);
  });

  it('prefetch only resolves the URL, then play reuses it', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    await source.prefetch!(track);
    await expect(source.getPlaybackSource!(track)).resolves.toMatchObject({
      uri: 'https://rr1.googlevideo.com/videoplayback?c=VISIONOS',
    });
    expect(mockGetBasicInfo).toHaveBeenCalledTimes(1);
    expect(mockDownload).toHaveBeenCalledTimes(1);
  });

  it('replaces a refused session, also on disk, before playing', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    const check = mockUrlStatus(403, 200);
    await expect(source.getPlaybackSource!(track)).resolves.toMatchObject({
      uri: 'https://rr1.googlevideo.com/videoplayback?c=VISIONOS',
    });
    expect(check).toHaveBeenCalledWith(
      'https://rr1.googlevideo.com/videoplayback?c=VISIONOS',
      expect.objectContaining({ method: 'HEAD', headers: { 'User-Agent': 'vision-ua' } }),
    );
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(mockClearSession).toHaveBeenCalledTimes(1);
  });

  it('replaces a refused session only once when two songs hit it together', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    mockUrlStatus(403, 403, 200);
    await Promise.all([
      source.getPlaybackSource!(track),
      source.getPlaybackSource!({ ...track, id: 'youtube:bbbbbbbbbbb' }),
    ]);
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('keeps the session when the URL check itself fails', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    globalThis.fetch = jest.fn().mockRejectedValue(new Error('offline')) as typeof fetch;
    await expect(source.getPlaybackSource!(track)).resolves.toBeDefined();
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('never sends stored cookies, they carry the refused visitor', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    await source.getPlaybackSource!(track);
    const { fetch: sessionFetch } = mockCreate.mock.calls[0][0] as { fetch: typeof fetch };
    const net = mockUrlStatus(200);
    await sessionFetch('https://www.youtube.com/sw.js_data', { credentials: 'include' });
    expect(net).toHaveBeenCalledWith('https://www.youtube.com/sw.js_data', {
      credentials: 'omit',
    });
  });

  it('gives up after six refused sessions and the self-test says so', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    mockUrlStatus(403);
    await expect(source.getPlaybackSource!(track)).rejects.toThrow('403');
    expect(mockCreate).toHaveBeenCalledTimes(6);

    mockSearch.mockResolvedValue({
      videos: [{ video_id: 'abcdefghijk', title: 'Safal', duration: { seconds: 174 } }],
    });
    await expect(source.checkHealth!()).resolves.toMatchObject({ ok: false });
  });

  it('marks removed videos unavailable', async () => {
    mockGetBasicInfo.mockResolvedValue(info('ERROR', 'Video unavailable'));
    const err = await source.getStreamUrl(track).catch((e: unknown) => e);
    expect(isTrackUnavailable(err)).toBe(true);
  });

  it('marks removed videos unavailable before streaming too', async () => {
    mockGetBasicInfo.mockResolvedValue(info('ERROR', 'Video unavailable'));
    const err = await source.getPlaybackSource!(track).catch((e: unknown) => e);
    expect(isTrackUnavailable(err)).toBe(true);
  });

  it('records a 403 for Settings when there is no server', async () => {
    mockGetBasicInfo.mockResolvedValue(info());
    mockDownload.mockRejectedValue(new MediaDownloadError('status: 403', 403));
    await expect(source.getStreamUrl(track)).rejects.toBeDefined();
    expect(useSourceHealthStore.getState().bySource.youtube).toMatchObject({
      ok: false,
      stage: 'http-403',
    });
  });
});

describe('youtube source (server fallback)', () => {
  const source = createYouTubeSource({ serverUrl: 'http://127.0.0.1:3000/', serverKey: 'k' });

  it('falls back to the server stream when on-device fails', async () => {
    mockGetBasicInfo.mockRejectedValue(new Error('YouTube changed'));
    mockServer({ '/resolve': [200, { id: 'abcdefghijk' }] });
    await expect(source.getStreamUrl(track)).resolves.toBe(
      'http://127.0.0.1:3000/stream?id=abcdefghijk&key=k',
    );
  });

  it('falls back to the server stream when the direct URL cannot be resolved', async () => {
    mockGetBasicInfo.mockRejectedValue(new Error('YouTube changed'));
    mockServer({ '/resolve': [200, { id: 'abcdefghijk' }] });
    await expect(source.getPlaybackSource!(track)).resolves.toEqual({
      uri: 'http://127.0.0.1:3000/stream?id=abcdefghijk&key=k',
    });
  });

  it('uses server search when on-device search returns no tracks', async () => {
    mockSearch.mockResolvedValue({ videos: [] });
    mockServer({
      '/search': [
        200,
        { results: [{ id: 'abcdefghijk', title: 'Safal', artist: 'E', durationSec: 1 }] },
      ],
    });
    await expect(source.search('safal')).resolves.toMatchObject([{ id: 'youtube:abcdefghijk' }]);
  });

  it('falls back to server search when on-device search fails', async () => {
    mockSearch.mockRejectedValue(new Error('parser broke'));
    mockServer({
      '/search': [
        200,
        { results: [{ id: 'abcdefghijk', title: 'Safal', artist: 'E', durationSec: 1 }] },
      ],
    });
    await expect(source.search('safal')).resolves.toMatchObject([{ id: 'youtube:abcdefghijk' }]);
  });
});
