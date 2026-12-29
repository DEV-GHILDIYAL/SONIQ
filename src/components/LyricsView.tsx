import { useEffect, useRef, useState, type ComponentRef } from 'react';
import {
  ActivityIndicator,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { friendlyError } from '@/lib/errors';
import { loadLyrics, measureLyricsOffset, saveLyricsOffset, type SongLyrics } from '@/lib/lyrics';
import { activeLineIndex, type LyricLine } from '@/lib/lyricsMatch';
import { seek } from '@/player/engine';
import { currentTrack } from '@/player/queue';
import type { Track } from '@/sources/types';
import { usePlayerStore } from '@/store/playerStore';
import { EmptyState } from './EmptyState';
import { IconButton } from './IconButton';
import { spacing, type, useTheme } from './theme';

/** After the listener scrolls, leave the list alone this long. */
const FOLLOW_AGAIN_MS = 4000;
const OFFSET_STEP_SEC = 0.5;

/** Lyrics of the current song; the current line is lit and tapping a line jumps there. */
export function LyricsView() {
  const track = usePlayerStore((s) => currentTrack(s.queue));
  // Some YouTube results have no length until the song loads.
  const loadedSec = usePlayerStore((s) => s.durationSec);
  return (
    <View style={styles.root}>
      {track ? (
        <SongLyricsView key={track.id} track={track} durationSec={track.durationSec || loadedSec} />
      ) : (
        <EmptyState icon="musical-notes-outline" title="Nothing playing" />
      )}
    </View>
  );
}

function SongLyricsView({ track, durationSec }: { track: Track; durationSec: number }) {
  const { colors } = useTheme();
  const [data, setData] = useState<SongLyrics | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const { id, title, artist } = track;

  useEffect(() => {
    if (durationSec <= 0) return;
    const abort = new AbortController();
    loadLyrics({ ...track, durationSec }, abort.signal)
      .then((d) => {
        if (abort.signal.aborted) return;
        setData(d);
        // Show the lyrics first; the timing follows. Without captions they stay as they are.
        measureLyricsOffset(track)
          .then((m) => {
            if (m && !abort.signal.aborted) setData(m);
          })
          .catch(() => undefined);
      })
      .catch((err: unknown) => {
        if (!abort.signal.aborted) setError(err);
      });
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- track is keyed by id
  }, [id, title, artist, durationSec, attempt]);

  if (error) {
    const e = friendlyError(error);
    return (
      <EmptyState
        icon="cloud-offline-outline"
        title={e.title}
        message={e.network ? e.message : 'Could not load lyrics. Try again.'}
        actionLabel="Try again"
        onAction={() => {
          setError(null);
          setAttempt(attempt + 1);
        }}
      />
    );
  }
  if (!data) return <ActivityIndicator color={colors.accent} accessibilityLabel="Loading lyrics" />;
  if (!data.lyrics) {
    return (
      <EmptyState
        icon="document-text-outline"
        title="Lyrics not found"
        message="We couldn't find lyrics that match this song."
      />
    );
  }
  if (!data.lyrics.synced) {
    return (
      <ScrollView contentContainerStyle={styles.plain}>
        <Text style={[type.body, styles.plainText, { color: colors.text }]}>
          {data.lyrics.plain}
        </Text>
      </ScrollView>
    );
  }
  return (
    <>
      <SyncedLyrics
        lines={data.lyrics.synced}
        offsetSec={data.offsetSec}
        onOffset={(offsetSec) => {
          setData({ ...data, offsetSec });
          void saveLyricsOffset(id, offsetSec);
        }}
      />
      {data.fromLastwave && (
        <Text
          accessibilityRole="link"
          onPress={() => void Linking.openURL('https://clashgram.org')}
          style={[type.caption, styles.credit, { color: colors.textMuted }]}
        >
          Lyrics by Lastwave Lyrics (clashgram.org)
        </Text>
      )}
    </>
  );
}

type SyncedProps = {
  lines: LyricLine[];
  offsetSec: number;
  onOffset: (offsetSec: number) => void;
};

function SyncedLyrics({ lines, offsetSec, onOffset }: SyncedProps) {
  const { colors } = useTheme();
  // Only the index: re-render when the line changes, not on every position update.
  const active = usePlayerStore((s) => activeLineIndex(lines, s.positionSec - offsetSec));
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const lineY = useRef<number[]>([]);
  const viewHeight = useRef(0);
  const followFrom = useRef(0);

  const follow = (animated: boolean) => {
    const y = lineY.current[Math.max(0, active)];
    if (y === undefined || Date.now() < followFrom.current) return;
    scroll.current?.scrollTo({ y: Math.max(0, y - viewHeight.current * 0.35), animated });
  };
  const holdFollow = () => {
    followFrom.current = Date.now() + FOLLOW_AGAIN_MS;
  };

  useEffect(() => {
    follow(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the line changes
  }, [active]);

  return (
    <>
      <ScrollView
        ref={scroll}
        style={styles.list}
        showsVerticalScrollIndicator={false}
        onLayout={(e) => {
          viewHeight.current = e.nativeEvent.layout.height;
          follow(false);
        }}
        onScrollBeginDrag={holdFollow}
        // The mouse wheel doesn't start a drag on desktop.
        {...({ onWheel: holdFollow } as object)}
      >
        {lines.map((line, i) => (
          <Pressable
            key={i}
            onLayout={(e) => {
              lineY.current[i] = e.nativeEvent.layout.y;
              if (i === Math.max(0, active)) follow(false);
            }}
            onPress={() => {
              followFrom.current = 0;
              void seek(line.timeSec + offsetSec);
            }}
            accessibilityRole="button"
            accessibilityLabel={line.text || 'Music'}
            accessibilityState={{ selected: i === active }}
            style={styles.line}
          >
            <Text
              style={[type.heading, { color: i === active ? colors.accent : colors.textMuted }]}
            >
              {line.text || '♪'}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
      <View style={styles.offset}>
        <IconButton
          icon="remove"
          label="Show lyrics earlier"
          size={18}
          onPress={() => onOffset(offsetSec - OFFSET_STEP_SEC)}
        />
        <Text style={[type.caption, { color: colors.textMuted }]}>
          Timing {offsetSec > 0 ? '+' : ''}
          {offsetSec.toFixed(1)} s
        </Text>
        <IconButton
          icon="add"
          label="Show lyrics later"
          size={18}
          onPress={() => onOffset(offsetSec + OFFSET_STEP_SEC)}
        />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignSelf: 'stretch', justifyContent: 'center' },
  list: { flex: 1 },
  line: { paddingVertical: spacing.sm, paddingHorizontal: spacing.md },
  plain: { padding: spacing.md },
  plainText: { lineHeight: 26 },
  credit: { textAlign: 'center', paddingBottom: spacing.sm },
  offset: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
});
