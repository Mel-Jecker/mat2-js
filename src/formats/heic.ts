import { concat, decodeText, describeBinary, fromLatin1, guard, indexOf, latin1, startsWith, trimNul, u16be, u32be, viewOf } from '../binary';
import { box, find, readBoxes, type Box } from '../boxes';
import { CleaningError, InvalidFileError } from '../errors';
import { readExif } from '../exif';
import { inspectIcc, sanitizeIcc } from '../icc';
import type { Context, Format, Metadata } from '../types';
import { readXmp } from '../xml';

const BRANDS = ['heic', 'heix', 'heim', 'heis', 'mif1', 'mif2', 'msf1', 'hevc', 'hevx'];
const CODED = 'hvc1';
// Images made out of other ones: tiles, layers, or a transformation
const DERIVED = new Set(['grid', 'iovl', 'iden']);
const PROPERTIES = new Set([
  'hvcC', 'ispe', 'pixi', 'colr', 'irot', 'imir', 'clap', 'pasp', 'rloc', 'auxC', 'clli', 'mdcv', 'cclv',
]);
const PROPERTY_NAMES: Record<string, string> = {
  udes: 'UserDescription', altt: 'AccessibilityText', crtt: 'CreationTime', mdft: 'ModificationTime',
  cmin: 'CameraIntrinsics', cmex: 'CameraExtrinsics', itai: 'TimestampTAI',
};
const ALPHA = new Set(['urn:mpeg:hevc:2015:auxid:1', 'urn:mpeg:mpegB:cicp:systems:auxiliary:alpha']);
/** A supplemental NAL unit, with a payload of type 165 */
const ALPHA_INFO = 'N\x01\xa5';
const VIDEOS = new Set(['moov', 'mpvd']);

interface Extent {
  at: number;
  size: number;
}

interface Item {
  id: number;
  type: string;
  hidden: boolean;
  isProtected: boolean;
  /** Name, and MIME type for some of them */
  text: string;
  properties: { index: number; essential: boolean }[];
  /** Whether the data are in the `idat` box, instead of being anywhere in the file. */
  inside: boolean;
  /** Undefined if they're stored in an unsupported way. */
  extents?: Extent[];
}

interface Reference {
  type: string;
  from: number;
  to: number[];
}

interface Heic {
  bytes: Uint8Array;
  boxes: Box[];
  meta: Box[];
  trailing: number;
  primary: number;
  items: Map<number, Item>;
  properties: Box[];
  references: Reference[];
  idat: Uint8Array;
}

/** Sequentially reads big-endian integers. */
class Reader {
  private readonly view: DataView;
  constructor(b: Uint8Array, public at = 0) {
    this.view = viewOf(b);
  }

  int(size: number): number {
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + this.view.getUint8(this.at++);
    return value;
  }
}

function brandsOf(ftyp: Uint8Array): string[] {
  const brands = [latin1(ftyp, 0, 4)];
  for (let at = 8; at + 4 <= ftyp.length; at += 4) brands.push(latin1(ftyp, at, at + 4));
  return brands;
}

function need(boxes: Box[], type: string): Uint8Array {
  const data = find(boxes, type);
  if (!data) throw new InvalidFileError(`Corrupted HEIC file: missing ${type}`);
  return data;
}

function readItems(iinf: Uint8Array): Map<number, Item> {
  const items = new Map<number, Item>();
  for (const { type, data } of readBoxes(iinf, iinf[0] ? 8 : 6)) {
    if (type !== 'infe') continue;
    const wide = data[0] === 3;
    const reader = new Reader(data, 4);
    const id = reader.int(wide ? 4 : 2);
    const isProtected = reader.int(2) !== 0;
    const known = data[0] === 2 || wide;
    if (known) reader.at += 4;
    items.set(id, {
      id, isProtected, inside: false, properties: [],
      type: known ? latin1(data, reader.at - 4, reader.at) : '(unknown)',
      hidden: (data[3] & 1) === 1,
      text: decodeText(data.subarray(reader.at)).split('\0').filter(Boolean).join(' '),
    });
  }
  return items;
}

