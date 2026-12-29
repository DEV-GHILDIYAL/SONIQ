# Lyrics (spec, approved 2026-12-28)

**Goal:** Player mein gaane ke saath chalti lyrics; current line highlight, line tap karne pe wahan seek.

1. **Sources, isi order mein:** LRCLIB (`https://lrclib.net`), phir Lastwave Lyrics (`https://clashgram.org`) agar timed lyrics na mili hon, phir YouTube Music (sirf plain text, `registry.getPlainLyrics`). Teeno free, API key nahi. Lastwave ki lyrics ke neeche uska credit link dikhana zaroori hai (unki shart).
2. **Lookup (`src/lib/lyrics.ts`, network `src/lib/fetch.ts` se):** title saaf karke ("Full Video Song", "Official", "feat." hatao) LRCLIB `/api/search`, zyada se zyada 4 query, ek ke baad ek; Lastwave `/v1/search` phir `/v1/lyrics`. Matching `src/lib/lyricsMatch.ts` mein.
3. **Sahi match:** search result tabhi lo jab duration ±3 s ho aur title mile. Pakka na ho to "Lyrics not found"; galat lyrics nahi dikhani.
4. **Script:** ek gaane ke Hindi (Devanagari) aur Roman dono version ho sakte hain. Default Roman, na ho to jo mile.
5. **Cache:** mili hui lyrics phone pe save (offline chalegi). "Not found" 7 din yaad, taaki baar baar request na jaye. Koi service down ho to "not found" save nahi hota.
6. **Request kab:** sirf jab user lyrics khole, poori queue ke liye nahi. 429 aaye to `Retry-After` maano, har service ka alag.
7. **UI:** `src/app/player.tsx` mein Lyrics button; artwork ki jagah lyrics. Desktop: `RightPanel` mein Lyrics tab. States: loading, not found, offline, sirf plain text.
8. **Sync:** `playerStore.positionSec` se. Jam mein alag kaam nahi, har phone apni position follow karega. Video ka intro alag ho to timing YouTube ke captions se apne aap naapi jaati hai (ek baar, per song save). Captions na hon ya match saaf na ho to -/+ 0.5 s se khud adjust; user ka apna adjustment kabhi nahi badalta.
9. **Tests:** LRC parser, title cleaning, match chunna (galat duration reject). Network mock.
10. **Limits:** har gaane ki lyrics nahi milegi. LRCLIB lyrics data ka koi license nahi batata, isliye personal use ke liye; Play Store build mein off.
11. **Out of scope:** karaoke (vocals hatana), word-by-word highlight, translation, lyrics edit/upload.
