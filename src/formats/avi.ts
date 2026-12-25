import { concat, decodeText, describeBinary, latin1, startsWith, trimNul, viewOf } from '../binary';
import { InvalidFileError } from '../errors';
import { asPart, checkAborted } from '../nested';
import type { Context, Format, Metadata, Source } from '../types';

const HEADER_KEEP = new Set(['avih', 'strh', 'strf', 'indx', 'vprp', 'dmlh']);
const HEADER_LISTS = new Set(['hdrl', 'strl', 'odml']);
const FRAME = /^(\d\d(db|dc|wb|tx|pc|iv|sb)|ix\d\d)$/;
const NAMES: Record<string, string> = {
  ISFT: 'Software', INAM: 'Title', IART: 'Artist', ICMT: 'Comment', ICRD: 'DateCreated', ICOP: 'Copyright',
  IENG: 'Engineer', IGNR: 'Genre', IKEY: 'Keywords', IPRD: 'Product', ISBJ: 'Subject', ISRC: 'Source', ITCH: 'Technician',
};

/** Reads a file bit by bit, since movies can be huge. */
class Reader {
  private start = 0;
  private buffer = new Uint8Array();
  constructor(private readonly blob: Blob) {}

  async read(at: number, size: number): Promise<Uint8Array> {
    if (at < this.start || at + size > this.start + this.buffer.length) {
      this.start = at;
      const end = at + Math.max(size, 1 << 20);
      this.buffer = new Uint8Array(await this.blob.slice(at, end).arrayBuffer());
      if (this.buffer.length < size) throw new InvalidFileError('Truncated AVI file');
    }
    return this.buffer.subarray(at - this.start, at - this.start + size);
  }
}

/** A part of the file to blank. */
interface Hole {
  /** Offset of the header of the chunk */
  at: number;
  size: number;
}

/**
 * AVI files are full of absolute offsets, so instead of removing chunks,
 * they're replaced with empty padding.
 */
async function scan(source: Source, ctx: Context): Promise<{ holes: Hole[]; end: number; metadata: Metadata }> {
  const { blob } = source;
  const reader = new Reader(blob);
  const holes: Hole[] = [];
  const metadata: Metadata = {};
  let hasFrames = false;

  const blank = async (id: string, at: number, size: number) => {
    // No need to load huge chunks only to describe them
    const data = await reader.read(at + 8, Math.min(size, 1 << 16));
    if (data.some(Boolean) || id !== 'JUNK') {
      holes.push({ at, size });
      if (id === 'LIST') {
        for (let i = 4; i + 8 <= data.length;) {
          const key = latin1(data, i, i + 4);
          const length = viewOf(data).getUint32(i + 4, true);
          metadata[NAMES[key] ?? key] = trimNul(decodeText(data.subarray(i + 8, i + 8 + length)));
          i += 8 + length + (length & 1);
        }
      } else if (id === 'IDIT') metadata.DateTimeOriginal = trimNul(decodeText(data));
      else if (id === 'strn') metadata.StreamName = trimNul(decodeText(data));
      else {
        const text = trimNul(latin1(data));
        metadata[id] = /^[\x20-\x7e]{4,}$/.test(text) ? text : describeBinary({ length: size });
      }
    }
  };

  const walk = async (at: number, end: number, parent: string): Promise<void> => {
    let count = 0;
    while (at + 8 <= end) {
      if (count++ % 1000 === 0) checkAborted(ctx);
      const header = await reader.read(at, Math.min(12, end - at));
      const id = latin1(header, 0, 4);
      const size = viewOf(header).getUint32(4, true);
      const next = at + 8 + size + (size & 1);
      if (at + 8 + size > end) throw new InvalidFileError('Truncated AVI file');
      if (id === 'LIST') {
        const type = latin1(header, 8, 12);
        if (HEADER_LISTS.has(type) || (parent === 'RIFF' && type === 'movi') || (parent === 'movi' && type === 'rec ')) {
          await walk(at + 12, at + 8 + size, type === 'rec ' ? 'movi' : type);
        } else await blank(id, at, size);
      } else if (parent === 'movi') {
        if (FRAME.test(id)) hasFrames = true;
        else await blank(id, at, size);
      } else if (!(parent === 'RIFF' ? id === 'idx1' : HEADER_KEEP.has(id))) {
        await blank(id, at, size);
      }
      at = next;
    }
  };

  let at = 0;
  while (at + 12 <= blob.size) {
    const header = await reader.read(at, 12);
    const type = latin1(header, 8, 12);
    if (!startsWith(header, 'RIFF') || type !== (at ? 'AVIX' : 'AVI ')) {
      if (!at) throw new InvalidFileError('Not an AVI file');
      break;
    }
    const size = viewOf(header).getUint32(4, true);
    const end = at + 8 + size;
    if (end > blob.size) throw new InvalidFileError('Truncated AVI file');
    await walk(at + 12, end, 'RIFF');
    at = Math.min(end + (size & 1), blob.size);
  }
  if (!hasFrames) throw new InvalidFileError('AVI file without any frame');
  if (at < blob.size) metadata.TrailingData = `${blob.size - at} bytes`;
  return { holes, end: at, metadata };
}

export const avi: Format = {
  id: 'avi',
  extensions: ['avi'],
  mimes: ['video/x-msvideo', 'video/avi', 'video/msvideo'],
  sniff: (b) => startsWith(b, 'RIFF') && startsWith(b, 'AVI ', 8),
  inspect: async (source, ctx) => (await scan(source, ctx)).metadata,
  async clean(source, ctx) {
    const { holes, end } = await scan(source, ctx);
    const out: Blob[] = [];
    let last = 0;
    for (const { at, size } of holes) {
      out.push(source.blob.slice(last, at));
      const header = concat([Uint8Array.of(0x4a, 0x55, 0x4e, 0x4b), new Uint8Array(4)]); // JUNK
      viewOf(header).setUint32(4, size, true);
      out.push(new Blob([asPart(header), new Uint8Array(size)]));
      last = at + 8 + size;
    }
    out.push(source.blob.slice(last, end));
    return out;
  },
};