function readLocations(iloc: Uint8Array, items: Map<number, Item>): void {
  const version = iloc[0];
  const reader = new Reader(iloc, 4);
  const sizes = reader.int(2);
  const [offsetSize, lengthSize, baseSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15];
  const indexSize = version ? sizes & 15 : 0;
  const count = reader.int(version === 2 ? 4 : 2);
  for (let i = 0; i < count; i++) {
    const item = items.get(reader.int(version === 2 ? 4 : 2));
    const method = version ? reader.int(2) & 15 : 0;
    const external = reader.int(2) !== 0;
    const base = reader.int(baseSize);
    const extents: Extent[] = [];
    for (let left = reader.int(2); left > 0; left--) {
      reader.at += indexSize;
      extents.push({ at: base + reader.int(offsetSize), size: reader.int(lengthSize) });
    }
    if (!item) continue;
    item.inside = method === 1;
    if (method <= 1 && !external) item.extents = extents;
  }
}

function readAssociations(ipma: Uint8Array, items: Map<number, Item>): void {
  const reader = new Reader(ipma, 4);
  const size = ipma[3] & 1 ? 2 : 1;
  for (let left = reader.int(4); left > 0; left--) {
    const item = items.get(reader.int(ipma[0] ? 4 : 2));
    for (let n = reader.int(1); n > 0; n--) {
      const value = reader.int(size);
      const flag = size === 2 ? 0x8000 : 0x80;
      if (value % flag) item?.properties.push({ index: value % flag, essential: value >= flag });
    }
  }
}

function readReferences(iref: Uint8Array): Reference[] {
  const size = iref[0] ? 4 : 2;
  return readBoxes(iref, 4).map(({ type, data }) => {
    const reader = new Reader(data);
    const from = reader.int(size);
    const to: number[] = [];
    for (let left = reader.int(2); left > 0; left--) to.push(reader.int(size));
    return { type, from, to };
  });
}

function parse(b: Uint8Array): Heic {
  if (!startsWith(b, 'ftyp', 4)) throw new InvalidFileError('Not a HEIC file');
  const boxes = readBoxes(b, 0, true);
  if (!brandsOf(need(boxes, 'ftyp')).some((x) => BRANDS.includes(x))) throw new InvalidFileError('Not a HEIC file');
  const last = boxes[boxes.length - 1].data;
  const end = last.byteOffset + last.length - b.byteOffset;
  // A last box without a size spans until the end of the file
  const trailing = startsWith(b, '\0\0\0\0mdat', end) ? 0 : b.length - end;

  if (!find(boxes, 'meta') && find(boxes, 'moov')) throw new CleaningError("Sequences of HEIC images aren't supported");
  const meta = readBoxes(need(boxes, 'meta'), 4);
  const items = readItems(need(meta, 'iinf'));
  readLocations(need(meta, 'iloc'), items);
  const iprp = readBoxes(need(meta, 'iprp'));
  for (const { type, data } of iprp) if (type === 'ipma') readAssociations(data, items);
  const properties = readBoxes(need(iprp, 'ipco'));
  for (const item of items.values()) {
    if (item.properties.some((p) => p.index > properties.length)) throw new RangeError('Missing property');
  }
  const pitm = need(meta, 'pitm');
  const primary = new Reader(pitm, 4).int(pitm[0] ? 4 : 2);
  if (!items.has(primary)) throw new InvalidFileError('HEIC file without an image');
  const iref = find(meta, 'iref');
  return {
    bytes: b, boxes, meta, trailing, primary, items, properties,
    references: iref ? readReferences(iref) : [],
    idat: find(meta, 'idat') ?? new Uint8Array(),
  };
}

const extentsKey = (item: Item) => `${item.inside}:${item.extents?.map((e) => `${e.at}+${e.size}`).join()}`;

function readData({ bytes, idat }: Heic, item: Item): Uint8Array {
  if (item.isProtected) throw new CleaningError('Encrypted HEIC files are not supported');
  if (!item.extents) throw new CleaningError('HEIC files referencing other files are not supported');
  const source = item.inside ? idat : bytes;
  let total = 0;
  const parts = item.extents.map(({ at, size }) => {
    const end = size ? at + size : source.length;
    total += end - at;
    // Extents can overlap, so a tiny file could otherwise use all of the memory
    if (at > end || end > source.length || total > source.length) throw new RangeError('Extent out of bounds');
    return source.subarray(at, end);
  });
  return parts.length === 1 ? parts[0] : concat(parts);
}

const isImage = ({ type }: Item) => type === CODED || DERIVED.has(type);

const propertiesOf = (file: Heic, item: Item, type: string) =>
  item.properties.map((p) => file.properties[p.index - 1]).filter((p) => p.type === type).map((p) => p.data);

/** What an auxiliary image is: transparency, depth, … */
function auxiliaryType(file: Heic, item: Item): string {
  const auxC = propertiesOf(file, item, 'auxC')[0];
  return auxC ? trimNul(latin1(auxC, 4)) : '';
}

