import { concat, decodeText, describeBinary, fromLatin1, guard, latin1, startsWith, trimNul, viewOf } from '../binary';
import { CleaningError, InvalidFileError } from '../errors';
import { inspectMember } from '../nested';
import type { Context, Format, Metadata } from '../types';

const syncsafe = (b: Uint8Array, at: number) => (b[at] << 21) | (b[at + 1] << 14) | (b[at + 2] << 7) | b[at + 3];

/** Size of the ID3v2 tag at a given offset, or 0. */
export function id3v2Size(b: Uint8Array, at = 0): number {
  if (!startsWith(b, 'ID3', at) || at + 10 > b.length) return 0;
  return 10 + syncsafe(b, at + 6) + (b[at + 5] & 0x10 ? 10 : 0);
}

/** Index of the end of the audio, before the ID3v1, APEv2 and Lyrics3 tags. */
export function audioEnd(b: Uint8Array): number {
  let end = b.length;
  for (;;) {
    if (end >= 128 && startsWith(b, 'TAG', end - 128)) {
      end -= 128;
      if (end >= 227 && startsWith(b, 'TAG+', end - 227)) end -= 227;
    } else if (end >= 32 && startsWith(b, 'APETAGEX', end - 32)) {
      const view = viewOf(b);
      const size = view.getUint32(end - 20, true) + (view.getUint32(end - 12, true) & 0x80000000 ? 32 : 0);
      if (size < 32 || size > end) return end;
      end -= size;
    } else if (end >= 15 && startsWith(b, 'LYRICS200', end - 9)) {
      const size = Number(latin1(b, end - 15, end - 9)) + 15;
      if (!(size <= end)) return end;
      end -= size;
    } else return end;
  }
}

function id3Text(b: Uint8Array): string[] {
  const encoding = b[0];
  const data = b.subarray(1);
  let text: string;
  if (encoding === 0) text = latin1(data);
  else if (encoding === 3) text = decodeText(data);
  else {
    const be = encoding === 2 || (data[0] === 0xfe && data[1] === 0xff);
    text = new TextDecoder(be ? 'utf-16be' : 'utf-16le').decode(data).replace(/\uFEFF|\uFFFE/g, '');
  }
  return text.replace(/\0+$/, '').split('\0');
}

function removeUnsync(b: Uint8Array): Uint8Array {
  return b.filter((x, i) => !(x === 0 && i > 0 && b[i - 1] === 0xff));
}

/** Finds the end of a string whose encoding is given, terminator included. */
function terminated(b: Uint8Array, at: number, encoding: number): number {
  const wide = encoding === 1 || encoding === 2;
  for (let i = at; i < b.length; i += wide ? 2 : 1) {
    if (b[i] === 0 && (!wide || b[i + 1] === 0)) return i + (wide ? 2 : 1);
  }
  return b.length;
}

