import { InvalidFileError } from './errors';

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function viewOf(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** One byte per character, so it can be used on binary data. */
export function latin1(b: Uint8Array, start = 0, end = b.length): string {
  let out = '';
  for (let i = start; i < Math.min(end, b.length); i += 8192) {
    out += String.fromCharCode(...b.subarray(i, Math.min(end, b.length, i + 8192)));
  }
  return out;
}

export function fromLatin1(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

const encoder = new TextEncoder();
export const utf8 = (s: string): Uint8Array => encoder.encode(s);

/** Lenient decoding, only suitable for displaying metadata. */
export function decodeText(b: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return latin1(b);
  }
}

/** Decodes a whole text file, refusing invalid data instead of mangling it. */
export function decodeStrict(b: Uint8Array): string {
  let encoding = 'utf-8';
  if (b[0] === 0xff && b[1] === 0xfe) encoding = 'utf-16le';
  else if (b[0] === 0xfe && b[1] === 0xff) encoding = 'utf-16be';
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(b);
  } catch (cause) {
    throw new InvalidFileError('The file is not valid text', { cause });
  }
}

export function startsWith(b: Uint8Array, magic: string, offset = 0): boolean {
  if (b.length < offset + magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (b[offset + i] !== magic.charCodeAt(i)) return false;
  }
  return true;
}

/** Index of an ASCII needle, or -1. */
export function indexOf(b: Uint8Array, needle: string, from = 0): number {
  const first = needle.charCodeAt(0);
  for (let i = b.indexOf(first, from); i !== -1; i = b.indexOf(first, i + 1)) {
    if (startsWith(b, needle, i)) return i;
  }
  return -1;
}

export function u16be(n: number): Uint8Array {
  return Uint8Array.of(n >>> 8, n & 0xff);
}

export function u32be(n: number): Uint8Array {
  return Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

export function u32le(n: number): Uint8Array {
  return u32be(n).reverse();
}

export function trimNul(s: string): string {
  return s.replace(/\0[\s\S]*$/, '').trim();
}

export function isZero(b: Uint8Array): boolean {
  return b.every((x) => x === 0);
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});

/** The CRC used by both PNG and ZIP. */
export function crc32(b: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < b.length; i++) crc = crcTable[(crc ^ b[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function describeBinary(b: { length: number }): string {
  return `(binary data, ${b.length} bytes)`;
}

/** Runs a parser, turning out-of-bounds accesses into a proper error. */
export function guard<T>(what: string, fn: () => T): T {
  try {
    return fn();
  } catch (cause) {
    if (cause instanceof RangeError) throw new InvalidFileError(`Truncated or corrupted ${what} file`, { cause });
    throw cause;
  }
}
