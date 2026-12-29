import { Platform } from 'react-native';
import { getCaptions } from '@/sources/registry';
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

/** Lyrics come from LRCLIB (free, no key). It asks apps to say who they are. */
const API = 'https://lrclib.net/api/search';
const client = () => `SONIQ v${currentVersion()} (https://github.com/DEV-GHILDIYAL/SONIQ)`;

const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_WAIT_SEC = 60;

export interface SongLyrics {
  /** Null: LRCLIB has no lyrics we are sure about. */
  lyrics: Lyrics | null;
  /** Lines show this much later (negative: earlier): measured, or set by the listener. */
  offsetSec: number;
  savedAt: number;
  /** The offset was measured against the recording; don't measure again. */
  measured?: boolean;
}

const memory = new Map<string, SongLyrics>();
// shortcut: desktop forgets lyrics and offsets on restart (localStorage is ~5 MB, shared with
// playlists), move to disk if desktop gets a file cache.
const disk = Platform.OS === 'web' ? null : new FileKvCache('lyrics');

/** No requests before this time: LRCLIB told us to slow down. */
let blockedUntil = 0;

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
  return saved.lyrics || Date.now() - saved.savedAt < MISS_TTL_MS ? saved : undefined;
}

async function save(id: string, entry: SongLyrics): Promise<void> {
  memory.set(id, entry);
  await disk?.set(id, new TextEncoder().encode(JSON.stringify(entry)).buffer as ArrayBuffer);
}

async function search(q: string, signal?: AbortSignal): Promise<LyricsRecord[]> {
  if (signal?.aborted) throw new Error('Lyrics search aborted');
  if (Date.now() < blockedUntil) throw new Error('Lyrics server is busy');
  try {
    return await fetchJson<LyricsRecord[]>(buildUrl(API, { q }), {
      // Browsers don't let pages set User-Agent.
      headers: { [Platform.OS === 'web' ? 'Lrclib-Client' : 'User-Agent']: client() },
      signal,
    });
  } catch (err) {
    if (err instanceof HttpError && err.status === 429) {
      blockedUntil = Date.now() + (err.retryAfterSec ?? DEFAULT_WAIT_SEC) * 1000;
      throw new Error('Lyrics server is busy');
    }
    throw err;
  }
}

/** Saved lyrics, or a LRCLIB lookup. Throws when offline or the service fails. */
export async function loadLyrics(
  id: string,
  song: SongInfo,
  signal?: AbortSignal,
): Promise<SongLyrics> {
  const saved = await readSaved(id);
  if (saved) return saved;

  const found: LyricsRecord[] = [];
  let best: LyricsRecord | null = null;
  // One request at a time: LRCLIB limits parallel ones quickly.
  for (const q of searchQueries(song)) {
    found.push(...(await search(q, signal)));
    best = pickRecord(song, found);
    if (best && isBest(best)) break;
  }

  const synced = parseLrc(best?.syncedLyrics ?? '');
  const entry: SongLyrics = {
    lyrics: best && {
      synced: synced.length > 0 ? synced : null,
      plain: best.plainLyrics ?? '',
    },
    offsetSec: 0,
    savedAt: Date.now(),
  };
  await save(id, entry);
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
