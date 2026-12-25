import { gzipSync } from 'fflate';
import { checkDuplicates, checkName, cleanMembers, decompress, inspectMembers, type Member, takeStored } from '../archive';
import { concat, decodeText, fromLatin1, guard, isZero, latin1, startsWith, utf8 } from '../binary';
import { CleaningError, InvalidFileError } from '../errors';
import type { Context, Format, Metadata } from '../types';

interface TarMember extends Member {
  mode: number;
  /** Target, for symbolic links */
  link?: string;
}

function octal(b: Uint8Array): number {
  if (b[0] & 0x80) return b.subarray(1).reduce((n, x) => n * 256 + x, 0); // GNU's way to store large numbers
  const text = latin1(b).replace(/[\0 ]+$/, '').trim();
  if (!/^[0-7]*$/.test(text)) throw new InvalidFileError('Corrupted TAR archive');
  return parseInt(text || '0', 8);
}

const cString = (b: Uint8Array) => {
  const end = b.indexOf(0);
  return decodeText(end === -1 ? b : b.subarray(0, end));
};

function checksum(header: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
  return sum;
}

function parsePax(b: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  for (let at = 0; at < b.length;) {
    const space = b.indexOf(0x20, at);
    const size = Number(latin1(b, at, space));
    if (space === -1 || !(size > 0) || at + size > b.length) throw new InvalidFileError('Corrupted TAR archive');
    const record = decodeText(b.subarray(space + 1, at + size - 1));
    const equal = record.indexOf('=');
    records.set(record.slice(0, equal), record.slice(equal + 1));
    at += size;
  }
  return records;
}

const isTar = (b: Uint8Array) => {
  if (b.length < 512 || isZero(b.subarray(0, 512))) return false;
  try {
    return octal(b.subarray(148, 156)) === checksum(b);
  } catch {
    return false;
  }
};

/** TAR archives can contain a lot of dangerous things, so be picky about them. */
function readTar(b: Uint8Array): TarMember[] {
  if (!isTar(b)) throw new InvalidFileError('Not a TAR archive');
  const members: TarMember[] = [];
  const names: string[] = [];
  let shared = new Map<string, string>();
  let pax = new Map<string, string>();
  let longName: string | undefined;
  let longLink: string | undefined;
  for (let at = 0; at + 512 <= b.length;) {
    const h = b.subarray(at, at + 512);
    if (isZero(h)) break;
    if (octal(h.subarray(148, 156)) !== checksum(h)) throw new InvalidFileError('Corrupted TAR archive');
    const type = String.fromCharCode(h[156]);
    const get = (key: string) => pax.get(key) ?? shared.get(key);
    const isHeader = 'xgLK'.includes(type);
    const size = isHeader ? octal(h.subarray(124, 136)) : Number(get('size') ?? octal(h.subarray(124, 136)));
    if (!(size >= 0) || at + 512 + size > b.length) throw new InvalidFileError('Truncated TAR archive');
    const data = b.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;

    if (type === 'x') pax = parsePax(data);
    else if (type === 'g') shared = new Map([...shared, ...parsePax(data)]);
    else if (type === 'L') longName = cString(data);
    else if (type === 'K') longLink = cString(data);
    if (isHeader) continue;

    const prefix = startsWith(h, 'ustar\0', 257) ? cString(h.subarray(345, 500)) : '';
    const name = get('path') ?? longName ?? (prefix ? `${prefix}/` : '') + cString(h.subarray(0, 100));
    const link = get('linkpath') ?? longLink ?? cString(h.subarray(157, 257));
    const mode = octal(h.subarray(100, 108));
    if ([...pax.keys()].some((k) => k.startsWith('GNU.sparse'))) throw new CleaningError(`Sparse files are not supported: ${name}`);
    checkName(name);

    const metadata: Metadata = {};
    const mtime = Number(get('mtime') ?? octal(h.subarray(136, 148)));
    if (mtime) metadata.mtime = new Date(mtime * 1000).toISOString();
    const uid = get('uid') ?? octal(h.subarray(108, 116));
    if (Number(uid)) metadata.uid = String(uid);
    const gid = get('gid') ?? octal(h.subarray(116, 124));
    if (Number(gid)) metadata.gid = String(gid);
    const uname = get('uname') ?? cString(h.subarray(265, 297));
    if (uname) metadata.uname = uname;
    const gname = get('gname') ?? cString(h.subarray(297, 329));
    if (gname) metadata.gname = gname;
    for (const [key, value] of new Map([...shared, ...pax])) {
      if (!['path', 'linkpath', 'size', 'mtime', 'uid', 'gid', 'uname', 'gname'].includes(key)) metadata[key] = value;
    }
    pax = new Map();
    longName = longLink = undefined;

    names.push(name.replace(/\/$/, ''));
    if (type === '5' || name.endsWith('/')) continue; // folders aren't kept
    if (type === '0' || type === '\0' || type === '7') {
      if (mode & 0o6000) throw new InvalidFileError(`The archive contains a setuid or setgid file: ${name}`);
      members.push({ name, data, metadata, mode });
    } else if (type === '2') {
      checkName(link);
      members.push({ name, data: new Uint8Array(), metadata, mode, link });
    } else if (type === '1') {
      throw new InvalidFileError(`The archive contains a hardlink: ${name}`);
    } else {
      throw new InvalidFileError(`The archive contains a non-regular file: ${name}`);
    }
  }
  checkDuplicates(names);
  return members;
}