async function readId3v2(ctx: Context, tag: Uint8Array): Promise<Metadata> {
  const meta: Metadata = {};
  const version = tag[3];
  const size = syncsafe(tag, 6);
  let body = tag.subarray(10, 10 + size);
  if (tag[5] & 0x80 && version < 4) body = removeUnsync(body);
  let at = 0;
  if (tag[5] & 0x40 && version >= 3) at = version === 4 ? syncsafe(body, 0) : viewOf(body).getUint32(0) + 4;
  const [idSize, headerSize] = version === 2 ? [3, 6] : [4, 10];
  let pictures = 0;
  while (at + headerSize <= body.length && body[at] !== 0) {
    const id = latin1(body, at, at + idSize);
    let length: number;
    if (version === 2) length = (body[at + 3] << 16) | (body[at + 4] << 8) | body[at + 5];
    else length = version === 4 ? syncsafe(body, at + 4) : viewOf(body).getUint32(at + 4);
    let data = body.subarray(at + headerSize, at + headerSize + length);
    if (version === 4) {
      const flags = body[at + 9];
      if (flags & 1) data = data.subarray(4);
      if (flags & 2) data = removeUnsync(data);
    }
    at += headerSize + length;
    if (!data.length) continue;
    if (id === 'TXXX' || id === 'TXX') {
      const [key, ...values] = id3Text(data);
      meta[`${id}:${key}`] = values.join(', ');
    } else if (id.startsWith('T')) {
      meta[id] = id3Text(data).join(', ');
    } else if (/^(COMM?|USLT|ULT)$/.test(id)) {
      const [key, ...values] = id3Text(concat([data.subarray(0, 1), data.subarray(4)]));
      const name = `${id}:${key}`.replace(/:$/, '');
      meta[meta[name] === undefined ? name : `${name}:${latin1(data, 1, 4)}`] = values.join(', ');
    } else if (id === 'APIC' || id === 'PIC') {
      const type = id === 'PIC' ? 4 : terminated(data, 1, 0);
      const picture = data.subarray(terminated(data, type + 1, data[0]));
      const found = await inspectMember(ctx, `cover-${pictures}`, picture);
      meta[`Cover ${pictures++}`] = Object.keys(found).length ? found : describeBinary(picture);
    } else if (id.startsWith('W') && id !== 'WXXX') {
      meta[id] = trimNul(latin1(data));
    } else {
      const text = latin1(data);
      meta[id] = /^[\x20-\x7e\0]+$/.test(text) ? text.replace(/\0+/g, ' ').trim() : describeBinary(data);
    }
  }
  return meta;
}

/** Metadata stored around the audio, no matter its format. */
async function readTags(ctx: Context, b: Uint8Array): Promise<Metadata> {
  const meta: Metadata = {};
  for (let at = 0, size = id3v2Size(b); size; at += size, size = id3v2Size(b, at)) {
    try {
      Object.assign(meta, await readId3v2(ctx, b.subarray(at, at + size)));
      if (!Object.keys(meta).length) meta.ID3v2 = '(empty tag)';
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      meta.ID3v2 = '(unreadable)';
    }
  }
  const tail = b.subarray(audioEnd(b));
  const v1 = tail.length >= 128 && startsWith(tail, 'TAG', tail.length - 128) ? tail.subarray(tail.length - 128) : undefined;
  if (v1) {
    meta.ID3v1 = 'present';
    for (const [name, from, to] of [['Title', 3, 33], ['Artist', 33, 63], ['Album', 63, 93], ['Year', 93, 97], ['Comment', 97, 127]] as const) {
      const value = trimNul(latin1(v1, from, to));
      if (value) meta[`ID3v1:${name}`] = value;
    }
  }
  if (tail.length > (v1 ? 128 : 0)) meta['APE or Lyrics3 tag'] = describeBinary(tail);
  return meta;
}

const BITRATES: Record<string, number[]> = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

/** Size of the MPEG audio frame at a given offset, or 0. */
function frameSize(b: Uint8Array, at: number): number {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return 0;
  const version = (b[at + 1] >> 3) & 3; // 0: 2.5, 2: 2, 3: 1
  const layer = 4 - ((b[at + 1] >> 1) & 3);
  const rate = b[at + 2] >> 4;
  const frequency = (b[at + 2] >> 2) & 3;
  if (version === 1 || layer === 4 || rate === 0 || rate === 15 || frequency === 3) return 0;
  const bitrate = BITRATES[version === 3 ? `1-${layer}` : `2-${Math.min(layer, 2)}`][rate] * 1000;
  const sampling = [44100, 48000, 32000][frequency] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const padding = (b[at + 2] >> 1) & 1;
  if (layer === 1) return (Math.floor((12 * bitrate) / sampling) + padding) * 4;
  return Math.floor(((layer === 3 && version !== 3 ? 72 : 144) * bitrate) / sampling) + padding;
}

