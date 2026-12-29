/**
 * YouTube source. PERSONAL USE ONLY, never ship this in a Play Store build.
 *
 * Playback (default, no download): youtubei.js with the VISIONOS client returns a direct
 * googlevideo URL for the audio track. The player streams it with the client's User-Agent
 * and the patched native player asks for `Range: bytes=0-` on the first request (YouTube
 * throttles an un-ranged GET). Even a 1-hour video starts on the first buffered chunk
 * instead of after a full download; nothing is written to disk for normal playback.
 *
 * Download path (Save to phone, or when the direct stream is refused): the same VISIONOS
 * URL is downloaded with Range requests into the cache and played as a local file, so
 * replays work offline.
 *
 * Fallback: the SONIQ server (server/, Node + yt-dlp) when EXPO_PUBLIC_SONIQ_SERVER_URL is set.
 */
import { Platform } from 'react-native';
import type { Innertube } from 'youtubei.js';

import { TrackUnavailableError } from '@/lib/errors';
import { buildUrl, fetchJson, fetchStatus, HttpError, readAsItArrives } from '@/lib/fetch';
import { FileKvCache } from '@/lib/fileKvCache';
import type { LyricLine } from '@/lib/lyricsMatch';
import { downloadMedia, getCachedMedia, MediaDownloadError } from '@/lib/mediaCache';
import { createObjectReader } from '@/lib/partialJson';
import { useSourceHealthStore } from '@/store/sourceHealthStore';
import type { MusicSource, PlaybackSource, SourceHealth, Track } from './types';

type YouTubeModule = typeof import('youtubei.js');

const CLIENT = 'VISIONOS' as const;
const CACHE_FOLDER = 'youtube';
/** Free hosts sleep when idle; the first server request can take up to a minute. */
const SERVER_TIMEOUT_MS = 70_000;
/** Direct URLs are reused by prefetch -> play. YouTube usually gives them ~6 h. */
const URL_TTL_MS = 10 * 60_000;
const URL_CACHE_MAX = 50;
/** YouTube refuses some brand new sessions too (17-50% when measured), so try a few. */
const MAX_SESSIONS = 6;
const URL_CHECK_TIMEOUT_MS = 4_000;
/** YouTube limits caption downloads per network; after a failure leave it alone this long. */
const CAPTIONS_PAUSE_MS = 10 * 60_000;

export interface YouTubeConfig {
  /** Optional SONIQ server used when on-device fails. */
  serverUrl?: string;
  serverKey?: string;
}

const log = (...args: unknown[]) => {
  if (__DEV__) console.log('[youtube]', ...args);
};

const errText = (err: unknown) =>
  err instanceof Error ? `${err.name}: ${err.message}` : String(err);

// ---- Health (Settings > YouTube) ----

function saveHealth(health: SourceHealth): void {
  useSourceHealthStore.getState().set('youtube', health);
}

function reportFailure(stage: string, message: string, details: string[] = []): void {
  saveHealth({ ok: false, stage, message, details, checkedAt: Date.now() });
  console.warn(
    `[youtube] ${stage}: ${message}${details.length ? `\n  ${details.join('\n  ')}` : ''}`,
  );
}

function reportWorking(): void {
  const prev = useSourceHealthStore.getState().bySource.youtube;
  if (prev && !prev.ok)
    saveHealth({ ok: true, message: 'Working', details: [], checkedAt: Date.now() });
}

// ---- On-device: youtubei.js ----

let ytModule: YouTubeModule | null = null;
let sessionPromise: Promise<Innertube> | null = null;
const openSessionCache = () => new FileKvCache('youtubei-cache');

