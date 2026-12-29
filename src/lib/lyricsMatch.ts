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

/** Consonants of the Indic blocks: Unicode gives them all the same order, from 0x15. */
const INDIC = 'kkggnccjjnttddnttddnnppbbmyrrlllvsssh';

/** Consonants only, so "कैसे" and "kaise" are equal. */
function sound(word: string): string {
  return word
    .normalize('NFD')
    .replace(/[\u0900-\u0d7f]/g, (c) => INDIC[(c.charCodeAt(0) & 0x7f) - 0x15] ?? '')
    .toLowerCase()
    .replace(/[^a-z]|[aeiou]/g, '')
    .replace(/ph|f/g, 'p')
    .replace(/([kgcjtdbs])h/g, '$1')
    .replace(/w/g, 'v')
    .replace(/z/g, 'j')
    .replace(/q/g, 'k')
    .replace(/(.)\1+/g, '$1');
}

const WORD_SEC = 0.45;

/** Every word with its (estimated) time; one-consonant words match too much. */
function timedSounds(lines: readonly LyricLine[]): { at: number; sound: string }[] {
  return lines.flatMap((line, i) => {
    const parts = line.text.split(/\s+/).filter(Boolean);
    const untilNext = (lines[i + 1]?.timeSec ?? Infinity) - line.timeSec;
    const step = Math.min(WORD_SEC, untilNext / parts.length);
    return parts
      .map((w, j) => ({ at: line.timeSec + step * j, sound: sound(w) }))
      .filter((w) => w.sound.length > 1);
  });
}

const MAX_SHIFT_SEC = 60;
const WINDOW_SEC = 1.5;
/** Captions run up to ~0.6 s early, so smaller shifts mean "already in sync". */
const MIN_SHIFT_SEC = 1;
const MIN_VOTES = 10;

/**
 * Seconds to add to the lyrics so they fit the recording's captions; 0 when they already do
 * or it isn't clear. Every equal word votes for a shift, rare words count more.
 * shortcut: one shift per song, use one per part if videos with a break in the middle matter.
 */
export function findShift(lyrics: readonly LyricLine[], captions: readonly LyricLine[]): number {
  const heard = new Map<string, number[]>();
  for (const w of timedSounds(captions)) heard.set(w.sound, [...(heard.get(w.sound) ?? []), w.at]);
  const votes: { shift: number; weight: number }[] = [];
  for (const w of timedSounds(lyrics)) {
    const times = heard.get(w.sound) ?? [];
    for (const t of times) {
      const shift = t - w.at;
      if (Math.abs(shift) <= MAX_SHIFT_SEC) votes.push({ shift, weight: 1 / times.length });
    }
  }
  votes.sort((a, b) => a.shift - b.shift);

  // Slide a window over the sorted votes.
  let start = 0;
  let sum = 0;
  const windows = votes.map((v, end) => {
    sum += v.weight;
    for (; v.shift - (votes[start]?.shift ?? 0) > WINDOW_SEC; start++)
      sum -= votes[start]?.weight ?? 0;
    return { sum, shift: votes[(start + end) >> 1]?.shift ?? 0 };
  });
  const top = windows.reduce((a, b) => (b.sum > a.sum ? b : a), { sum: 0, shift: 0 });
  const second = Math.max(
    0,
    ...windows.filter((w) => Math.abs(w.shift - top.shift) > 2).map((w) => w.sum),
  );
  const clear = top.sum >= MIN_VOTES && top.sum >= 2 * second;
  return clear && Math.abs(top.shift) >= MIN_SHIFT_SEC ? Math.round(top.shift * 10) / 10 : 0;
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