/** Only keeps the audio frames, no matter what's between them. */
function mpegFrames(b: Uint8Array): { frames: Uint8Array[]; junk: number } {
  let at = 0;
  for (let size = id3v2Size(b); size; size = id3v2Size(b, at)) at += size;
  const end = audioEnd(b);
  const frames: Uint8Array[] = [];
  let junk = 0;
  let synced = false;
  while (at < end) {
    const size = frameSize(b, at);
    const next = at + size;
    // Anything can look like a frame, unless there is an other one right after.
    if (size && next <= end && (synced || next === end || frameSize(b, next))) {
      const last = frames[frames.length - 1];
      if (last && last.byteOffset + last.length === b.byteOffset + at) {
        frames[frames.length - 1] = new Uint8Array(b.buffer, last.byteOffset, last.length + size);
      } else frames.push(b.subarray(at, next));
      at = next;
      synced = true;
    } else {
      synced = false;
      at++;
      junk++;
    }
  }
  if (!frames.length) throw new InvalidFileError('Not an MP3 file');
  return { frames, junk };
}

/** Position of the version of the encoder in the Xing header of the first frame, if any. */
function encoderAt(frame: Uint8Array): number {
  const mpeg1 = ((frame[1] >> 3) & 3) === 3;
  const mono = frame[3] >> 6 === 3;
  const xing = 4 + (mpeg1 ? (mono ? 17 : 32) : mono ? 9 : 17);
  if (!startsWith(frame, 'Xing', xing) && !startsWith(frame, 'Info', xing)) return -1;
  const flags = frame[xing + 7];
  const at = xing + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
  return at + 36 <= frame.length ? at : -1;
}

function crc16(b: Uint8Array): number {
  let crc = 0;
  for (const x of b) {
    crc ^= x;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
  }
  return crc;
}

/**
 * Removes the version of the encoder, but not its name: players are looking
 * for it before using the values allowing gapless playback.
 */
function anonymizeEncoder(audio: Uint8Array): Uint8Array {
  const frame = audio.subarray(0, frameSize(audio, 0));
  const at = encoderAt(frame);
  if (at === -1) return audio;
  const view = viewOf(frame);
  const valid = view.getUint16(at + 34) === crc16(frame.subarray(0, at + 34));
  frame.fill(0x20, at + 4, at + 9);
  if (valid) view.setUint16(at + 34, crc16(frame.subarray(0, at + 34)));
  return audio;
}

export const mp3: Format = {
  id: 'mp3',
  extensions: ['mp3'],
  mimes: ['audio/mpeg', 'audio/mp3'],
  sniff: (b) => startsWith(b, 'ID3') || startsWith(b, 'APETAGEX') || b.some((_, i) => {
    const size = frameSize(b, i);
    return size > 0 && (i + size >= b.length || frameSize(b, i + size) > 0);
  }),
  async inspect(source, ctx) {
    const b = await source.bytes();
    const { frames, junk } = mpegFrames(b);
    const meta = await readTags(ctx, b);
    const at = encoderAt(frames[0].subarray(0, frameSize(frames[0], 0)));
    if (at !== -1 && frames[0].subarray(at + 4, at + 9).some((x) => x !== 0x20)) meta.Encoder = trimNul(latin1(frames[0], at, at + 9));
    // Truncated last frames are common
    if (junk) meta['Unknown data'] = `${junk} bytes`;
    return meta;
  },
  clean: async (source) => anonymizeEncoder(concat(mpegFrames(await source.bytes()).frames)),
};

const STREAMINFO = 0;
const SEEKTABLE = 3;

interface Flac {
  blocks: { type: number; data: Uint8Array }[];
  audio: Uint8Array;
}

function parseFlac(b: Uint8Array): Flac {
  let at = 0;
  for (let size = id3v2Size(b); size; size = id3v2Size(b, at)) at += size;
  if (!startsWith(b, 'fLaC', at)) throw new InvalidFileError('Not a FLAC file');
  at += 4;
  const blocks: Flac['blocks'] = [];
  for (let last = false; !last;) {
    const size = viewOf(b).getUint32(at) & 0xffffff;
    last = (b[at] & 0x80) !== 0;
    if (at + 4 + size > b.length) throw new RangeError('Block out of bounds');
    blocks.push({ type: b[at] & 0x7f, data: b.subarray(at + 4, at + 4 + size) });
    at += 4 + size;
  }
  const audio = b.subarray(at, audioEnd(b));
  if (blocks[0].type !== STREAMINFO || audio[0] !== 0xff || (audio[1] & 0xfc) !== 0xf8) {
    throw new InvalidFileError('Corrupted FLAC file');
  }
  return { blocks, audio };
}

