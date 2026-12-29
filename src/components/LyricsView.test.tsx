import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { SongLyrics } from '@/lib/lyrics';
import { createQueue } from '@/player/queue';
import { initialPlayerState, usePlayerStore } from '@/store/playerStore';
import { makeTrack } from '@/test/fixtures';
import { LyricsView } from './LyricsView';

const mockSeek = jest.fn();
jest.mock('@/player/engine', () => ({ seek: (s: number) => mockSeek(s) }));
const mockLoad = jest.fn();
const mockSaveOffset = jest.fn();
const mockMeasure = jest.fn();
jest.mock('@/lib/lyrics', () => ({
  loadLyrics: (...a: unknown[]) => mockLoad(...a),
  measureLyricsOffset: (...a: unknown[]) => mockMeasure(...a),
  saveLyricsOffset: (...a: unknown[]) => mockSaveOffset(...a),
}));

const entry = (lyrics: SongLyrics['lyrics']): SongLyrics => ({ lyrics, offsetSec: 0, savedAt: 0 });
const synced = entry({
  synced: [
    { timeSec: 5, text: 'Line one' },
    { timeSec: 10, text: 'Line two' },
  ],
  plain: '',
});

beforeEach(() => {
  jest.clearAllMocks();
  mockMeasure.mockResolvedValue(null);
  usePlayerStore.setState({ ...initialPlayerState, queue: createQueue([makeTrack(1)]) });
});

const line = (name: string) => screen.getByRole('button', { name });

it('lights the current line, and a tap jumps to its corrected time', async () => {
  mockLoad.mockResolvedValue(synced);
  await render(<LyricsView />);
  await act(async () => usePlayerStore.setState({ positionSec: 10.2 }));
  expect(line('Line two')).toBeSelected();

  await fireEvent.press(line('Show lyrics later'));
  expect(mockSaveOffset).toHaveBeenCalledWith('jamendo:1', 0.5);
  expect(line('Line one')).toBeSelected();
  await fireEvent.press(line('Line two'));
  expect(mockSeek).toHaveBeenCalledWith(10.5);
});

it('moves the lyrics once the timing is measured', async () => {
  mockLoad.mockResolvedValue(synced);
  mockMeasure.mockResolvedValue({ ...synced, offsetSec: 4 });
  await render(<LyricsView />);
  await act(async () => usePlayerStore.setState({ positionSec: 10.2 }));
  expect(line('Line one')).toBeSelected();
  expect(screen.getByText(/\+4\.0 s/)).toBeOnTheScreen();
});

it('credits Lastwave only for its own lyrics', async () => {
  mockLoad.mockResolvedValue({ ...synced, fromLastwave: true });
  const view = await render(<LyricsView />);
  expect(screen.getByRole('link', { name: /Lastwave/ })).toBeOnTheScreen();
  await view.unmount();
  mockLoad.mockResolvedValue(synced);
  await render(<LyricsView />);
  expect(line('Line one')).toBeOnTheScreen();
  expect(screen.queryByRole('link')).toBeNull();
});

it('says when nothing was found, and retries after an error', async () => {
  mockLoad.mockRejectedValueOnce(new Error('Network error')).mockResolvedValue(entry(null));
  await render(<LyricsView />);
  expect(screen.getByText('No connection')).toBeOnTheScreen();
  await fireEvent.press(line('Try again'));
  expect(screen.getByText('Lyrics not found')).toBeOnTheScreen();
});

it('ignores lyrics that arrive after the song changed', async () => {
  let finish: (d: SongLyrics) => void = () => undefined;
  mockLoad
    .mockReturnValueOnce(new Promise<SongLyrics>((r) => (finish = r)))
    .mockResolvedValue(entry({ synced: null, plain: 'Second song' }));
  await render(<LyricsView />);
  await act(async () => usePlayerStore.setState({ queue: createQueue([makeTrack(2)]) }));
  await act(async () => finish(synced));
  expect(screen.getByText('Second song')).toBeOnTheScreen();
  expect(screen.queryByText('Line one')).toBeNull();
});
