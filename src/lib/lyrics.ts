import { Platform } from 'react-native';
import { getCaptions, getPlainLyrics } from '@/sources/registry';
import type { Track } from '@/sources/types';
import { buildUrl, fetchJson, HttpError } from './fetch';
import { FileKvCache } from './fileKvCache';
import {
  findShift,
  isBest,
  parseLrc,
  pickRecord,
  searchQueries,
  type Lyrics,
  type LyricsRecord,
  type SongInfo,
} from './lyricsMatch';
import { currentVersion } from './updates';

/** Free, no key; both ask apps to say who they are. Browsers don't let pages set User-Agent. */
const LRCLIB = { url: 'https://lrclib.net/api', webHeader: 'Lrclib-Client' };
const LASTWAVE = { url: 'https://clashgram.org/v1', webHeader: 'X-Client-ID' };
type Service = typeof LRCLIB;
/** Raise when a service is added, so songs saved as "not found" are looked up again. */
const SERVICES = 3;

const client = () => `SONIQ v${currentVersion()} (https://github.com/DEV-GHILDIYAL/SONIQ)`;

const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_WAIT_SEC = 60;

export interface SongLyrics {
  /** Null: no service has lyrics we are sure about. */
  lyrics: Lyrics | null;
  /** Lines show this much later (negative: earlier): measured, or set by the listener. */
  offsetSec: number;
  savedAt: number;
  /** The offset was measured against the recording; don't measure again. */
  measured?: boolean;
  /** Lastwave asks for a visible credit. */
  fromLastwave?: boolean;
  /** SERVICES at the time of the lookup. */
  services?: number;
}

const memory = new Map<string, SongLyrics>();
// shortcut: desktop forgets lyrics and offsets on restart (localStorage is ~5 MB, shared with
// playlists), move to disk if desktop gets a file cache.
const disk = Platform.OS === 'web' ? null : new FileKvCache('lyrics');

/** No requests to a service before this time: it told us to slow down. */
const blockedUntil = new Map<Service, number>();

async function readSaved(id: string): Promise<SongLyrics | undefined> {
  let saved = memory.get(id);
  if (!saved) {
    const bytes = await disk?.get(id);
    if (!bytes) return undefined;
    try {
      saved = JSON.parse(new TextDecoder().decode(bytes)) as SongLyrics;
    } catch {
      return undefined; // Half-written file: look the song up again.
    }
    memory.set(id, saved);
  }
  const freshMiss = saved.services === SERVICES && Date.now() - saved.savedAt < MISS_TTL_MS;
  return saved.lyrics || freshMiss ? saved : undefined;
}

async function save(id: string, entry: SongLyrics): Promise<void> {
  memory.set(id, entry);
  await disk?.set(id, new TextEncoder().encode(JSON.stringify(entry)).buffer as ArrayBuffer);
}

async function ask<T>(
  service: Service,
  path: string,
  params: Record<string, string | number>,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) throw new Error('Lyrics search aborted');
  if (Date.now() < (blockedUntil.get(service) ?? 0)) throw new Error('Lyrics server is busy');
  try {
    return await fetchJson<T>(buildUrl(service.url + path, params), {
      headers: { [Platform.OS === 'web' ? service.webHeader : 'User-Agent']: client() },
      signal,
    });
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return null;
    if (err instanceof HttpError && err.status === 429) {
      blockedUntil.set(service, Date.now() + (err.retryAfterSec ?? DEFAULT_WAIT_SEC) * 1000);
      throw new Error('Lyrics server is busy');
    }
    throw err;
  }
}

async function fromLrclib(song: SongInfo, signal?: AbortSignal): Promise<Lyrics | null> {
  const found: LyricsRecord[] = [];
  let best: LyricsRecord | null = null;
  // One request at a time: LRCLIB limits parallel ones quickly.
  for (const q of searchQueries(song)) {
    found.push(...((await ask<LyricsRecord[]>(LRCLIB, '/search', { q }, signal)) ?? []));
    best = pickRecord(song, found);
    if (best && isBest(best)) break;
  }
  if (!best) return null;
  const synced = parseLrc(best.syncedLyrics ?? '');
  return { synced: synced.length > 0 ? synced : null, plain: best.plainLyrics ?? '' };
}