/** Comments, as used by FLAC, Vorbis and Opus. */
export async function readVorbisComment(ctx: Context, b: Uint8Array): Promise<Metadata> {
  const meta: Metadata = {};
  const view = viewOf(b);
  const vendorSize = view.getUint32(0, true);
  if (vendorSize) meta.vendor = decodeText(b.subarray(4, 4 + vendorSize));
  let at = 4 + vendorSize;
  const count = view.getUint32(at, true);
  at += 4;
  for (let i = 0; i < count; i++) {
    const size = view.getUint32(at, true);
    const comment = decodeText(b.subarray(at + 4, at + 4 + size));
    at += 4 + size;
    const equal = comment.indexOf('=');
    const key = comment.slice(0, equal).toLowerCase();
    const value = comment.slice(equal + 1);
    if (key === 'metadata_block_picture') {
      try {
        Object.assign(meta, await readFlacPicture(ctx, fromLatin1(atob(value)), i));
      } catch {
        meta[key] = describeBinary(value);
      }
    } else meta[key] = meta[key] === undefined ? value : `${meta[key]}, ${value}`;
  }
  return meta;
}

async function readFlacPicture(ctx: Context, b: Uint8Array, index: number): Promise<Metadata> {
  const view = viewOf(b);
  const mimeSize = view.getUint32(4);
  const descSize = view.getUint32(8 + mimeSize);
  const name = decodeText(b.subarray(12 + mimeSize, 12 + mimeSize + descSize)) || `Cover ${index}`;
  const at = 12 + mimeSize + descSize + 16;
  const picture = b.subarray(at + 4, at + 4 + view.getUint32(at));
  const found = await inspectMember(ctx, 'cover', picture);
  return { [name]: Object.keys(found).length ? found : describeBinary(picture) };
}

export const flac: Format = {
  id: 'flac',
  extensions: ['flac'],
  mimes: ['audio/flac', 'audio/x-flac'],
  sniff: (b) => startsWith(b, 'fLaC') || startsWith(b, 'ID3'),
  async inspect(source, ctx) {
    const b = await source.bytes();
    const { blocks } = guard('FLAC', () => parseFlac(b));
    const meta = await readTags(ctx, b);
    let pictures = 0;
    for (const { type, data } of blocks) {
      try {
        if (type === 4) Object.assign(meta, await readVorbisComment(ctx, data));
        else if (type === 6) Object.assign(meta, await readFlacPicture(ctx, data, pictures++));
        else if (type === 1) {
          if (data.some(Boolean)) meta.Padding = describeBinary(data);
        } else if (type === 2) meta[`Application ${latin1(data, 0, 4)}`] = describeBinary(data);
        else if (type === 5) meta.CueSheet = describeBinary(data);
        else if (type !== STREAMINFO && type !== SEEKTABLE) meta[`Block ${type}`] = describeBinary(data);
      } catch (error) {
        if (error instanceof CleaningError || ctx.signal?.aborted) throw error;
        meta[`Block ${type}`] = '(unreadable)';
      }
    }
    return meta;
  },
  async clean(source) {
    const b = await source.bytes();
    const { blocks, audio } = guard('FLAC', () => parseFlac(b));
    const kept = blocks.filter((x) => x.type === STREAMINFO || x.type === SEEKTABLE);
    const out: Uint8Array[] = [Uint8Array.of(0x66, 0x4c, 0x61, 0x43)];
    kept.forEach(({ type, data }, i) => {
      const last = i === kept.length - 1 ? 0x80 : 0;
      out.push(Uint8Array.of(last | type, data.length >> 16, (data.length >> 8) & 0xff, data.length & 0xff), data);
    });
    return concat([...out, audio]);
  },
};
