/** Pure lyrics helpers: LRC parsing and picking the right LRCLIB record for a song. */

export interface LyricLine {
  timeSec: number;
  text: string;
}

export interface Lyrics {
  /** Timed lines, or null when only plain text exists. */
  synced: LyricLine[] | null;
  plain: string;
}

/** The parts of a LRCLIB record we use. */
export interface LyricsRecord {
  trackName: string;
  artistName: string;
  duration: number;
  plainLyrics: string | null;
  syncedLyrics: string | null;
}

export interface SongInfo {
  title: string;
  artist: string;
  durationSec: number;
}

/** A different cut (video intro, remix) has another length and its timing would be off. */
const MAX_DURATION_DIFF_SEC = 3;

/** Parse LRC text ("[01:02.50]line"); lines may carry several times. */
export function parseLrc(lrc: string): LyricLine[] {
  const offsetSec = Number(/\[offset:\s*([+-]?\d+)\s*\]/i.exec(lrc)?.[1] ?? 0) / 1000;
  const lines: LyricLine[] = [];
  for (const row of lrc.split(/\r?\n/)) {
    const tags = /^\s*((?:\[\d+:\d+(?:[.:]\d+)?\]\s*)+)(.*)$/.exec(row);
    if (!tags) continue;
    // Word-level times (<00:12.30>) are not used.
    const text = (tags[2] ?? '').replace(/<\d+:\d+(?:[.:]\d+)?>/g, '').trim();
    for (const [, min, sec, frac] of (tags[1] ?? '').matchAll(/\[(\d+):(\d+)(?:[.:](\d+))?\]/g)) {
      const timeSec = Number(min) * 60 + Number(sec) + Number(`0.${frac ?? 0}`) - offsetSec;
      lines.push({ timeSec: Math.max(0, timeSec), text });
    }
  }
  return lines.sort((a, b) => a.timeSec - b.timeSec);
}

/** Index of the line being sung, -1 before the first one. */
export function activeLineIndex(lines: readonly LyricLine[], positionSec: number): number {
  let index = -1;
  for (const line of lines) {
    if (line.timeSec > positionSec) break;
    index++;
  }
  return index;
}

const NOISE = new Set(
  (
    'official video videos audio song songs full lyric lyrics lyrical music hd hq 4k 8k uhd ' +
    'visualizer visualiser mv prod exclusive latest new feat ft featuring'
  ).split(' '),
);

/** Lower-case words without accents or punctuation; other scripts stay as they are. */
const words = (text: string): string[] =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .split(/[\s!-/:-@[-`{-~“”‘–—।·•｜]+/)
    .filter(Boolean);

/** "A - B (Official Video) | C" → [["a"], ["b"], ["c"]]. */
function segments(title: string): string[][] {
  return title
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .split(/\s[-–—]\s|[|｜:]|\/\//)
    .map((part) => words(part.replace(/\b(?:feat|ft|featuring|prod)\b.*$/i, '')))
    .map((part) => part.filter((w) => !NOISE.has(w) && !/^(19|20)\d\d$/.test(w)))
    .filter((part) => part.length > 0);
}

/** Title parts without the artist's own words; self-titled songs keep them. */
function songNames(title: string, artistWords: Set<string>): string[] {
  const parts = segments(title);
  const named = parts
    // Channels write their name in one word: "ImagineDragons".
    .filter((p) => !artistWords.has(p.join('')))
    .map((p) => p.filter((w) => !artistWords.has(w)))
    .filter((p) => p.length > 0);
  return (named.length > 0 ? named : parts).map((p) => p.join(' '));
}

/** "Keeravaani" and "Keeravani" are the same name. */
const sameSpelling = (word: string): string => word.replace(/(.)\1+/g, '$1');

const LABEL = /\b(music|records?|series|films?|movies?|entertainment|official|channel|youtube)\b/i;

/** Search texts to try, best first. YouTube titles often hide the singer in a later part. */
export function searchQueries(song: SongInfo): string[] {
  const parts = segments(song.title).map((p) => p.join(' '));
  const first = parts[0] ?? words(song.title).join(' ');
  const artist = words(song.artist.replace(/vevo$|\s-\stopic$/i, '')).join(' ');
  const queries = [
    LABEL.test(song.artist) || first.includes(artist) ? null : `${first} ${artist}`,
    parts.length > 1 ? `${first} ${parts[1]}` : null,
    parts.length > 2 ? `${first} ${parts[parts.length - 1]}` : null,
    first,
  ];
  return [...new Set(queries.filter((q): q is string => !!q))];
}

/** Same song, by a named artist, with the same length. Unsure means no. */
export function isSameSong(song: SongInfo, rec: LyricsRecord): boolean {
  if (Math.abs(rec.duration - song.durationSec) > MAX_DURATION_DIFF_SEC) return false;
  const recArtist = new Set(words(rec.artistName));
  const known = new Set(words(`${song.title} ${song.artist}`).map(sameSpelling));
  const artistNamed = [...recArtist].some(
    (w) => w.length > 1 && !NOISE.has(w) && known.has(sameSpelling(w)),
  );
  if (!artistNamed) return false;
  // Film songs put the film first as often as the song ("Master - Vaathi Coming"), so any part
  // may be the name; every part of theirs must be ours, or two songs of one film would match.
  const ours = new Set(songNames(song.title, recArtist));
  const theirs = songNames(rec.trackName, recArtist);
  return theirs.length > 0 && theirs.every((name) => ours.has(name));
}

/** Mostly Latin letters, so it can be read without knowing the song's own script. */
export const isRoman = (text: string): boolean =>
  (text.match(/[\u0370-\uffff]/g)?.filter((c) => c < '\u2000' || c > '\u2bff').length ?? 0) <
  text.length * 0.1;

const score = (rec: LyricsRecord): number =>
  (rec.syncedLyrics ? 2 : 0) + (isRoman(rec.syncedLyrics || rec.plainLyrics || '') ? 1 : 0);

/** Synced Roman lyrics: nothing better to look for. */
export const isBest = (rec: LyricsRecord): boolean => score(rec) === 3;

/** Best matching record: synced first, then Roman script, then the closest length. */
export function pickRecord(song: SongInfo, records: LyricsRecord[]): LyricsRecord | null {
  const diff = (r: LyricsRecord) => Math.abs(r.duration - song.durationSec);
  return (
    records
      .filter((r) => (r.syncedLyrics || r.plainLyrics) && isSameSong(song, r))
      .sort((a, b) => score(b) - score(a) || diff(a) - diff(b))[0] ?? null
  );
}
