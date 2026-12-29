# SONIQ Progress

Last updated: 2026-12-29

## Done

- [x] Docs baseline (CLAUDE.md, docs/)
- [x] Player engine switch: RNTP -> expo-audio (ADR-008)
- [x] src/player/engine.ts (play, playQueue, pause, resume, seek, next, prev) + src/player/queue.ts + src/store/playerStore.ts
- [x] expo-audio plugin config: iOS UIBackgroundModes audio, Android FOREGROUND_SERVICE_MEDIA_PLAYBACK
- [x] Engine mock tests + queue tests (Jest)
- [x] Smart Audio Caching & Progressive Download: stream starts immediately from chunk 1, while background worker progressively saves full song to disk cache for instant 0ms replays.
- [x] Up-Next Pre-caching: queue's next track is pre-cached to disk in the background while current song plays.
- [x] Desync & Stale Track Fix: immediate audio cutoff on song selection, instant UI & lock screen metadata update with new track, and 10s resolve timeout guard.
- [x] Listening Stats & Insights UI: added dedicated widget on Profile screen displaying total listening hours/mins, total tracks played, top genres, and top artists.
- [x] Groq AI Music Recommendation Engine: integrated Llama-3.3-70b-versatile for vibe/taste analysis, smart next-song autoplay decisions, and Settings config.
- [x] Lyrics (v1.12.0): synced lyrics from LRCLIB in the player and the desktop panel, tap to seek, timing fix per song. Spec: docs/features/lyrics.md, ADR-015.
- [x] Lyrics timing (v1.12.1): a video that starts later than the album version is measured from YouTube captions and corrected once per song (ADR-016). Hola Amigo: +4.1 s.
- [x] More lyrics (v1.13.0): Lastwave Lyrics and YouTube Music are tried when LRCLIB has nothing (ADR-017). All three checked in the Android app.
- [x] Search one by one (v1.14.0): YouTube songs appear while the answer is still downloading, so the first song can be played early on slow internet. Spec: docs/features/search-one-by-one.md, ADR-018.
- [x] Search order on screen: songs on the phone, then YouTube, then Archive/FMA, which wait for YouTube so rows do not move.
- [x] Search fixes (v1.14.0): an old search really stops downloading, and a cancelled search is no longer reused (it could show an error).
- [x] Checked on the Android emulator on a slow network.
- [ ] Search one by one is Android only; the Windows app gets the new order but was not opened to check it.
- [x] Lyrics checked on the Android emulator with a real Hindi song; the desktop Lyrics tab still needs a look in the real app.
- [x] Jam fix (v1.12.0): an unfinished join no longer ends the next Jam.
- [x] YouTube fix (v1.11.2): sessions refused with 403 are replaced automatically.
- [ ] Known: 4 old failing test files (MiniPlayer, jam/session, HomeScreen, SettingsScreen); no build flag to turn lyrics off for a Play Store build.

## In progress

- [ ] Project scaffold (Expo + Router + TS)
- [ ] Native dev build verify (`npx expo run:android`) — user khud chalayega

## Next

- [ ] Track + MusicSource types (src/sources/types.ts)
- [ ] Source registry + `setStreamResolver(registry.getStreamUrl)` wire karna
- [ ] Lock screen controls (`player.setActiveForLockScreen`) — alag feature, spec pehle. Note: Android pe iske bina background play ~3 min baad ruk sakta hai
- [ ] Jamendo adapter
- [ ] Internet Archive adapter
- [ ] Search screen
- [ ] Local files adapter (document-picker + file-system)
- [ ] Playlists (AsyncStorage)
- [ ] EAS dev build + Android APK

## Decisions (short) — details: docs/decisions.md

- Mobile app: Expo (React Native) + TS + Expo Router. (Pehle Vite web tha, ab superseded.)
- Audio: expo-audio (ADR-008; RNTP 4.1.2 Kotlin 2.2 pe compile fail). Dev build abhi bhi chahiye (expo-dev-client).
- Tests: Jest + jest-expo.
- YouTube personal use only (on-device, store build mein nahi).
- Spotify optional, baad mein.
- Koi backend nahi (abhi).

## Notes for next session

- RNTP hata ke expo-audio lagaya; engine.ts + queue.ts + playerStore ready, 17 tests pass.
- Engine abhi kisi screen se import nahi hai, isliye export bundle mein shamil nahi; registry ke baad wire karna.
- Lock screen controls next feature; Android sustained background play ke liye zaroori hai.
- `android/` folder purane RNTP prebuild ka hai: `npx expo prebuild --clean` ya `npx expo run:android` se regenerate karna.
- Windows pe `npm install` chalana hai (lockfile update hua hai).