async function desktopFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const method =
    init?.method || (typeof input === 'object' && 'method' in input ? input.method : 'GET');

  const headers: Record<string, string> = {};
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(init.headers)) {
      init.headers.forEach(([k, v]) => {
        headers[k] = v;
      });
    } else {
      Object.assign(headers, init.headers);
    }
  }

  let body: string | undefined;
  if (init?.body) {
    if (typeof init.body === 'string') {
      body = init.body;
    } else if (init.body instanceof Uint8Array || init.body instanceof ArrayBuffer) {
      body = new TextDecoder().decode(init.body);
    }
  }

  // In Tauri desktop, route YouTube API calls through Rust native HTTP client
  // to avoid browser CORS and Google edge bot-blocking (no Origin header).
  if (typeof window !== 'undefined') {
    const tauri = (window as any).__TAURI_INTERNALS__ || (window as any).__TAURI__?.core;
    if (tauri?.invoke) {
      try {
        const resp = await tauri.invoke('yt_fetch', { url, method, headers, body });
        return new Response(resp.body, {
          status: resp.status,
          statusText: resp.status_text,
          headers: resp.headers,
        });
      } catch (err) {
        log('native yt_fetch error, falling back to window.fetch:', err);
      }
    }
  }

  return globalThis.fetch(input, init);
}

/**
 * Native fetch stores YouTube's visitor cookies on disk and sends them back, which ties
 * every new session to the old, possibly refused, visitor. So never use cookies here.
 */
const cookielessFetch: typeof fetch = async (input, init) => {
  const watch = takeSearchWatch(input, init?.body);
  const res = await globalThis.fetch(input, {
    ...init,
    credentials: 'omit',
    ...(watch?.signal ? { signal: watch.signal } : {}),
  });
  return watch && res.ok ? readAsItArrives(res, watch.onText) : res;
};

/** youtubei.js only returns whole answers, so a search is matched to its request here. */
interface SearchWatch {
  query: string;
  signal?: AbortSignal;
  onText: (piece: string) => void;
}
let searchWatches: SearchWatch[] = [];

function takeSearchWatch(input: RequestInfo | URL, body: unknown): SearchWatch | undefined {
  if (searchWatches.length === 0 || typeof body !== 'string') return undefined;
  const url = input instanceof Request ? input.url : String(input);
  if (!url.includes('/youtubei/v1/search')) return undefined;
  const { query } = JSON.parse(body) as { query?: string };
  const watch = searchWatches.find((w) => w.query === query);
  searchWatches = searchWatches.filter((w) => w !== watch);
  return watch;
}

/** Turns the arriving search answer into songs. Only a head start: any trouble here is ignored. */
function partialSearchReader(limit: number, onPartial: (tracks: Track[]) => void) {
  const read = createObjectReader('videoRenderer');
  const tracks: Track[] = [];
  let broken = false;
  return (piece: string) => {
    if (broken || tracks.length >= limit) return;
    try {
      const before = tracks.length;
      for (const raw of read(piece)) {
        const track = nodeToTrack(new (loadModule().YTNodes.Video)(raw as never));
        if (track && tracks.length < limit && !tracks.some((t) => t.id === track.id))
          tracks.push(track);
      }
      if (tracks.length > before) onPartial([...tracks]);
    } catch (err) {
      broken = true;
      log(`reading search early failed: ${errText(err)}`);
    }
  };
}

function loadModule(): YouTubeModule {
  // Lazy require keeps app start fast and lets tests mock the library.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ytModule ??= require('youtubei.js') as YouTubeModule;
  return ytModule;
}

function getSession(): Promise<Innertube> {
  sessionPromise ??= (async () => {
    const started = Date.now();
    const { Innertube: Client } = loadModule();
    // No player script needed: VISIONOS URLs are not ciphered. Makes startup fast.
    const yt = await Client.create({
      location: 'IN',
      retrieve_player: false,
      cache: openSessionCache(),
      fetch: Platform.OS === 'web' ? desktopFetch : cookielessFetch,
    });
    log(`session ready in ${Date.now() - started} ms`);
    return yt;
  })().catch((err: unknown) => {
    sessionPromise = null;
    throw err;
  });
  return sessionPromise;
}