/** The images to keep: the visible ones, with what they're made of, and their transparency. */
function selectImages(file: Heic): Set<number> {
  const { items, references, primary } = file;
  const secondary = new Set<number>();
  for (const { type, from, to } of references) {
    if (type === 'thmb' || type === 'auxl') secondary.add(from);
    else if (type === 'dimg') to.forEach((id) => secondary.add(id));
  }
  const queue = [primary, ...[...items.values()].filter((x) => isImage(x) && !x.hidden && !secondary.has(x.id)).map((x) => x.id)];
  const kept = new Set<number>();
  const parts = new Map<number, number[]>();
  const link = (id: number, part: number) => {
    if (!parts.has(id)) parts.set(id, []);
    parts.get(id)!.push(part);
  };
  for (const { type, from, to } of references) {
    const item = items.get(from);
    if (type === 'dimg') to.forEach((id) => link(from, id));
    else if (type === 'auxl' && item && ALPHA.has(auxiliaryType(file, item))) to.forEach((id) => link(id, from));
  }
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (kept.has(id)) continue;
    const item = items.get(id);
    if (!item) throw new InvalidFileError('Corrupted HEIC file: missing image');
    if (!isImage(item)) throw new CleaningError(`HEIC files containing images of type "${item.type}" are not supported`);
    kept.add(id);
    for (const part of parts.get(id) ?? []) queue.push(part);
  }
  return kept;
}

/** Text left by encoders, from a supplemental NAL unit. Undefined for the other ones. */
function userData(nal: Uint8Array): Uint8Array | undefined {
  const kind = (nal[0] >> 1) & 63;
  if (kind !== 39 && kind !== 40) return undefined;
  for (let at = 2; at + 2 < nal.length;) {
    let type = 0;
    let size = 0;
    for (; nal[at] === 255; at++) type += 255;
    type += nal[at++];
    for (; nal[at] === 255; at++) size += 255;
    size += nal[at++];
    if (type === 4 || type === 5) return nal.subarray(at + (type === 5 ? 16 : 0), at + size);
    at += size;
  }
  return undefined;
}

/** Splits a coded image into NAL units, with the size preceding each of them. */
function splitNals(file: Heic, item: Item): Uint8Array[] {
  const data = readData(file, item);
  const hvcC = propertiesOf(file, item, 'hvcC')[0];
  if (!hvcC || hvcC.length < 23) throw new InvalidFileError('Corrupted HEIC file: missing hvcC');
  const prefix = (hvcC[21] & 3) + 1;
  const reader = new Reader(data);
  const nals: Uint8Array[] = [];
  while (reader.at < data.length) {
    const start = reader.at;
    const end = reader.int(prefix) + reader.at;
    if (end > data.length) throw new RangeError('NAL unit out of bounds');
    nals.push(data.subarray(start, end));
    reader.at = end;
  }
  return nals.map((n) => n.subarray(prefix)).some(userData) ? nals.filter((n) => !userData(n.subarray(prefix))) : [data];
}

/** The configuration of the decoder can contain supplemental NAL units too. */
function readConfiguration(hvcC: Uint8Array): { head: Uint8Array; nals: Uint8Array[] }[] {
  const reader = new Reader(hvcC, 22);
  const arrays: { head: Uint8Array; nals: Uint8Array[] }[] = [];
  for (let left = reader.int(1); left > 0; left--) {
    const head = hvcC.subarray(reader.at, ++reader.at);
    const nals: Uint8Array[] = [];
    for (let n = reader.int(2); n > 0; n--) {
      const size = reader.int(2);
      if (reader.at + size > hvcC.length) throw new RangeError('NAL unit out of bounds');
      nals.push(hvcC.subarray(reader.at, (reader.at += size)));
    }
    arrays.push({ head, nals });
  }
  return arrays;
}

