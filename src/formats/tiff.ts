import { concat, describeBinary, guard, viewOf } from '../binary';
import { CleaningError, InvalidFileError } from '../errors';
import { describeIfd, describeSubIfds, type Ifd, type IfdEntry, readIfd, tiffEndianness, TIFF_TAGS } from '../exif';
import { inspectIcc, sanitizeIcc } from '../icc';
import type { Format, Metadata } from '../types';
import { readXmp } from '../xml';
import { cleanJpeg, readIptc } from './jpeg';

const STRIP_OFFSETS = 273;
const STRIP_SIZES = 279;
const TILE_OFFSETS = 324;
const TILE_SIZES = 325;
const JPEG_TABLES = 347;
const ICC = 34675;

// What's needed to decode and display an image.
const KEEP = new Set([
  254, 255, 256, 257, 258, 259, 262, 263, 266, STRIP_OFFSETS, 274, 277, 278, STRIP_SIZES, 280, 281, 282, 283, 284,
  290, 291, 292, 293, 296, 301, 317, 318, 319, 320, 321, 322, 323, TILE_OFFSETS, TILE_SIZES, 332, 334, 336, 338, 339,
  340, 341, JPEG_TABLES, 529, 530, 531, 532, ICC,
]);

interface Tiff {
  le: boolean;
  ifds: Ifd[];
}

function parse(b: Uint8Array): Tiff {
  const endianness = tiffEndianness(b);
  if (!endianness) throw new InvalidFileError('Not a TIFF file');
  const le = endianness === 'le';
  const ifds: Ifd[] = [];
  const seen = new Set<number>();
  for (let at = viewOf(b).getUint32(4, le); at; at = ifds[ifds.length - 1].next) {
    if (seen.has(at)) throw new InvalidFileError('Corrupted TIFF file: loop between pages');
    seen.add(at);
    ifds.push(readIfd(b, at, le));
  }
  if (!ifds.length) throw new InvalidFileError('TIFF file without an image');
  return { le, ifds };
}

const isThumbnail = (ifd: Ifd) => ((ifd.entries.get(254)?.values[0] ?? 0) & 1) === 1;

function cleanTiff(b: Uint8Array): Uint8Array {
  const { le, ifds } = parse(b);
  const parts: Uint8Array[] = [];
  let position = 0;
  const append = (data: Uint8Array): number => {
    if (position % 2) {
      parts.push(new Uint8Array(1));
      position++;
    }
    const at = position;
    parts.push(data);
    position += data.length;
    return at;
  };
  const pack = (values: number[], size: 2 | 4): Uint8Array => {
    const out = new Uint8Array(values.length * size);
    const view = viewOf(out);
    values.forEach((v, i) => (size === 2 ? view.setUint16(i * 2, v, le) : view.setUint32(i * 4, v, le)));
    return out;
  };

  const header = new Uint8Array(8);
  header.set(b.subarray(0, 4));
  append(header);
  let pointer = { target: header, at: 4 }; // where to write the offset of the next page

  for (const ifd of ifds) {
    if (isThumbnail(ifd)) continue;
    const { entries } = ifd;
    const compression = entries.get(259)?.values[0] ?? 1;
    if (compression === 6) throw new CleaningError('Old-style JPEG compression in TIFF files is not supported');
    const tiled = entries.has(TILE_OFFSETS);
    const offsets = entries.get(tiled ? TILE_OFFSETS : STRIP_OFFSETS)?.values;
    let sizes = entries.get(tiled ? TILE_SIZES : STRIP_SIZES)?.values;
    if (!offsets) throw new InvalidFileError('TIFF page without an image');
    if (!sizes && offsets.length === 1 && compression === 1) {
      const [width, height] = [256, 257].map((t) => entries.get(t)?.values[0] ?? 0);
      const bits = entries.get(258)?.values ?? [1];
      const samples = entries.get(277)?.values[0] ?? 1;
      sizes = [Math.ceil((width * samples * bits[0]) / 8) * height];
    }
    if (sizes?.length !== offsets.length) throw new InvalidFileError('Corrupted TIFF file: invalid strips');

    const written = offsets.map((offset, i) => {
      if (offset + sizes[i] > b.length) throw new RangeError('Strip out of bounds');
      let data = b.subarray(offset, offset + sizes[i]);
      if (compression === 7) data = cleanJpeg(data, { orientation: false });
      return { at: append(data), size: data.length };
    });

    const kept: IfdEntry[] = [];
    const replace = (tag: number, values: number[]) =>
      kept.push({ tag, type: 4, count: values.length, data: pack(values, 4), values });
    for (const entry of [...entries.values()].sort((x, y) => x.tag - y.tag)) {
      if (!KEEP.has(entry.tag)) continue;
      if ([STRIP_OFFSETS, STRIP_SIZES, TILE_OFFSETS, TILE_SIZES].includes(entry.tag)) continue;
      if (entry.tag === ICC || entry.tag === JPEG_TABLES) {
        const data = entry.tag === ICC
          ? sanitizeIcc(entry.data)
          : cleanJpeg(entry.data, { orientation: false, tablesOnly: true });
        if (data) kept.push({ ...entry, type: 7, count: data.length, data });
      } else kept.push(entry);
    }
    replace(tiled ? TILE_OFFSETS : STRIP_OFFSETS, written.map((w) => w.at));
    replace(tiled ? TILE_SIZES : STRIP_SIZES, written.map((w) => w.size));
    kept.sort((x, y) => x.tag - y.tag);

    const values = kept.map((e) => (e.data.length > 4 ? append(e.data) : 0));
    const table = new Uint8Array(2 + kept.length * 12 + 4);
    const view = viewOf(table);
    view.setUint16(0, kept.length, le);
    kept.forEach((entry, i) => {
      const at = 2 + i * 12;
      view.setUint16(at, entry.tag, le);
      view.setUint16(at + 2, entry.type, le);
      view.setUint32(at + 4, entry.count, le);
      if (entry.data.length > 4) view.setUint32(at + 8, values[i], le);
      else table.set(entry.data, at + 8);
    });
    viewOf(pointer.target).setUint32(pointer.at, append(table), le);
    pointer = { target: table, at: table.length - 4 };
  }
  if (parts.length === 1) throw new InvalidFileError('TIFF file without an image');
  return concat(parts);
}

function inspectTiff(b: Uint8Array): Metadata {
  const { le, ifds } = parse(b);
  const meta: Metadata = {};
  for (const ifd of ifds) {
    if (isThumbnail(ifd)) {
      meta.ThumbnailImage = '(embedded thumbnail)';
      continue;
    }
    Object.assign(meta, describeIfd(ifd, TIFF_TAGS, new Set([...KEEP, 700, 33723, 34665, 34853])));
    Object.assign(meta, describeSubIfds(b, ifd, le));
    const [xmp, iptc, icc] = [700, 33723, ICC].map((t) => ifd.entries.get(t)?.data);
    if (xmp) Object.assign(meta, readXmp(xmp));
    if (iptc) Object.assign(meta, { IPTC: describeBinary(iptc) }, readIptc(iptc));
    if (icc) Object.assign(meta, inspectIcc(icc));
  }
  return meta;
}

export const tiff: Format = {
  id: 'tiff',
  extensions: ['tif', 'tiff'],
  mimes: ['image/tiff'],
  sniff: (b) => tiffEndianness(b) !== undefined,
  async inspect(source) {
    const b = await source.bytes();
    return guard('TIFF', () => inspectTiff(b));
  },
  async clean(source) {
    const b = await source.bytes();
    return guard('TIFF', () => cleanTiff(b));
  },
};
