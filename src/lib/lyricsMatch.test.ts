import {
  findShift,
  activeLineIndex,
  isRoman,
  parseLrc,
  pickRecord,
  searchQueries,
  type LyricsRecord,
} from './lyricsMatch';

const rec = (over: Partial<LyricsRecord>): LyricsRecord => ({
  trackName: 'Tum Hi Ho',
  artistName: 'Arijit Singh',
  duration: 262,
  plainLyrics: 'Hum tere bin',
  syncedLyrics: '[00:01.00]Hum tere bin',
  ...over,
});

describe('parseLrc', () => {
  it('reads times, repeated times, word tags and the offset, in order', () => {
    const lrc =
      '[ar:Someone]\n[offset:500]\n[00:10.50][01:00.00]Chorus\r\n[00:05]<00:05.10>First <00:06.00>line\nno time';
    expect(parseLrc(lrc)).toEqual([
      { timeSec: 4.5, text: 'First line' },
      { timeSec: 10, text: 'Chorus' },
      { timeSec: 59.5, text: 'Chorus' },
    ]);
  });

  it('finds the line being sung', () => {
    const lines = parseLrc('[00:05.00]a\n[00:10.00]b');
    expect([0, 5, 9.9, 60].map((t) => activeLineIndex(lines, t))).toEqual([-1, 0, 0, 1]);
  });
});

describe('searchQueries', () => {
  it('cleans YouTube titles and skips label names', () => {
    expect(
      searchQueries({
        title: 'Tum Hi Ho Full Video Song | Aashiqui 2 | Arijit Singh (Official)',
        artist: 'T-Series',
        durationSec: 262,
      }),
    ).toEqual(['tum hi ho aashiqui 2', 'tum hi ho arijit singh', 'tum hi ho']);
  });
});

describe('pickRecord', () => {
  const song = {
    title: 'Tum Hi Ho Full Video Song | Aashiqui 2 | Arijit Singh',
    artist: 'T-Series',
    durationSec: 262,
  };

  it('rejects another length, another artist and another song', () => {
    expect(pickRecord(song, [rec({ duration: 268 })])).toBeNull();
    expect(pickRecord(song, [rec({ artistName: 'Someone Else' })])).toBeNull();
    expect(pickRecord(song, [rec({ trackName: 'Chahun Main Ya Naa' })])).toBeNull();
  });

  it('prefers synced, then Roman script, then the closest length', () => {
    const plain = rec({ syncedLyrics: null });
    const hindi = rec({ syncedLyrics: '[00:01.00]हम तेरे बिन' });
    const far = rec({ duration: 264 });
    const best = rec({});
    expect(pickRecord(song, [plain, hindi, far, best])).toBe(best);
    expect(pickRecord(song, [plain, hindi])).toBe(hindi);
    expect(isRoman(hindi.syncedLyrics ?? '')).toBe(false);
  });

  it('finds the song after the film name, with another spelling of the artist', () => {
    const film = {
      title: 'RRR - Naatu Naatu | MM Keeravaani',
      artist: 'T-Series',
      durationSec: 275,
    };
    const naatu = rec({ trackName: 'Naatu Naatu', artistName: 'M.M. Keeravani', duration: 275 });
    expect(pickRecord(film, [naatu])).toBe(naatu);
  });

  it('does not take the artist name for the song name', () => {
    const believer = {
      title: 'Imagine Dragons - Believer (Official Music Video)',
      artist: 'ImagineDragons',
      durationSec: 217,
    };
    const other = rec({
      trackName: 'Imagine Dragons - Whatever It Takes (Official Music Video)',
      artistName: 'ImagineDragons',
      duration: 220,
    });
    expect(pickRecord(believer, [other])).toBeNull();
  });
});

describe('findShift', () => {
  // Roman lyrics (album timing) against Hindi captions of the video, word by word.
  const lyrics = [
    { timeSec: 3, text: 'Kaise ho theek ho' },
    { timeSec: 5, text: 'Kya chal raha hai milte hain jald' },
    { timeSec: 9, text: 'Tera naam sabne suna kabhi' },
    { timeSec: 12, text: 'Dushman mere jalte rahte' },
  ];
  const heard = (shift: number) =>
    [
      { timeSec: 3, text: 'कैसे हो ठीक हो' },
      { timeSec: 5, text: 'क्या चल रहा है मिलते हैं जल्द' },
      { timeSec: 9, text: 'तेरा नाम सबने सुना कभी' },
      { timeSec: 12, text: 'दुश्मन मेरे जलते रहते' },
    ].map((l) => ({ ...l, timeSec: l.timeSec + shift }));

  it('finds a video intro across scripts', () => {
    expect(findShift(lyrics, heard(4.1))).toBeCloseTo(4.1, 1);
    expect(findShift(lyrics, heard(-2))).toBeCloseTo(-2, 1);
  });

  it('leaves lyrics alone when they fit, or when it is not clear', () => {
    expect(findShift(lyrics, heard(-0.5))).toBe(0);
    expect(findShift(lyrics, [])).toBe(0);
    expect(findShift(lyrics, heard(4).slice(0, 1))).toBe(0);
    // The same words twice: either could be right.
    expect(findShift(lyrics, [...heard(4), ...heard(24)])).toBe(0);
  });
});