/** Returns undefined for properties that should be left out. */
function cleanProperty({ type, data }: Box): Uint8Array | undefined {
  if (!PROPERTIES.has(type)) return undefined;
  if (type === 'auxC') {
    const end = data.indexOf(0, 4) + 1;
    if (!end) throw new RangeError('Unterminated string');
    // Tells whether colours are already multiplied by the transparency
    const subtype = data.subarray(end);
    const known = subtype.length <= 32 && indexOf(subtype, ALPHA_INFO) !== -1;
    return box(type, u32be(0), data.subarray(4, end), known ? subtype : new Uint8Array());
  }
  if (type === 'colr' && /^(prof|rICC)$/.test(latin1(data, 0, 4))) {
    const icc = sanitizeIcc(data.subarray(4));
    return icc && box(type, data.subarray(0, 4), icc);
  }
  if (type === 'colr' && !startsWith(data, 'nclx')) return undefined;
  if (type === 'hvcC') {
    const arrays = readConfiguration(data)
      .map(({ head, nals }) => ({ head, nals: nals.filter((n) => !userData(n)) }))
      .filter(({ nals }) => nals.length);
    return box(
      type, data.subarray(0, 22), Uint8Array.of(arrays.length),
      ...arrays.flatMap(({ head, nals }) => [head, u16be(nals.length), ...nals.flatMap((n) => [u16be(n.length), n])]),
    );
  }
  return box(type, data);
}

function cleanHeic(b: Uint8Array, ctx: Context): Uint8Array {
  const file = parse(b);
  const kept = selectImages(file);
  // The order matters: some software show the first image rather than the primary one.
  const items = [...file.items.values()].filter((x) => kept.has(x.id));
  const ids = new Map(items.map((x, i) => [x.id, i + 1]));
  if (items.length > 0xffff) throw new CleaningError('Too many images in the HEIC file');

  if ([...file.items.values()].some((x) => x.type === 'tmap' || /hdrgainmap/.test(auxiliaryType(file, x)))) {
    ctx.warnings.push('The HDR version of the picture was removed, only the standard one is kept');
  }
  if (file.boxes.some((x) => VIDEOS.has(x.type))) ctx.warnings.push('The video embedded in the picture was removed');

  const properties: Uint8Array[] = [];
  const indices = new Map<number, number>();
  const associations = items.map((item) => item.properties.flatMap(({ index, essential }) => {
    if (!indices.has(index)) {
      const { type } = file.properties[index - 1];
      const cleaned = cleanProperty(file.properties[index - 1]);
      if (!cleaned && essential && type !== 'colr') throw new CleaningError(`HEIC files using "${type}" are not supported`);
      indices.set(index, cleaned ? properties.push(cleaned) : 0);
    }
    const target = indices.get(index)!;
    return target ? [target | (essential ? 0x8000 : 0)] : [];
  }));

  // Data can be shared between images, for example for tiles of the same colour
  const written = new Map<string, Extent>();
  const inside: Uint8Array[] = [];
  const outside: Uint8Array[] = [];
  const position = { inside: 0, outside: 0 };
  const locations = items.map((item) => {
    const key = extentsKey(item);
    let extent = written.get(key);
    if (!extent) {
      const parts = item.type === CODED ? splitNals(file, item) : [readData(file, item)];
      const where = item.inside ? 'inside' : 'outside';
      extent = { at: position[where], size: parts.reduce((n, p) => n + p.length, 0) };
      position[where] += extent.size;
      if (position[where] > b.length) throw new RangeError('Overlapping images');
      (item.inside ? inside : outside).push(...parts);
      written.set(key, extent);
    }
    return { ...extent, inside: item.inside };
  });

  const references = file.references.flatMap(({ type, from, to }) => {
    if (!['dimg', 'auxl', 'prem'].includes(type) || !ids.has(from)) return [];
    const targets = to.filter((id) => ids.has(id)).map((id) => u16be(ids.get(id)!));
    return targets.length ? [box(type, u16be(ids.get(from)!), u16be(targets.length), ...targets)] : [];
  });

  const brands = brandsOf(need(file.boxes, 'ftyp'));
  const brand = brands.find((x) => /^hei[cxms]$/.test(x)) ?? 'mif1';
  const compatible = [...new Set(['mif1', ...brands.filter((x) => x === 'miaf'), brand])];
  const ftyp = box('ftyp', fromLatin1(brand), u32be(0), fromLatin1(compatible.join('')));

  const version = inside.length ? 1 : 0;
  const writeMeta = (start: number) => box(
    'meta',
    u32be(0),
    box('hdlr', u32be(0), u32be(0), fromLatin1('pict'), new Uint8Array(13)),
    box('pitm', u32be(0), u16be(ids.get(file.primary)!)),
    box('iinf', u32be(0), u16be(items.length), ...items.map((item, i) => box(
      'infe', Uint8Array.of(2, 0, 0, item.hidden ? 1 : 0), u16be(i + 1), u16be(0), fromLatin1(`${item.type}\0`),
    ))),
    ...(references.length ? [box('iref', u32be(0), ...references)] : []),
    box(
      'iprp',
      box('ipco', ...properties),
      box('ipma', u32be(1), u32be(items.length), ...associations.map((list, i) => concat([
        u16be(i + 1), Uint8Array.of(list.length), ...list.map(u16be),
      ]))),
    ),
    ...(inside.length ? [box('idat', ...inside)] : []),
    box('iloc', Uint8Array.of(version, 0, 0, 0), u16be(0x4400), u16be(items.length), ...locations.map((x, i) => concat([
      u16be(i + 1), ...(version ? [u16be(x.inside ? 1 : 0)] : []), u16be(0), u16be(1),
      u32be(x.inside ? x.at : start + x.at), u32be(x.size),
    ]))),
  );
  const start = ftyp.length + writeMeta(0).length + 8;
  return concat([ftyp, writeMeta(start), box('mdat', ...outside)]);
}

