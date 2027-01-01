import { isUtf8 } from 'node:buffer';

// Use the same decoding for the library index and the last read before
// appending. A BOM stays in the untouched prefix, never in the suffix.
function encoding(bytes: Buffer) {
  if (bytes[0] === 255 && bytes[1] === 254) return 'utf16le';
  if (bytes[0] === 254 && bytes[1] === 255) return 'utf16be';
  return isUtf8(bytes) ? 'utf8' : 'latin1';
}

export function bibliographyText(bytes: Buffer) {
  const codec = encoding(bytes);
  return codec === 'utf16be' ? Buffer.from(bytes).swap16().toString('utf16le') : bytes.toString(codec);
}

export function bibliographySuffix(suffix: string, bytes: Buffer | null) {
  const codec = bytes ? encoding(bytes) : 'utf8';
  if (codec === 'latin1' && /[^\x00-\xff]/.test(suffix)) throw new Error('Convert this bibliography to UTF-8 before adding this entry.');
  return codec === 'utf16be' ? Buffer.from(suffix, 'utf16le').swap16() : Buffer.from(suffix, codec);
}