function writeHeader(name: string, size: number, type: string, mode: number, link = ''): Uint8Array {
  const h = new Uint8Array(512);
  const put = (at: number, value: string) => h.set(fromLatin1(value), at);
  h.set(utf8(name).subarray(0, 100), 0);
  put(100, (mode & 0o777).toString(8).padStart(7, '0'));
  put(108, '0000000');
  put(116, '0000000');
  put(124, size.toString(8).padStart(11, '0'));
  put(136, '00000000000');
  put(156, type);
  h.set(utf8(link).subarray(0, 100), 157);
  put(257, 'ustar\x0000');
  put(148, `${checksum(h).toString(8).padStart(6, '0')}\0 `);
  return h;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bytes = utf8(body).length;
  let size = bytes + 1;
  while (String(size).length + bytes !== size) size++;
  return size + body;
}

function writeTar(members: TarMember[]): Uint8Array {
  const out: Uint8Array[] = [];
  const append = (header: Uint8Array, data: Uint8Array) =>
    out.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512));
  for (const { name, data, mode, link = '' } of members) {
    let pax = '';
    // Non-ASCII names have to be stored in this way too, to be portable.
    const needsPax = (s: string) => utf8(s).length > 100 || utf8(s).length !== s.length;
    if (needsPax(name)) pax += paxRecord('path', name);
    if (needsPax(link)) pax += paxRecord('linkpath', link);
    if (pax) append(writeHeader('pax', utf8(pax).length, 'x', 0o644), utf8(pax));
    append(writeHeader(name, data.length, link ? '2' : '0', mode, link), data);
  }
  out.push(new Uint8Array(1024));
  return concat(out);
}

const cleanTar = async (ctx: Context, data: Uint8Array) => {
  const members = guard('TAR', () => readTar(data));
  const links = members.filter((m) => m.link);
  const files = await cleanMembers(ctx, members.filter((m) => !m.link));
  return writeTar([...files, ...links].sort((a, b) => (a.name < b.name ? -1 : 1)));
};

const inspectTar = (ctx: Context, data: Uint8Array) => inspectMembers(ctx, guard('TAR', () => readTar(data)));

export const tar: Format = {
  id: 'tar',
  extensions: ['tar'],
  mimes: ['application/x-tar'],
  sniff: isTar,
  inspect: async (source, ctx) => inspectTar(ctx, takeStored(ctx, await source.bytes())),
  clean: async (source, ctx) => cleanTar(ctx, takeStored(ctx, await source.bytes())),
};

function inspectGzip(b: Uint8Array): Metadata {
  const meta: Metadata = {};
  const flags = b[3];
  const mtime = b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24);
  if (mtime) meta['(gzip date)'] = new Date((mtime >>> 0) * 1000).toISOString();
  let at = 10;
  if (flags & 4) {
    meta['(gzip extra)'] = '(binary data)';
    at += 2 + (b[at] | (b[at + 1] << 8));
  }
  for (const [flag, key] of [[8, '(gzip name)'], [16, '(gzip comment)']] as const) {
    if (!(flags & flag)) continue;
    meta[key] = cString(b.subarray(at));
    at = b.indexOf(0, at) + 1;
  }
  return meta;
}

export const tarGz: Format = {
  id: 'tar.gz',
  extensions: ['tar.gz', 'tgz'],
  mimes: ['application/gzip', 'application/x-gzip'],
  sniff: (b) => startsWith(b, '\x1f\x8b\x08'),
  async inspect(source, ctx) {
    const b = await source.bytes();
    return { ...inspectGzip(b), ...(await inspectTar(ctx, decompress(ctx, b, 'gzip'))) };
  },
  async clean(source, ctx) {
    return gzipSync(await cleanTar(ctx, decompress(ctx, await source.bytes(), 'gzip')), { mtime: 0 });
  },
};