/** Forget a refused session, also on disk: it would stay refused after an app restart. */
function dropSession(refused: Promise<Innertube>): void {
  // Another song may have replaced it already; keep the new one.
  if (sessionPromise !== refused) return;
  openSessionCache().clear();
  sessionPromise = null;
}

/** Duck-typed view of search result nodes (Video, CompactVideo, LockupView, ...). */
interface BadgeOverlayLike {
  badges?: { text?: string }[];
}

interface VideoNodeLike {
  video_id?: string;
  content_id?: string;
  content_type?: string;
  title?: { toString(): string };
  author?: { name?: string };
  duration?: { seconds?: number; text?: string };
  best_thumbnail?: { url?: string };
  thumbnails?: { url?: string }[];
  metadata?: { title?: { toString(): string } };
  content_image?: {
    image?: { url?: string }[];
    overlays?: BadgeOverlayLike[];
    primary_thumbnail?: { image?: { url?: string }[]; overlays?: BadgeOverlayLike[] };
  };
}

function durationTextSeconds(text: string): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return 0;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function lockupBadges(v: VideoNodeLike): string[] {
  const overlays = v.content_image?.overlays ?? v.content_image?.primary_thumbnail?.overlays ?? [];
  const texts: string[] = [];
  for (const overlay of overlays) {
    for (const badge of overlay.badges ?? []) {
      if (typeof badge.text === 'string') texts.push(badge.text);
    }
  }
  return texts;
}

function nodeToTrack(node: unknown): Track | null {
  const v = node as VideoNodeLike;
  const id = v.video_id ?? v.content_id;
  const title = (v.title ?? v.metadata?.title)?.toString().trim();
  if (!id || !title) return null;
  if (v.content_type === 'SHORT' || v.content_type === 'STATION') return null;
  const badges = lockupBadges(v);
  if (badges.some((text) => /^LIVE$/i.test(text.trim()))) return null;
  const isLockup = !v.video_id && !!v.content_id;
  const seconds =
    v.duration?.seconds ||
    durationTextSeconds(v.duration?.text ?? '') ||
    badges.map(durationTextSeconds).find((s) => s > 0) ||
    0;
  if (seconds <= 0 && !isLockup) return null;
  return {
    id: `youtube:${id}`,
    title,
    artist: v.author?.name || 'YouTube',
    durationSec: seconds,
    artworkUrl:
      v.content_image?.image?.[0]?.url ??
      v.content_image?.primary_thumbnail?.image?.[0]?.url ??
      v.best_thumbnail?.url ??
      v.thumbnails?.[0]?.url,
    source: 'youtube',
  };
}

interface DeviceSearchResult {
  tracks: Track[];
  nodeTypes: Record<string, number>;
}

async function searchOnDeviceWithStats(
  query: string,
  limit: number,
  signal?: AbortSignal,
  onPartial?: (tracks: Track[]) => void,
): Promise<DeviceSearchResult> {
  const yt = await getSession();
  const watch: SearchWatch = {
    query,
    signal,
    onText: onPartial ? partialSearchReader(limit, onPartial) : () => {},
  };
  // On web the whole answer arrives at once, so there is nothing to read early.
  if (Platform.OS !== 'web') searchWatches.push(watch);
  const res = await yt.search(query, { type: 'video' }).finally(() => {
    searchWatches = searchWatches.filter((w) => w !== watch);
  });
  const nodeTypes: Record<string, number> = {};
  for (const node of res.videos) {
    const type = (node as { type?: string }).type ?? 'unknown';
    nodeTypes[type] = (nodeTypes[type] ?? 0) + 1;
  }
  const seen = new Set<string>();
  const tracks: Track[] = [];
  for (const node of res.videos) {
    const track = nodeToTrack(node);
    if (!track || seen.has(track.id)) continue;
    seen.add(track.id);
    tracks.push(track);
    if (tracks.length >= limit) break;
  }
  return { tracks, nodeTypes };
}

