import { concat, describeBinary, guard, trimNul, viewOf } from '../binary';
import { CleaningError, InvalidFileError } from '../errors';
import type { Format, Metadata, Source } from '../types';

const HEADER = '75b22630-668e-11cf-a6d9-00aa0062ce6c';
const DATA = '75b22636-668e-11cf-a6d9-00aa0062ce6c';
const SIMPLE_INDEX = '33000890-e5b1-11cf-89f4-00a0c90349cb';
const INDEX = 'd6e229d3-35da-11d1-9034-00a0c90349be';
const MEDIA_INDEX = 'feb103f8-12ad-4c64-840f-2a1d2f7ad48c';
const FILE_PROPERTIES = '8cabdca1-a947-11cf-8ee4-00c00c205365';
const STREAM_PROPERTIES = 'b7dc0791-a9b7-11cf-8ee6-00c00c205365';
const HEADER_EXTENSION = '5fbf03b5-a92e-11cf-8ee3-00c00c205365';
const EXTENDED_STREAM = '14e6a5cb-c672-4332-8399-a96952065b5a';
const CONTENT_DESCRIPTION = '75b22633-668e-11cf-a6d9-00aa0062ce6c';
const EXTENDED_CONTENT = 'd2d0a440-e307-11d2-97f0-00a0c95ea850';
const CODEC_LIST = '86d15240-311d-11d0-a3a4-00a0c90348f6';
const PADDING = '1806d474-cadf-4509-a4ba-9aabcb96aae8';
const AUDIO = 'f8699e40-5b4d-11cf-a8fd-00805f5c442b';
const VIDEO = 'bc19efc0-5b4d-11cf-a8fd-00805f5c442b';

const ENCRYPTION = new Set([
  '2211b3fb-bd23-11d2-b4b7-00a0c955fc6e', '298ae614-2622-4c17-b935-dae07ee9289c', '43058533-6981-49e6-9b74-ad12cb86d58c',
]);
const KEEP = new Set([
  FILE_PROPERTIES, STREAM_PROPERTIES, HEADER_EXTENSION,
  '7bf875ce-468d-11d1-8d82-006097c9a2b2', // stream bitrates
  '75b22635-668e-11cf-a6d9-00aa0062ce6c', // error correction
  'd6e229dc-35da-11d1-9034-00a0c90349be', // bitrate mutual exclusion
]);
const EXTENSION_KEEP = new Set([
  EXTENDED_STREAM,
  '7c4346a9-efe0-4bfc-b229-393ede415c85', // languages
  'a08649cf-4775-4670-8a16-6e35357566cd', // advanced mutual exclusion
  'd1465a40-5a79-4338-b71b-e36b8fd6c249', // group mutual exclusion
  'd4fed15b-88d3-454f-81f0-ed5c45999e24', // stream prioritization
  '26f18b5d-4584-47ec-9f5f-0e651f0452c9', // compatibility
]);
const NAMES: Record<string, string> = {
  'c5f8cbea-5baf-4877-8467-aa8c44fa4cca': 'Metadata',
  '44231c94-9498-49d1-a141-1d134e457054': 'Metadata library',
  'f487cd01-a951-11cf-8ee6-00c00c205365': 'Markers',
  '1efb1a30-0b62-11d0-a39b-00a0c90348f6': 'Script commands',
  '2211b3fa-bd23-11d2-b4b7-00a0c955fc6e': 'Content branding',
  '2211b3fc-bd23-11d2-b4b7-00a0c955fc6e': 'Digital signature',
  '7c4346a9-efe0-4bfc-b229-393ede415c85': 'Languages',
};

interface Obj {
  id: string;
  guid: Uint8Array;
  data: Uint8Array;
}

function readGuid(b: Uint8Array, at: number): string {
  const hex = (...indexes: number[]) => indexes.map((i) => b[at + i].toString(16).padStart(2, '0')).join('');
  return `${hex(3, 2, 1, 0)}-${hex(5, 4)}-${hex(7, 6)}-${hex(8, 9)}-${hex(10, 11, 12, 13, 14, 15)}`;
}

const size64 = (b: Uint8Array, at: number) => Number(viewOf(b).getBigUint64(at, true));

function readObjects(b: Uint8Array, at: number, end: number): Obj[] {
  const objects: Obj[] = [];
  while (at < end) {
    const size = size64(b, at + 16);
    if (size < 24 || at + size > end) throw new RangeError('Object out of bounds');
    objects.push({ id: readGuid(b, at), guid: b.subarray(at, at + 16), data: b.subarray(at + 24, at + size) });
    at += size;
  }
  return objects;
}

