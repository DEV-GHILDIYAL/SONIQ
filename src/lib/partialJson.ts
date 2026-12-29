/** Index just after the object that starts at or after `from`, or -1 when it is still incomplete. */
function objectEnd(text: string, from: number): number {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Reads JSON that is still arriving: feed it the text piece by piece and it returns every
 * object stored under `key` that became complete with that piece.
 */
export function createObjectReader(key: string): (piece: string) => unknown[] {
  const marker = `"${key}":`;
  let buffer = '';
  return (piece) => {
    buffer += piece;
    const found: unknown[] = [];
    for (;;) {
      const at = buffer.indexOf(marker);
      if (at < 0) {
        // The marker itself may be cut in two.
        buffer = buffer.slice(-marker.length);
        return found;
      }
      const start = at + marker.length;
      const end = objectEnd(buffer, start);
      if (end < 0) {
        buffer = buffer.slice(at);
        return found;
      }
      found.push(JSON.parse(buffer.slice(start, end)));
      buffer = buffer.slice(end);
    }
  };
}
