import { unzlibSync, zlibSync } from 'fflate';
import { concat, crc32, decodeText, describeBinary, fromLatin1, guard, latin1, startsWith, u32be, viewOf } from '../binary';
import { InvalidFileError } from '../errors';
import { orientationExif, readExif } from '../exif';
import { inspectIcc, sanitizeIcc } from '../icc';
import type { Format, Metadata } from '../types';
import { readXmp } from '../xml';

const MAGIC = '\x89PNG\r\n\x1a\n';
const KEEP = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'sBIT', 'sRGB', 'bKGD', 'cICP', 'mDCV', 'cLLI',
  'acTL', 'fcTL', 'fdAT', // animations
]);
const MAX_TEXT = 16 * 1024 * 1024;

interface Chunk {
  type: string;
  data: Uint8Array;
}

function parse(b: Uint8Array): { chunks: Chunk[]; trailing: number } {
  if (!startsWith(b, MAGIC)) throw new InvalidFileError('Not a PNG file');
  const view = viewOf(b);
  const chunks: Chunk[] = [];
  let at = MAGIC.length;
  for (;;) {
    const length = view.getUint32(at);
    const type = latin1(b, at + 4, at + 8);
    const data = b.subarray(at + 8, at + 8 + length);
    const crc = view.getUint32(at + 8 + length);
    if (KEEP.has(type) && crc !== crc32(b.subarray(at + 4, at + 8 + length))) {
      throw new InvalidFileError(`Corrupted PNG file: invalid checksum for ${type}`);
    }
    chunks.push({ type, data });
    at += 12 + length;
    if (type === 'IEND') break;
  }
  if (chunks[0].type !== 'IHDR' || !chunks.some((c) => c.type === 'IDAT')) {
    throw new InvalidFileError('PNG file without an image');
  }
  return { chunks, trailing: b.length - at };
}

function writeChunk(type: string, data: Uint8Array): Uint8Array {
  const body = concat([fromLatin1(type), data]);
  return concat([u32be(data.length), body, u32be(crc32(body))]);
}

function inflate(data: Uint8Array): Uint8Array {
  // Text chunks can be decompression bombs
  const out = unzlibSync(data, { out: new Uint8Array(Math.min(MAX_TEXT, data.length * 1032 + 64)) });
  return out;
}

/** Splits "name\0rest" */
function split(data: Uint8Array): [string, Uint8Array] {
  const end = data.indexOf(0);
  return end === -1 ? [latin1(data), new Uint8Array()] : [latin1(data, 0, end), data.subarray(end + 1)];
}

function profile(data: Uint8Array): Uint8Array | undefined {
  try {
    return inflate(split(data)[1].subarray(1));
  } catch {
    return undefined;
  }
}

function cleanPng(b: Uint8Array): Uint8Array {
  const { chunks } = guard('PNG', () => parse(b));
  const out = [fromLatin1(MAGIC)];
  for (const { type, data } of chunks) {
    if (KEEP.has(type)) {
      out.push(writeChunk(type, data));
    } else if (type === 'iCCP') {
      const raw = profile(data);
      const icc = raw && sanitizeIcc(raw);
      if (icc) out.push(writeChunk('iCCP', concat([fromLatin1('icc\0\0'), zlibSync(icc)])));
    } else if (type === 'eXIf') {
      const { orientation } = readExif(data);
      if (orientation !== 1) out.push(writeChunk('eXIf', orientationExif(orientation)));
    }
  }
  return concat(out);
}

function readText(type: string, data: Uint8Array): Metadata {
  let [key, rest] = split(data);
  let value: Uint8Array;
  if (type === 'tEXt') value = rest;
  else if (type === 'zTXt') value = inflate(rest.subarray(1));
  else {
    const compressed = rest[0] === 1;
    rest = split(split(rest.subarray(2))[1])[1]; // skip the language and the translated keyword
    value = compressed ? inflate(rest) : rest;
  }
  if (key === 'XML:com.adobe.xmp') return readXmp(value);
  return { [key || type]: type === 'iTXt' ? decodeText(value) : latin1(value) };
}

function inspectPng(b: Uint8Array): Metadata {
  const { chunks, trailing } = guard('PNG', () => parse(b));
  const meta: Metadata = {};
  for (const { type, data } of chunks) {
    if (KEEP.has(type)) continue;
    try {
      if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
        Object.assign(meta, readText(type, data));
      } else if (type === 'iCCP') {
        const [name] = split(data);
        if (name !== 'icc') meta.ProfileName = name;
        const icc = profile(data);
        Object.assign(meta, icc ? inspectIcc(icc) : { ICCProfile: 'invalid' });
      } else if (type === 'eXIf') {
        Object.assign(meta, readExif(data).metadata);
      } else if (type === 'tIME') {
        const [mo, d, h, mi, s] = Array.from(data.subarray(2, 7), (x) => String(x).padStart(2, '0'));
        meta.ModifyDate = `${viewOf(data).getUint16(0)}:${mo}:${d} ${h}:${mi}:${s}`;
      } else if (type === 'pHYs') {
        meta.PixelsPerUnitX = viewOf(data).getUint32(0);
        meta.PixelsPerUnitY = viewOf(data).getUint32(4);
      } else {
        meta[type] = describeBinary(data);
      }
    } catch {
      meta[type] = `(unreadable, ${data.length} bytes)`;
    }
  }
  if (trailing) meta.TrailingData = `${trailing} bytes`;
  return meta;
}

export const png: Format = {
  id: 'png',
  extensions: ['png', 'apng'],
  mimes: ['image/png', 'image/apng'],
  sniff: (b) => startsWith(b, MAGIC),
  inspect: async (source) => inspectPng(await source.bytes()),
  clean: async (source) => cleanPng(await source.bytes()),
};