interface LastwaveSong {
  title: string;
  artist: string;
  durationMs: number;
  /** "line" or "word" when it has times. */
  syncType: string;
}
interface LastwaveLyrics extends LastwaveSong {
  /** `isBg`: backing vocals, sung over the main line. */
  lines: { start: number; text: string; isBg?: boolean }[];
}

/** Search results carry no text: 'x' only says that timed lyrics exist. */
const lastwaveRecord = (s: LastwaveSong): LyricsRecord => ({
  trackName: s.title,
  artistName: s.artist,
  duration: s.durationMs / 1000,
  plainLyrics: null,
  syncedLyrics: s.syncType === 'line' || s.syncType === 'word' ? 'x' : null,
});

async function fromLastwave(song: SongInfo, signal?: AbortSignal): Promise<Lyrics | null> {
  for (const q of searchQueries(song)) {
    const page = await ask<{ results: LastwaveSong[] }>(
      LASTWAVE,
      '/search',
      { q, limit: 50 },
      signal,
    );
    const best = pickRecord(song, (page?.results ?? []).map(lastwaveRecord));
    if (!best) continue;
    const { trackName: title, artistName: artist, duration } = best;
    const full = await ask<LastwaveLyrics>(
      LASTWAVE,
      '/lyrics',
      { title, artist, duration },
      signal,
    );
    // It answers with the nearest song, which can be another one.
    if (!full || !pickRecord(song, [lastwaveRecord(full)])) return null;
    const synced = full.lines
      .filter((l) => !l.isBg)
      .map((l) => ({ timeSec: l.start / 1000, text: l.text.trim() }))
      .sort((a, b) => a.timeSec - b.timeSec);
    return synced.length > 0 ? { synced, plain: '' } : null;
  }
  return null;
}

/**
 * Saved lyrics, or a lookup: LRCLIB, then Lastwave when that has no timed ones, then the plain
 * text of the source itself. Throws when nothing was found and a service failed (offline).
 */
export async function loadLyrics(track: Track, signal?: AbortSignal): Promise<SongLyrics> {
  const saved = await readSaved(track.id);
  if (saved) return saved;

  let failure: unknown = null;
  const attempt = (lookup: Promise<Lyrics | null>) =>
    lookup.catch((err: unknown) => {
      failure ??= err;
      return null;
    });

  let lyrics = await attempt(fromLrclib(track, signal));
  let fromLw = false;
  if (!lyrics?.synced) {
    const timed = await attempt(fromLastwave(track, signal));
    fromLw = !!timed;
    lyrics = timed ?? lyrics;
  }
  if (signal?.aborted) throw new Error('Lyrics search aborted');
  if (!lyrics) {
    const plain = await getPlainLyrics(track).catch((err: unknown) => {
      failure ??= err;
      return '';
    });
    if (plain) lyrics = { synced: null, plain };
  }
  if (!lyrics && failure) throw failure;

  const entry: SongLyrics = {
    lyrics,
    offsetSec: 0,
    savedAt: Date.now(),
    services: SERVICES,
    ...(fromLw && { fromLastwave: true }),
  };
  // Plain text while a service was down: timed lyrics may turn up next time.
  if (lyrics?.synced || !failure) await save(track.id, entry);
  return entry;
}

/**
 * Lyrics are often timed for the album version while a video has an intro. Measure the
 * difference once per song. Null: nothing to change. Throws when captions can't be loaded.
 */
export async function measureLyricsOffset(track: Track): Promise<SongLyrics | null> {
  const before = await readSaved(track.id);
  if (!before?.lyrics?.synced || before.measured || before.offsetSec !== 0) return null;
  const shift = findShift(before.lyrics.synced, await getCaptions(track));
  // The listener may have corrected it while we were loading.
  const saved = await readSaved(track.id);
  if (!saved || saved.offsetSec !== 0) return null;
  const entry = { ...saved, offsetSec: shift, measured: true };
  await save(track.id, entry);
  return shift === 0 ? null : entry;
}

/** Remember the listener's timing correction for a song. */
export async function saveLyricsOffset(id: string, offsetSec: number): Promise<void> {
  const saved = await readSaved(id);
  if (saved) await save(id, { ...saved, offsetSec });
}