/** Thrown when the video itself can't be played (removed, private, region-locked). */
class VideoGoneError extends Error {}

/** A direct audio URL plus the headers YouTube expects for it. */
interface ResolvedAudio {
  url: string;
  headers: Record<string, string>;
  mimeType: string;
  contentLength?: number;
  /** When the URL stops working (YouTube's `expire` parameter). */
  expiresAt: number;
}

/** Recently resolved URLs: prefetch fills this, play reads it. */
const urlCache = new Map<string, ResolvedAudio>();
/** One getBasicInfo per video at a time (prefetch and play may ask together). */
const resolving = new Map<string, Promise<ResolvedAudio>>();

function cacheUrl(id: string, audio: ResolvedAudio): ResolvedAudio {
  urlCache.set(id, audio);
  if (urlCache.size > URL_CACHE_MAX) {
    const oldest = urlCache.keys().next().value;
    if (oldest !== undefined) urlCache.delete(oldest);
  }
  return audio;
}

/** YouTube puts an `expire` epoch (seconds) in the URL; refresh a little early. */
function expiryOf(url: string): number {
  const m = /[?&]expire=(\d+)/.exec(url);
  if (!m) return Date.now() + URL_TTL_MS;
  return Number(m[1]) * 1000 - 2 * 60_000;
}

function chooseFormat(info: Awaited<ReturnType<Innertube['getBasicInfo']>>) {
  // m4a/mp4 plays everywhere (iOS, web, desktop); WebM/Opus only on Android.
  // On web the browser's <audio> element handles the URL so we must use a container
  // it supports natively — mp4 (AAC) is the safe choice.
  const containers: string[] = Platform.OS === 'android' ? ['mp4', 'any'] : ['mp4'];
  for (const container of containers) {
    try {
      return info.chooseFormat({ type: 'audio', quality: 'best', format: container });
    } catch {
      // next container
    }
  }
  return undefined;
}

/**
 * Ask YouTube for a playable audio URL. No download.
 * `useCache = false` forces a fresh URL (expired links, HTTP 403 while downloading).
 */
async function resolveAudio(videoId: string, useCache = true): Promise<ResolvedAudio> {
  const cached = useCache ? urlCache.get(videoId) : undefined;
  if (cached && cached.expiresAt > Date.now()) return cached;

  const running = useCache ? resolving.get(videoId) : undefined;
  if (running) return running;

  const job = (async () => {
    for (let attempt = 0; attempt < MAX_SESSIONS; attempt++) {
      const session = getSession();
      const yt = await session;
      const info = await yt.getBasicInfo(videoId, { client: CLIENT });

      const ps = info.playability_status;
      if (ps && ps.status !== 'OK') {
        const reason = `${ps.status}: ${ps.reason || 'no reason given'}`;
        if (ps.status === 'ERROR' || ps.status === 'UNPLAYABLE') throw new VideoGoneError(reason);
        throw new Error(`YouTube refused (${reason})`);
      }

      const format = chooseFormat(info);
      if (!format) throw new Error('no audio format in VISIONOS response');
      const url = format.url ?? (await format.decipher(undefined));
      if (!url) throw new Error('VISIONOS format has no URL');

      const ua = (loadModule().Constants.CLIENTS as Record<string, { USER_AGENT?: string }>)[CLIENT]
        ?.USER_AGENT;
      const headers: Record<string, string> = ua ? { 'User-Agent': ua } : {};

      // YouTube serves only the first ~1 MB to some sessions and answers 403 for the rest.
      // Any other status (0 = check failed) is left to the player.
      const status = await fetchStatus(url, headers, URL_CHECK_TIMEOUT_MS, 'HEAD');
      if (status === 403) {
        log(`${videoId}: session refused (403), starting a new one`);
        dropSession(session);
        continue;
      }

      return cacheUrl(videoId, {
        url,
        headers,
        mimeType: format.mime_type,
        contentLength: format.content_length,
        expiresAt: expiryOf(url),
      });
    }
    throw new Error(`YouTube refused ${MAX_SESSIONS} sessions (HTTP 403)`);
  })().finally(() => resolving.delete(videoId));

  resolving.set(videoId, job);
  return job;
}

