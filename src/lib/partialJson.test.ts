import { createObjectReader } from './partialJson';

it('returns each object once it is complete, wherever the text is cut', () => {
  const songs = [{ title: 'a "}" \\ {', in: { n: 1 } }, { title: 'होला' }, { title: 'c' }];
  const text = JSON.stringify({ x: { song: 1 }, list: songs.map((video) => ({ video })) });
  for (let size = 1; size <= text.length; size++) {
    const read = createObjectReader('video');
    const found: unknown[] = [];
    for (let i = 0; i < text.length; i += size) found.push(...read(text.slice(i, i + size)));
    expect(found).toEqual(songs);
  }
});

it('does not wait for the rest of the list', () => {
  expect(createObjectReader('video')('[{"video":{"id":1}},{"video":{"id"')).toEqual([{ id: 1 }]);
});
