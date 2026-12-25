import { concat, fromLatin1, guard, startsWith, viewOf } from '../binary';
import { CleaningError, InvalidFileError } from '../errors';
import type { Format, Metadata } from '../types';
import { readVorbisComment } from './audio';

interface Page {
  flags: number;
  granule: Uint8Array;
  serial: number;
  segments: Uint8Array;
  data: Uint8Array;
}

/** A logical stream: files can contain several of them, one after the other. */
interface Stream {
  opus: boolean;
  first: Page;
  /** The comments and, for Vorbis, the setup */
  headers: Uint8Array[];
  audio: Page[];
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let r = n << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

function crc(b: Uint8Array): number {
  let value = 0;
  for (let i = 0; i < b.length; i++) value = (value << 8) ^ crcTable[((value >>> 24) ^ b[i]) & 0xff];
  return value >>> 0;
}

function readPages(b: Uint8Array): Page[] {
  const pages: Page[] = [];
  const view = viewOf(b);
  for (let at = 0; at < b.length;) {
    if (!startsWith(b, 'OggS\0', at)) {
      if (!pages.length) throw new InvalidFileError('Not an OGG file');
      if (b.subarray(at).every((x) => x === 0) || startsWith(b, 'TAG', at)) break;
      throw new InvalidFileError('Corrupted OGG file');
    }
    const count = b[at + 26];
    const segments = b.subarray(at + 27, at + 27 + count);
    const start = at + 27 + count;
    const size = segments.reduce((n, x) => n + x, 0);
    if (start + size > b.length) throw new RangeError('Page out of bounds');
    pages.push({
      flags: b[at + 5],
      granule: b.subarray(at + 6, at + 14),
      serial: view.getUint32(at + 14, true),
      segments,
      data: b.subarray(start, start + size),
    });
    at = start + size;
  }
  return pages;
}

function parse(b: Uint8Array): Stream[] {
  const streams: Stream[] = [];
  const pages = readPages(b);
  for (let i = 0; i < pages.length;) {
    const first = pages[i++];
    if (!(first.flags & 2)) throw new CleaningError('OGG files with several simultaneous streams are not supported');
    const opus = startsWith(first.data, 'OpusHead');
    if (!opus && !startsWith(first.data, '\x01vorbis')) {
      throw new CleaningError('Only Vorbis and Opus are supported in OGG files');
    }
    const headers: Uint8Array[] = [];
    let partial: Uint8Array[] = [];
    while (headers.length < (opus ? 1 : 2)) {
      const page = pages[i++];
      if (!page || page.serial !== first.serial) throw new InvalidFileError('Truncated OGG file');
      let at = 0;
      let start = 0;
      for (const size of page.segments) {
        at += size;
        if (size === 255) continue;
        headers.push(concat([...partial, page.data.subarray(start, at)]));
        partial = [];
        start = at;
      }
      if (start < at) partial = [...partial, page.data.subarray(start, at)];
    }
    if (headers.length > (opus ? 1 : 2) || partial.length) throw new InvalidFileError('Corrupted OGG file: invalid headers');
    if (!startsWith(headers[0], opus ? 'OpusTags' : '\x03vorbis') || (!opus && !startsWith(headers[1], '\x05vorbis'))) {
      throw new InvalidFileError('Corrupted OGG file: missing headers');
    }
    const audio: Page[] = [];
    while (i < pages.length && !(pages[i].flags & 2)) {
      if (pages[i].serial !== first.serial) throw new InvalidFileError('Corrupted OGG file');
      audio.push(pages[i++]);
    }
    streams.push({ opus, first, headers, audio });
  }
  return streams;
}

function writePage(page: Page, serial: number, sequence: number): Uint8Array {
  const header = new Uint8Array(27);
  header.set(fromLatin1('OggS'));
  header[5] = page.flags;
  header.set(page.granule, 6);
  const view = viewOf(header);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  header[26] = page.segments.length;
  const out = concat([header, page.segments, page.data]);
  viewOf(out).setUint32(22, crc(out), true);
  return out;
}

/** Splits packets into pages. */
function paginate(packets: Uint8Array[]): Page[] {
  const segments: number[] = [];
  for (const { length } of packets) {
    for (let i = 0; i < Math.floor(length / 255); i++) segments.push(255);
    segments.push(length % 255);
  }
  const data = concat(packets);
  const pages: Page[] = [];
  let at = 0;
  for (let i = 0; i < segments.length; i += 255) {
    const table = Uint8Array.from(segments.slice(i, i + 255));
    const size = table.reduce((n, x) => n + x, 0);
    const finished = table.some((x) => x < 255);
    pages.push({
      flags: i > 0 && segments[i - 1] === 255 ? 1 : 0, // continuation of a packet
      granule: new Uint8Array(8).fill(finished ? 0 : 0xff),
      serial: 0,
      segments: table,
      data: data.subarray(at, at + size),
    });
    at += size;
  }
  return pages;
}

const commentOf = ({ opus, headers }: Stream) => headers[0].subarray(opus ? 8 : 7);

export const ogg: Format = {
  id: 'ogg',
  extensions: ['ogg', 'oga', 'opus'],
  mimes: ['audio/ogg', 'application/ogg', 'audio/opus'],
  sniff: (b) => startsWith(b, 'OggS'),
  async inspect(source, ctx) {
    const b = await source.bytes();
    const meta: Metadata = {};
    for (const stream of guard('OGG', () => parse(b))) {
      try {
        Object.assign(meta, await readVorbisComment(ctx, commentOf(stream)));
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        meta.comment = '(unreadable)';
      }
    }
    return meta;
  },
  async clean(source) {
    const b = await source.bytes();
    const out: Uint8Array[] = [];
    guard('OGG', () => parse(b)).forEach(({ opus, first, headers, audio }, serial) => {
      const comment = opus
        ? concat([fromLatin1('OpusTags'), new Uint8Array(8)])
        : concat([fromLatin1('\x03vorbis'), new Uint8Array(8), Uint8Array.of(1)]);
      // The first header has to be alone on its page
      const pages = [first, ...paginate([comment, ...headers.slice(1)]), ...audio];
      pages.forEach((page, sequence) => out.push(writePage(page, serial + 1, sequence)));
    });
    return concat(out);
  },
};
