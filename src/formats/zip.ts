import { deflateSync } from 'fflate';
import { checkDuplicates, checkName, cleanMembers, decompress, inspectMembers, type Member, takeStored } from '../archive';
import { concat, crc32, decodeText, describeBinary, guard, startsWith, utf8, viewOf } from '../binary';
import { CleaningError, InvalidFileError } from '../errors';
import type { Context, Format, Metadata, Source } from '../types';

export const isZip = (b: Uint8Array): boolean => startsWith(b, 'PK\x03\x04') || startsWith(b, 'PK\x05\x06');

export interface Zip {
  members: Member[];
  metadata: Metadata;
}

const SYSTEMS: Record<number, string> = { 0: 'Windows', 7: 'Macintosh', 10: 'Windows', 19: 'macOS' };

export async function readZip(source: Source, ctx: Context): Promise<Zip> {
  const b = await source.bytes();
  if (!isZip(b)) throw new InvalidFileError('Not a ZIP archive');
  return guard('ZIP', () => parse(b, ctx));
}

function parse(b: Uint8Array, ctx: Context): Zip {
  const view = viewOf(b);
  let end = b.length - 22;
  while (end >= 0 && !(startsWith(b, 'PK\x05\x06', end) && end + 22 + view.getUint16(end + 20, true) <= b.length)) end--;
  if (end < 0) throw new InvalidFileError('Truncated ZIP archive');
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff) throw new CleaningError('ZIP64 archives are not supported');

  const metadata: Metadata = {};
  const comment = b.subarray(end + 22, end + 22 + view.getUint16(end + 20, true));
  if (comment.length) metadata['(archive comment)'] = decodeText(comment);

  const members: Member[] = [];
  for (let i = 0; i < count; i++) {
    if (!startsWith(b, 'PK\x01\x02', at)) throw new InvalidFileError('Corrupted ZIP archive');
    const system = b[at + 5];
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const time = view.getUint16(at + 12, true);
    const date = view.getUint16(at + 14, true);
    const crc = view.getUint32(at + 16, true);
    const packed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const [nameSize, extraSize, commentSize] = [28, 30, 32].map((o) => view.getUint16(at + o, true));
    const local = view.getUint32(at + 42, true);
    const nameEnd = at + 46 + nameSize;
    const name = decodeText(b.subarray(at + 46, nameEnd));
    const extra = b.subarray(nameEnd, nameEnd + extraSize);
    const note = b.subarray(nameEnd + extraSize, nameEnd + extraSize + commentSize);
    at = nameEnd + extraSize + commentSize;

    checkName(name);
    if (name.endsWith('/')) continue; // empty folders aren't kept
    if (flags & 1) throw new CleaningError(`Encrypted archives are not supported: ${name}`);
    if (packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) {
      throw new CleaningError('ZIP64 archives are not supported');
    }
    if (!startsWith(b, 'PK\x03\x04', local)) throw new InvalidFileError('Corrupted ZIP archive');
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + packed > b.length) throw new RangeError('Truncated member');
    const raw = b.subarray(start, start + packed);
    let data: Uint8Array;
    if (method === 0) data = takeStored(ctx, raw);
    else if (method === 8) data = size ? decompress(ctx, raw, 'deflate') : new Uint8Array();
    else throw new CleaningError(`Unsupported compression method for ${name}`);
    if (data.length !== size || crc32(data) !== crc) throw new InvalidFileError(`Corrupted ZIP archive: ${name}`);

    const meta: Metadata = {};
    if (system !== 3) meta.create_system = SYSTEMS[system] ?? 'Weird';
    if (note.length) meta.comment = decodeText(note);
    if (extra.length) meta.extra = describeBinary(extra);
    if ((date !== 0x21 && date !== 0) || time) {
      const two = (n: number) => String(n).padStart(2, '0');
      meta.date_time = `${1980 + (date >> 9)}-${two((date >> 5) & 15)}-${two(date & 31)} `
        + `${two(time >> 11)}:${two((time >> 5) & 63)}:${two((time & 31) * 2)}`;
    }
    members.push({ name, data, metadata: meta });
  }
  checkDuplicates(members.map((m) => m.name));
  return { members, metadata };
}

/** @param first file that must be the first one, and uncompressed */
export function writeZip(members: Member[], first?: string): Uint8Array {
  const ordered = first
    ? [...members.filter((m) => m.name === first), ...members.filter((m) => m.name !== first)]
    : members;
  const files: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const { name, data } of ordered) {
    const nameBytes = utf8(name);
    const stored = name === first || data.length === 0;
    const packed = stored ? data : deflateSync(data);
    // Shared between the local and the central header
    const common = new Uint8Array(26);
    const view = viewOf(common);
    view.setUint16(0, 20, true); // version needed to extract
    view.setUint16(2, nameBytes.length === name.length ? 0 : 0x800, true); // UTF-8
    view.setUint16(4, stored ? 0 : 8, true);
    view.setUint16(8, 0x21, true); // 1980-01-01, the earliest possible date
    view.setUint32(10, crc32(data), true);
    view.setUint32(14, packed.length, true);
    view.setUint32(18, data.length, true);
    view.setUint16(22, nameBytes.length, true);
    files.push(Uint8Array.of(0x50, 0x4b, 3, 4), common, nameBytes, packed);

    const tail = new Uint8Array(14);
    viewOf(tail).setUint32(6, (0o100644 << 16) >>> 0, true);
    viewOf(tail).setUint32(10, offset, true);
    directory.push(Uint8Array.of(0x50, 0x4b, 1, 2, 20, 3), common, tail, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const central = concat(directory);
  const end = new Uint8Array(22);
  end.set([0x50, 0x4b, 5, 6]);
  const view = viewOf(end);
  view.setUint16(8, ordered.length, true);
  view.setUint16(10, ordered.length, true);
  view.setUint32(12, central.length, true);
  view.setUint32(16, offset, true);
  if (offset + central.length > 0xfffffffe || ordered.length > 0xfffe) {
    throw new CleaningError('The cleaned archive is too large');
  }
  return concat([...files, central, end]);
}

export const zip: Format = {
  id: 'zip',
  extensions: ['zip'],
  mimes: ['application/zip', 'application/x-zip-compressed'],
  sniff: isZip,
  async inspect(source, ctx) {
    const { members, metadata } = await readZip(source, ctx);
    return { ...metadata, ...(await inspectMembers(ctx, members)) };
  },
  async clean(source, ctx) {
    const { members } = await readZip(source, ctx);
    return writeZip(await cleanMembers(ctx, members));
  },
};