interface CaptionsFile {
  events?: { tStartMs?: number; segs?: { utf8?: string; tOffsetMs?: number }[] }[];
}

let captionsPausedUntil = 0;

/** Automatic captions time every word of this exact video; uploaded ones time whole lines. */
async function loadCaptions(videoId: string): Promise<LyricLine[]> {
  if (Date.now() < captionsPausedUntil) throw new Error('YouTube captions are paused');
  const yt = await getSession();
  const info = await yt.getBasicInfo(videoId, { client: CLIENT });
  const tracks = info.captions?.caption_tracks ?? [];
  const chosen = tracks.find((t) => t.kind === 'asr') ?? tracks[0];
  if (!chosen) return [];
  const url = `${chosen.base_url.replace(/&fmt=[^&]*/, '')}&fmt=json3`;
  try {
    const file =
      Platform.OS === 'web'
        ? ((await (await desktopFetch(url)).json()) as CaptionsFile)
        : await fetchJson<CaptionsFile>(url);
    return (file.events ?? []).flatMap((e) =>
      (e.segs ?? []).map((s) => ({
        timeSec: ((e.tStartMs ?? 0) + (s.tOffsetMs ?? 0)) / 1000,
        text: s.utf8 ?? '',
      })),
    );
  } catch (err) {
    captionsPausedUntil = Date.now() + CAPTIONS_PAUSE_MS;
    throw err;
  }
}

/** Lyrics text YouTube Music shows for this exact video. */
async function loadPlainLyrics(videoId: string): Promise<string> {
  const yt = await getSession();
  try {
    return (await yt.music.getLyrics(videoId))?.description.toString().trim() ?? '';
  } catch (err) {
    // The library throws for a song without lyrics too: no lyrics tab, or a message for the id.
    const e = err as Error & { info?: unknown };
    if (e.message === 'Could not find target tab.' || e.info === videoId) return '';
    throw err;
  }
}

/** Download one video with the resolved URL. Returns a file:// URI. */
async function downloadOnDevice(videoId: string): Promise<string> {
  const started = Date.now();
  const audio = await resolveAudio(videoId);
  const ext = audio.mimeType.startsWith('audio/webm') ? 'webm' : 'm4a';
  const uri = await downloadMedia(
    audio.url,
    CACHE_FOLDER,
    `${videoId}.${ext}`,
    audio.contentLength,
    { headers: audio.headers },
  );
  log(
    `${videoId}: downloaded ${Math.round((audio.contentLength ?? 0) / 1024)} KB in ` +
      `${Date.now() - started} ms`,
  );
  return uri;
}

/** Download, and on an expired URL (403/410) resolve once more and retry. */
async function downloadWithRetry(videoId: string): Promise<string> {
  try {
    return await downloadOnDevice(videoId);
  } catch (err) {
    if (!(err instanceof MediaDownloadError) || (err.status !== 403 && err.status !== 410)) {
      throw err;
    }
    log(`${videoId}: download got HTTP ${err.status}, resolving a fresh URL`);
    await resolveAudio(videoId, false);
    return downloadOnDevice(videoId);
  }
}

// ---- Server fallback ----

interface ServerTrack {
  id: string;
  title: string;
  artist: string;
  durationSec: number;
  artworkUrl?: string;
}