function writeObject(guid: Uint8Array, data: Uint8Array): Uint8Array {
  const size = new Uint8Array(8);
  viewOf(size).setBigUint64(0, BigInt(data.length + 24), true);
  return concat([guid, size, data]);
}

interface Asf {
  headerGuid: Uint8Array;
  header: Obj[];
  data: { at: number; size: number };
  indexes: { id: string; at: number; size: number }[];
}

async function parse({ blob }: Source): Promise<Asf> {
  const read = async (at: number, size: number) => new Uint8Array(await blob.slice(at, at + size).arrayBuffer());
  const start = await read(0, 30);
  if (start.length < 30 || readGuid(start, 0) !== HEADER) throw new InvalidFileError('Not a WMV file');
  const headerSize = size64(start, 16);
  if (headerSize > blob.size) throw new InvalidFileError('Truncated WMV file');
  const b = await read(0, headerSize);
  const header = guard('WMV', () => readObjects(b, 30, headerSize));
  let data: Asf['data'] | undefined;
  const indexes: Asf['indexes'] = [];
  for (let at = headerSize; at + 24 <= blob.size;) {
    const head = await read(at, 24);
    const id = readGuid(head, 0);
    let size = size64(head, 16);
    if (id === DATA && size === 0) size = blob.size - at; // live streams
    if (size < 24 || at + size > blob.size) {
      if (data) break; // trailing data
      throw new InvalidFileError('Truncated WMV file');
    }
    if (id === DATA) data = { at, size };
    else indexes.push({ id, at, size });
    at += size;
  }
  if (!data || data.size < 50 || !header.some((o) => o.id === FILE_PROPERTIES)) throw new InvalidFileError('Corrupted WMV file');
  return { headerGuid: b.subarray(0, 16), header, data, indexes };
}

function checkStreams(objects: Obj[]): void {
  for (const { id, data } of objects) {
    if (ENCRYPTION.has(id)) throw new CleaningError('Protected WMV files are not supported');
    if (id === HEADER_EXTENSION) checkStreams(readObjects(data, 22, data.length));
    else if (id === EXTENDED_STREAM) checkStreams(extendedStream(data).nested);
    else if (id === STREAM_PROPERTIES && ![AUDIO, VIDEO].includes(readGuid(data, 0))) {
      throw new CleaningError('WMV files with something else than audio and video are not supported');
    }
  }
}

/** Splits an extended stream properties object: its names are followed by an other object. */
function extendedStream(data: Uint8Array) {
  const view = viewOf(data);
  const nameCount = view.getUint16(60, true);
  const systemCount = view.getUint16(62, true);
  let at = 64;
  const names: string[] = [];
  for (let i = 0; i < nameCount; i++) {
    const size = view.getUint16(at + 2, true);
    names.push(utf16(data.subarray(at + 4, at + 4 + size)));
    at += 4 + size;
  }
  const systems = at;
  for (let i = 0; i < systemCount; i++) at += 22 + view.getUint32(at + 18, true);
  return { names, systems: data.subarray(systems, at), nested: readObjects(data, at, data.length) };
}

const utf16 = (b: Uint8Array) => trimNul(new TextDecoder('utf-16le').decode(b));

function cleanObject({ id, guid, data }: Obj, fileSize: number): Uint8Array {
  if (id === FILE_PROPERTIES) {
    data = data.slice();
    data.fill(0, 0, 16); // identifier
    viewOf(data).setBigUint64(16, BigInt(fileSize), true);
    data.fill(0, 24, 32); // creation date
  } else if (id === HEADER_EXTENSION) {
    const kept = readObjects(data, 22, data.length).filter((o) => EXTENSION_KEEP.has(o.id));
    const body = concat(kept.map((o) => cleanObject(o, fileSize)));
    const head = data.slice(0, 22);
    viewOf(head).setUint32(18, body.length, true);
    data = concat([head, body]);
  } else if (id === EXTENDED_STREAM) {
    const { systems, nested } = extendedStream(data);
    const head = data.slice(0, 64);
    viewOf(head).setUint16(60, 0, true);
    data = concat([head, systems, ...nested.filter((o) => o.id === STREAM_PROPERTIES).map((o) => writeObject(o.guid, o.data))]);
  }
  return writeObject(guid, data);
}