function describeItem(file: Heic, item: Item): Metadata {
  try {
    const data = readData(file, item);
    if (item.type === 'Exif') return readExif(data.subarray(4 + viewOf(data).getUint32(0))).metadata;
    if (item.type === 'mime' && item.text.includes('application/rdf+xml')) return readXmp(data);
    return { [item.text ? `${item.type}:${item.text}` : item.type]: describeBinary(data) };
  } catch {
    return { [item.type]: '(unreadable)' };
  }
}

function inspectHeic(b: Uint8Array): Metadata {
  const file = parse(b);
  const meta: Metadata = {};
  const auxiliary = new Set<string>();
  const thumbnails = new Set(file.references.filter((r) => r.type === 'thmb').map((r) => r.from));
  for (const item of file.items.values()) {
    const aux = auxiliaryType(file, item);
    if (aux && !ALPHA.has(aux)) auxiliary.add(aux);
    if (!isImage(item)) {
      Object.assign(meta, describeItem(file, item));
      continue;
    }
    if (item.text) meta.ItemName = item.text;
    if (thumbnails.has(item.id)) meta.ThumbnailImage = '(embedded thumbnail)';
    if (item.type !== CODED || !item.extents || item.isProtected) continue;
    const data = readData(file, item);
    const prefix = ((propertiesOf(file, item, 'hvcC')[0]?.[21] ?? 3) & 3) + 1;
    const reader = new Reader(data);
    while (reader.at + prefix < data.length) {
      const size = reader.int(prefix);
      const text = userData(data.subarray(reader.at, reader.at + size));
      if (text) meta.Encoder = trimNul(decodeText(text)) || describeBinary(text);
      reader.at += size;
    }
  }
  if (auxiliary.size) meta.AuxiliaryImages = [...auxiliary];
  for (const { type, data } of file.properties) {
    if (type === 'colr' && /^(prof|rICC)$/.test(latin1(data, 0, 4))) Object.assign(meta, inspectIcc(data.subarray(4)));
    else if (type === 'hvcC') {
      const text = readConfiguration(data).flatMap((x) => x.nals).map(userData).find(Boolean);
      if (text) meta.Encoder = trimNul(decodeText(text)) || describeBinary(text);
    } else if (type === 'udes' || type === 'altt') {
      meta[PROPERTY_NAMES[type]] = decodeText(data.subarray(4)).split('\0').filter(Boolean).join(' ');
    } else if (!PROPERTIES.has(type)) meta[PROPERTY_NAMES[type] ?? type] = describeBinary(data);
  }
  const handler = trimNul(decodeText(need(file.meta, 'hdlr').subarray(24)));
  if (handler) meta.HandlerDescription = handler;
  for (const { type, data } of file.boxes) {
    if (!['ftyp', 'meta', 'mdat'].includes(type)) meta[VIDEOS.has(type) ? 'EmbeddedVideo' : type] = describeBinary(data);
  }
  if (file.trailing) meta.TrailingData = `${file.trailing} bytes`;
  return meta;
}

export const heic: Format = {
  id: 'heic',
  extensions: ['heic', 'heif', 'hif'],
  mimes: ['image/heic', 'image/heif'],
  sniff: (b) => {
    if (!startsWith(b, 'ftyp', 4) || b.length < 16) return false;
    return brandsOf(b.subarray(8, Math.min(viewOf(b).getUint32(0), b.length))).some((x) => BRANDS.includes(x));
  },
  inspect: async (source) => {
    const b = await source.bytes();
    return guard('HEIC', () => inspectHeic(b));
  },
  clean: async (source, ctx) => {
    const b = await source.bytes();
    return guard('HEIC', () => cleanHeic(b, ctx));
  },
};