function serverClient(serverUrl: string, key: string) {
  const base = serverUrl.replace(/\/+$/, '');
  const url = (path: string, params: Record<string, string | number | undefined> = {}) =>
    buildUrl(`${base}${path}`, { ...params, key: key || undefined });
  return {
    async search(q: string, limit: number, signal?: AbortSignal): Promise<Track[]> {
      const { results } = await fetchJson<{ results: ServerTrack[] }>(
        url('/search', { q, limit }),
        {
          timeoutMs: SERVER_TIMEOUT_MS,
          signal,
        },
      );
      return (results ?? []).map((t) => ({
        ...t,
        id: `youtube:${t.id}`,
        source: 'youtube' as const,
      }));
    },
    async streamUrl(id: string): Promise<string> {
      try {
        await fetchJson(url('/resolve', { id }), { timeoutMs: SERVER_TIMEOUT_MS });
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) throw new VideoGoneError('removed');
        throw err;
      }
      return url('/stream', { id });
    },
  };
}

// ---- Adapter ----

/** One download per video at a time (playback fallback and Save to phone may ask together). */
const inflight = new Map<string, Promise<string>>();

export function createYouTubeSource(config: YouTubeConfig = {}): MusicSource {
  const server = config.serverUrl ? serverClient(config.serverUrl, config.serverKey ?? '') : null;
  const videoId = (track: Track) => track.id.replace(/^youtube:/, '');

  /** Local file: cache hit, or a fresh download (with server fallback). */
  const resolvedDownload = (id: string): Promise<string> => {
    const cached = getCachedMedia(CACHE_FOLDER, id);
    if (cached) return Promise.resolve(cached);
    const running = inflight.get(id);
    if (running) return running;

    const job = (async () => {
      try {
        return await downloadWithRetry(id);
      } catch (err) {
        if (err instanceof VideoGoneError || !server) throw err;
        log(`${id}: on-device download failed (${errText(err)}), using server`);
        return server.streamUrl(id);
      }
    })().finally(() => inflight.delete(id));
    inflight.set(id, job);
    return job;
  };

  return {
    id: 'youtube',
    label: 'YouTube',

    async search(query, limit = 20, signal, onPartial) {
      if (signal?.aborted) return [];
      try {
        const { tracks } = await searchOnDeviceWithStats(query, limit, signal, onPartial);
        if (signal?.aborted) return [];
        if (tracks.length > 0) {
          reportWorking();
          return tracks;
        }
        if (server) {
          log('search on-device returned no tracks, using server');
          return server.search(query, limit, signal);
        }
        return tracks;
      } catch (err) {
        if (signal?.aborted) return [];
        if (server) {
          log(`search on-device failed (${errText(err)}), using server`);
          return server.search(query, limit, signal);
        }
        reportFailure('search', 'YouTube search failed.', [errText(err)]);
        throw err;
      }
    },

    /** Player path: stream the googlevideo URL directly (no download). */
    async getPlaybackSource(track): Promise<PlaybackSource> {
      const id = videoId(track);
      const cached = getCachedMedia(CACHE_FOLDER, id);
      if (cached) return { uri: cached };

      try {
        const audio = await resolveAudio(id);
        reportWorking();
        // A 1-hour video is streamed only: downloading it as a "fallback" would take forever.
        const shortEnough = track.durationSec > 0 && track.durationSec <= 20 * 60;

        // Auto background cache (native platforms with expo-file-system only).
        if (shortEnough && Platform.OS !== 'web') {
          void resolvedDownload(id).catch((err) => {
            log(`${id}: background download failed (${errText(err)})`);
          });
        }

        return {
          uri: audio.url,
          headers: audio.headers,
          canDownloadFallback: shortEnough && Platform.OS !== 'web',
        };
      } catch (err) {
        if (err instanceof VideoGoneError) throw new TrackUnavailableError(err.message);
        if (server) {
          log(`${id}: on-device stream failed (${errText(err)}), using server`);
          return { uri: await server.streamUrl(id) };
        }
        reportFailure('stream', 'Could not load this YouTube song.', [errText(err)]);
        throw err;
      }
    },

    /** Download path: Save to phone and the player's fallback when streaming fails. */
    async getStreamUrl(track) {
      // On web there is no local filesystem — stream the direct URL or use server.
      if (Platform.OS === 'web') {
        try {
          const audio = await resolveAudio(videoId(track));
          reportWorking();
          return audio.url;
        } catch (err) {
          if (server) return server.streamUrl(videoId(track));
          throw err;
        }
      }
      try {
        const uri = await resolvedDownload(videoId(track));
        reportWorking();
        return uri;
      } catch (err) {
        if (err instanceof VideoGoneError) throw new TrackUnavailableError(err.message);
        const status = err instanceof MediaDownloadError ? err.status : undefined;
        reportFailure(
          status ? `http-${status}` : 'stream',
          status === 403
            ? 'YouTube cut the stream (403). The VISIONOS trick may have stopped working.'
            : 'Could not load this YouTube song.',
          [errText(err)],
        );
        throw err;
      }
    },

    /** Warm the playable URL and pre-cache the audio in background. */
    async prefetch(track) {
      const id = videoId(track);
      if (getCachedMedia(CACHE_FOLDER, id)) return;
      const shortEnough = track.durationSec > 0 && track.durationSec <= 20 * 60;
      if (shortEnough && Platform.OS !== 'web') {
        // Pre-download next song directly into cache in background!
        void resolvedDownload(id).catch(() => {});
      } else {
        try {
          await resolveAudio(id);
        } catch {
          if (server) await server.streamUrl(id).catch(() => {});
        }
      }
    },

    getCaptions: (track) => loadCaptions(videoId(track)),

    getPlainLyrics: (track) => loadPlainLyrics(videoId(track)),

    async checkHealth() {
      const steps: string[] = [`Server fallback: ${server ? 'configured' : 'not set'}`];
      try {
        const t0 = Date.now();
        await getSession();
        steps.push(`Session: OK (${Date.now() - t0} ms)`);
        const t1 = Date.now();
        const search = await searchOnDeviceWithStats('arijit singh', 3);
        const nodeSummary =
          Object.entries(search.nodeTypes)
            .map(([type, count]) => `${type}=${count}`)
            .join(', ') || 'none';
        steps.push(
          `Search: OK (${search.tracks.length} results, ${Date.now() - t1} ms), nodes: ${nodeSummary}`,
        );
        if (search.tracks.length === 0) throw new Error('no playable videos in search response');
        const first = search.tracks[0];
        if (first) {
          const t2 = Date.now();
          const audio = await resolveAudio(videoId(first), false);
          const kb = Math.round((audio.contentLength ?? 0) / 1024);
          steps.push(`Stream URL: OK (${Date.now() - t2} ms${kb ? `, ${kb} KB` : ''})`);
        }
        const health: SourceHealth = {
          ok: true,
          message: 'Working',
          details: steps,
          checkedAt: Date.now(),
        };
        saveHealth(health);
        return health;
      } catch (err) {
        steps.push(`On-device: ${errText(err)}`);
        if (server) {
          try {
            const t = Date.now();
            const tracks = await server.search('arijit singh', 3);
            steps.push(`Server: OK (${tracks.length} results, ${Date.now() - t} ms)`);
            const health: SourceHealth = {
              ok: true,
              message: 'Working (server fallback)',
              details: steps,
              checkedAt: Date.now(),
            };
            saveHealth(health);
            return health;
          } catch (serverErr) {
            steps.push(`Server: ${errText(serverErr)}`);
          }
        }
        const health: SourceHealth = {
          ok: false,
          stage: 'on-device',
          message: 'YouTube on-device failed.',
          details: steps,
          fix: 'Try "npm update youtubei.js". If YouTube changed things, set the SONIQ server in .env as a fallback.',
          checkedAt: Date.now(),
        };
        saveHealth(health);
        return health;
      }
    },
  };
}

/** Test-only. */
export function __resetYouTubeForTests(): void {
  ytModule = null;
  sessionPromise = null;
  searchWatches = [];
  inflight.clear();
  urlCache.clear();
  resolving.clear();
  captionsPausedUntil = 0;
}