function describe(objects: Obj[], meta: Metadata): void {
  for (const { id, data } of objects) {
    const view = viewOf(data);
    if (id === FILE_PROPERTIES) {
      if (data.subarray(0, 16).some(Boolean)) meta.FileID = readGuid(data, 0);
      const created = Number(view.getBigUint64(24, true) / 10000n); // since 1601
      if (created) meta.CreationDate = new Date(created - 11644473600000).toISOString();
    } else if (id === CONTENT_DESCRIPTION) {
      let at = 10;
      ['Title', 'Author', 'Copyright', 'Description', 'Rating'].forEach((name, i) => {
        const size = view.getUint16(i * 2, true);
        const value = utf16(data.subarray(at, at + size));
        if (value) meta[name] = value;
        at += size;
      });
    } else if (id === EXTENDED_CONTENT) {
      let at = 2;
      for (let i = view.getUint16(0, true); i > 0; i--) {
        const nameSize = view.getUint16(at, true);
        const name = utf16(data.subarray(at + 2, at + 2 + nameSize));
        at += 2 + nameSize;
        const type = view.getUint16(at, true);
        const size = view.getUint16(at + 2, true);
        const value = data.subarray(at + 4, at + 4 + size);
        if (type === 0) meta[name] = utf16(value);
        else if (type === 1) meta[name] = describeBinary(value);
        else meta[name] = size === 8 ? String(view.getBigUint64(at + 4, true)) : size === 4 ? view.getUint32(at + 4, true) : view.getUint16(at + 4, true);
        at += 4 + size;
      }
    } else if (id === CODEC_LIST) {
      let at = 20;
      for (let i = view.getUint32(16, true); i > 0; i--) {
        const kind = view.getUint16(at, true) === 1 ? 'Video' : 'Audio';
        at += 2;
        for (const field of ['Name', 'Description']) {
          const size = view.getUint16(at, true) * 2;
          const value = utf16(data.subarray(at + 2, at + 2 + size));
          if (value) meta[`${kind}Codec${field}`] = value;
          at += 2 + size;
        }
        at += 2 + view.getUint16(at, true);
      }
    } else if (id === HEADER_EXTENSION) {
      const nested = readObjects(data, 22, data.length);
      describe(nested, meta);
      for (const o of nested) {
        if (!EXTENSION_KEEP.has(o.id) && (o.id !== PADDING || o.data.some(Boolean))) meta[NAMES[o.id] ?? o.id] = describeBinary(o.data);
      }
    } else if (id === EXTENDED_STREAM) {
      const { names } = extendedStream(data);
      if (names.length) meta.StreamName = names.join(', ');
    } else if (!KEEP.has(id) && !EXTENSION_KEEP.has(id) && NAMES[id]) {
      meta[NAMES[id]] = describeBinary(data);
    }
  }
}

export const wmv: Format = {
  id: 'wmv',
  extensions: ['wmv', 'wma', 'asf'],
  mimes: ['video/x-ms-wmv', 'audio/x-ms-wma', 'video/x-ms-asf'],
  sniff: (b) => b.length >= 16 && readGuid(b, 0) === HEADER,
  async inspect(source) {
    const { header } = await parse(source);
    const meta: Metadata = {};
    guard('WMV', () => describe(header, meta));
    return meta;
  },
  async clean(source) {
    const { headerGuid, header, data, indexes } = await parse(source);
    return guard('WMV', () => {
      checkStreams(header);
      const kept = header.filter((o) => KEEP.has(o.id));
      // Indexes are relative to the packets, so they stay valid
      const keptIndexes = indexes.filter((o) => [SIMPLE_INDEX, INDEX, MEDIA_INDEX].includes(o.id));
      const build = (fileSize: number) => {
        const body = concat(kept.map((o) => cleanObject(o, fileSize)));
        const head = new Uint8Array(6);
        viewOf(head).setUint32(0, kept.length, true);
        head.set([1, 2], 4);
        return writeObject(headerGuid, concat([head, body]));
      };
      const total = build(0).length + data.size + keptIndexes.reduce((n, o) => n + o.size, 0);
      const out: (Uint8Array | Blob)[] = [build(total)];
      const copy = (at: number, size: number, hasFileId: boolean) => {
        if (!hasFileId) return out.push(source.blob.slice(at, at + size));
        return out.push(source.blob.slice(at, at + 24), new Uint8Array(16), source.blob.slice(at + 40, at + size));
      };
      copy(data.at, data.size, true);
      for (const { id, at, size } of keptIndexes) copy(at, size, id === SIMPLE_INDEX);
      return out;
    });
  },
};
