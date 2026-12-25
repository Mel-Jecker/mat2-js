import { concat, describeBinary, fromLatin1, guard, latin1, startsWith, u32le, viewOf } from '../binary';
import { InvalidFileError } from '../errors';
import { orientationExif, readExif } from '../exif';
import { inspectIcc, sanitizeIcc } from '../icc';
import type { Format, Metadata } from '../types';
import { readXmp } from '../xml';

const KEEP = new Set(['VP8X', 'VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF']);
const FRAME_KEEP = new Set(['VP8 ', 'VP8L', 'ALPH']);

interface Chunk {
  type: string;
  data: Uint8Array;
}

function readChunks(b: Uint8Array, at: number, end: number): Chunk[] {
  const chunks: Chunk[] = [];
  const view = viewOf(b);
  while (at + 8 <= end) {
    const size = view.getUint32(at + 4, true);
    if (at + 8 + size > end) throw new RangeError('Chunk out of bounds');
    chunks.push({ type: latin1(b, at, at + 4), data: b.subarray(at + 8, at + 8 + size) });
    at += 8 + size + (size & 1);
  }
  return chunks;
}

function parse(b: Uint8Array): { chunks: Chunk[]; trailing: number } {
  if (!startsWith(b, 'RIFF') || !startsWith(b, 'WEBP', 8)) throw new InvalidFileError('Not a WebP file');
  const end = 8 + viewOf(b).getUint32(4, true);
  if (end > b.length) throw new RangeError('Truncated file');
  const chunks = readChunks(b, 12, end);
  if (!chunks.some((c) => ['VP8 ', 'VP8L', 'ANMF'].includes(c.type))) {
    throw new InvalidFileError('WebP file without an image');
  }
  return { chunks, trailing: b.length - end };
}

function writeChunk({ type, data }: Chunk): Uint8Array {
  return concat([fromLatin1(type), u32le(data.length), data, new Uint8Array(data.length & 1)]);
}

/** The Exif chunk sometimes has the same prefix as in JPEG files. */
const exifBody = (data: Uint8Array) => (startsWith(data, 'Exif\0\0') ? data.subarray(6) : data);

function cleanWebp(b: Uint8Array): Uint8Array {
  const { chunks } = guard('WebP', () => parse(b));
  const kept: Chunk[] = [];
  let flags = 0;
  for (const { type, data } of chunks) {
    if (type === 'ICCP') {
      const icc = sanitizeIcc(data);
      if (!icc) continue;
      kept.push({ type, data: icc });
      flags |= 0x20;
    } else if (type === 'EXIF') {
      const { orientation } = readExif(exifBody(data));
      if (orientation === 1) continue;
      kept.push({ type, data: orientationExif(orientation) });
      flags |= 0x08;
    } else if (type === 'ANMF') {
      const frames = guard('WebP', () => readChunks(data, 16, data.length)).filter((c) => FRAME_KEEP.has(c.type));
      kept.push({ type, data: concat([data.subarray(0, 16), ...frames.map(writeChunk)]) });
    } else if (KEEP.has(type)) {
      kept.push({ type, data });
    }
  }
  const extended = kept.find((c) => c.type === 'VP8X');
  if (extended) {
    extended.data = extended.data.slice();
    extended.data[0] = (extended.data[0] & 0x12) | flags; // 0x12: transparency and animation
  }
  const body = concat([fromLatin1('WEBP'), ...kept.map(writeChunk)]);
  return concat([fromLatin1('RIFF'), u32le(body.length), body]);
}

function inspectWebp(b: Uint8Array): Metadata {
  const { chunks, trailing } = guard('WebP', () => parse(b));
  const meta: Metadata = {};
  for (const { type, data } of chunks) {
    if (type === 'ICCP') Object.assign(meta, inspectIcc(data));
    else if (type === 'EXIF') Object.assign(meta, readExif(exifBody(data)).metadata);
    else if (type === 'XMP ') Object.assign(meta, readXmp(data));
    else if (type === 'ANMF') {
      for (const c of guard('WebP', () => readChunks(data, 16, data.length))) {
        if (!FRAME_KEEP.has(c.type)) meta[c.type] = describeBinary(c.data);
      }
    } else if (!KEEP.has(type)) meta[type] = describeBinary(data);
  }
  if (trailing) meta.TrailingData = `${trailing} bytes`;
  return meta;
}

export const webp: Format = {
  id: 'webp',
  extensions: ['webp'],
  mimes: ['image/webp'],
  sniff: (b) => startsWith(b, 'RIFF') && startsWith(b, 'WEBP', 8),
  inspect: async (source) => inspectWebp(await source.bytes()),
  clean: async (source) => cleanWebp(await source.bytes()),
};
