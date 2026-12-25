import { concat, decodeText, describeBinary, fromLatin1, guard, latin1, startsWith, trimNul, u32be, viewOf } from '../binary';
import { CleaningError, InvalidFileError } from '../errors';
import { inspectIcc, sanitizeIcc } from '../icc';
import { checkAborted } from '../nested';
import type { Context, Format, Metadata, Source } from '../types';
import { add, readXmp } from '../xml';

interface Box {
  type: string;
  /** Content, without its header */
  data: Uint8Array;
}

interface TopBox {
  type: string;
  at: number;
  header: number;
  size: number;
}

const TRACK_KINDS = new Set(['vide', 'soun', 'sbtl', 'subt', 'text', 'clcp']);
const STBL_KEEP = new Set(['stts', 'ctts', 'cslg', 'stss', 'stsz', 'stz2', 'sdtp', 'sbgp', 'sgpd', 'subs', 'stps']);
const MINF_KEEP = new Set(['vmhd', 'smhd', 'sthd', 'nmhd', 'gmhd']);
const VISUAL_KEEP = new Set([
  'avcC', 'hvcC', 'lhvC', 'vvcC', 'vpcC', 'av1C', 'dvcC', 'dvvC', 'dvwC', 'hvcE', 'esds', 'd263', 'pasp', 'clap', 'fiel',
  'btrt', 'mdcv', 'clli', 'SmDm', 'CoLL', 'gama', 'glbl', 'SMI ', 'colr',
]);
const AUDIO_KEEP = new Set([
  'esds', 'wave', 'chan', 'chnl', 'dac3', 'dec3', 'dac4', 'dOps', 'dfLa', 'alac', 'btrt', 'srat', 'pcmC', 'mhaC', 'dapa',
]);

function box(type: string, ...data: Uint8Array[]): Uint8Array {
  const body = concat(data);
  return concat([u32be(body.length + 8), fromLatin1(type), body]);
}

function readBoxes(b: Uint8Array, at = 0, tolerant = false): Box[] {
  const view = viewOf(b);
  const boxes: Box[] = [];
  while (at + 8 <= b.length) {
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      if (tolerant) break; // QuickTime likes to use zeros as a terminator
      size = b.length - at;
    }
    if (size < header || at + size > b.length) {
      if (tolerant) break;
      throw new RangeError('Box out of bounds');
    }
    boxes.push({ type: latin1(b, at + 4, at + 8), data: b.subarray(at + header, at + size) });
    at += size;
  }
  return boxes;
}

const find = (boxes: Box[], type: string) => boxes.find((x) => x.type === type)?.data;

function need(boxes: Box[], type: string): Uint8Array {
  const data = find(boxes, type);
  if (!data) throw new InvalidFileError(`Corrupted video: missing ${type}`);
  return data;
}

async function topBoxes(blob: Blob): Promise<TopBox[]> {
  const boxes: TopBox[] = [];
  for (let at = 0; at + 8 <= blob.size;) {
    const head = new Uint8Array(await blob.slice(at, at + 16).arrayBuffer());
    const view = viewOf(head);
    const type = latin1(head, 4, 8);
    let size = view.getUint32(0);
    let header = 8;
    if (size === 1 && head.length === 16) {
      size = Number(view.getBigUint64(8));
      header = 16;
    } else if (size === 0) size = blob.size - at;
    if (size < header || at + size > blob.size) {
      if (boxes.some((x) => x.type === 'moov') && boxes.some((x) => x.type === 'mdat')) {
        boxes.push({ type: '(trailing data)', at, header: 0, size: blob.size - at });
        break;
      }
      throw new InvalidFileError('Truncated or corrupted video');
    }
    boxes.push({ type, at, header, size });
    at += size;
  }
  return boxes;
}

const readBox = async (blob: Blob, { at, header, size }: TopBox) =>
  new Uint8Array(await blob.slice(at + header, at + size).arrayBuffer());

/** Zeroes the creation and modification dates of the mvhd, tkhd and mdhd boxes. */
function zeroDates(data: Uint8Array): Uint8Array {
  const out = data.slice();
  out.fill(0, 4, data[0] === 1 ? 20 : 12);
  return out;
}

interface Range {
  at: number;
  size: number;
}

interface Track {
  id: number;
  kind: string;
  handler: string;
  boxes: Box[];
  mdia: Box[];
  minf: Box[];
  stbl: Box[];
  chunks: Range[];
}

function sampleSizes(stbl: Box[]): (index: number) => number {
  const stsz = find(stbl, 'stsz');
  if (stsz) {
    const view = viewOf(stsz);
    const fixed = view.getUint32(4);
    return fixed ? () => fixed : (i) => view.getUint32(12 + i * 4);
  }
  const stz2 = need(stbl, 'stz2');
  const view = viewOf(stz2);
  const bits = stz2[7];
  if (bits === 16) return (i) => view.getUint16(12 + i * 2);
  if (bits === 8) return (i) => stz2[12 + i];
  return (i) => (i % 2 ? stz2[12 + (i >> 1)] & 15 : stz2[12 + (i >> 1)] >> 4);
}

/**
 * Size of a sample for old QuickTime sound tracks, for which `stsz` is
 * meaningless: samples are grouped in fixed size packets.
 */
function legacySound(stsd: Uint8Array): { samples: number; bytes: number } | undefined {
  if (stsd.length < 8 + 52) return undefined;
  const view = viewOf(stsd);
  const version = view.getUint16(8 + 16);
  if (version === 1) {
    const samples = view.getUint32(8 + 36);
    const bytes = view.getUint32(8 + 44);
    return samples && bytes ? { samples, bytes } : undefined;
  }
  return undefined;
}

function readChunks(stbl: Box[], kind: string): Range[] {
  const wide = find(stbl, 'co64');
  const table = wide ?? need(stbl, 'stco');
  const view = viewOf(table);
  const count = view.getUint32(4);
  if (!count) return [];
  const stsc = need(stbl, 'stsc');
  const map = viewOf(stsc);
  const entries = map.getUint32(4);
  const size = sampleSizes(stbl);
  const stsz = find(stbl, 'stsz');
  const fixed = stsz ? viewOf(stsz).getUint32(4) : 0;
  const legacy = kind === 'soun' && fixed === 1 ? legacySound(need(stbl, 'stsd')) : undefined;
  const chunks: Range[] = [];
  let sample = 0;
  for (let i = 0, entry = 0; i < count; i++) {
    while (entry + 1 < entries && map.getUint32(8 + (entry + 1) * 12) <= i + 1) entry++;
    const samples = map.getUint32(8 + entry * 12 + 4);
    let total = 0;
    if (legacy) total = Math.ceil(samples / legacy.samples) * legacy.bytes;
    else if (fixed) total = samples * fixed;
    else for (let j = 0; j < samples; j++) total += size(sample + j);
    sample += samples;
    chunks.push({ at: wide ? Number(view.getBigUint64(8 + i * 8)) : view.getUint32(8 + i * 4), size: total });
  }
  return chunks;
}

function readTrack(data: Uint8Array): Track {
  const boxes = readBoxes(data);
  const tkhd = need(boxes, 'tkhd');
  const mdia = readBoxes(need(boxes, 'mdia'));
  const hdlr = need(mdia, 'hdlr');
  const minf = readBoxes(need(mdia, 'minf'));
  const stbl = readBoxes(need(minf, 'stbl'));
  const kind = latin1(hdlr, 8, 12);
  return {
    id: viewOf(tkhd).getUint32(tkhd[0] === 1 ? 20 : 12),
    kind,
    handler: handlerName(hdlr),
    boxes, mdia, minf, stbl,
    chunks: TRACK_KINDS.has(kind) ? readChunks(stbl, kind) : [],
  };
}

/** Either a C string, or a Pascal one for QuickTime. */
function handlerName(hdlr: Uint8Array): string {
  const name = hdlr.subarray(24);
  return trimNul(decodeText(name.length && name[0] === name.length - 1 ? name.subarray(1) : name));
}

/** Chapters are stored as tracks, that are referenced by the main ones. */
function chapterIds(tracks: Track[]): Set<number> {
  const ids = new Set<number>();
  for (const { boxes } of tracks) {
    for (const { type, data } of readBoxes(find(boxes, 'tref') ?? new Uint8Array(), 0, true)) {
      if (type !== 'chap') continue;
      for (let i = 0; i + 4 <= data.length; i += 4) ids.add(viewOf(data).getUint32(i));
    }
  }
  return ids;
}

/** Where the nested boxes start in a sample entry, header excluded. */
function entryHeaderSize(kind: string, data: Uint8Array): number {
  if (kind === 'vide') return 78;
  const version = viewOf(data).getUint16(8);
  return version === 1 ? 44 : version === 2 ? 64 : 28;
}

function cleanSampleEntry(kind: string, { type, data }: Box): Uint8Array {
  if (/^(encv|enca|enct|drm[a-z])$/.test(type)) throw new CleaningError('Encrypted videos are not supported');
  const out = data.slice();
  out.fill(0, 0, 6);
  viewOf(out).setUint16(6, 1); // we're only writing a single data reference
  if (kind !== 'vide' && kind !== 'soun') return box(type, out);

  const size = entryHeaderSize(kind, data);
  if (data.length < size) throw new RangeError('Truncated sample entry');
  out.fill(0, kind === 'vide' ? 8 : 10, 16); // version, revision and vendor
  if (kind === 'vide') out.fill(0, 42, 74); // name of the encoder
  const keep = kind === 'vide' ? VISUAL_KEEP : AUDIO_KEEP;
  const nested: Uint8Array[] = [];
  for (const child of readBoxes(data, size, true)) {
    if (child.type === 'sinf') throw new CleaningError('Encrypted videos are not supported');
    if (!keep.has(child.type)) continue;
    if (child.type === 'colr' && /^(prof|rICC)$/.test(latin1(child.data, 0, 4))) {
      const icc = sanitizeIcc(child.data.subarray(4));
      if (icc) nested.push(box('colr', child.data.subarray(0, 4), icc));
    } else nested.push(box(child.type, child.data));
  }
  return box(type, out.subarray(0, size), ...nested);
}

function writeTrack(track: Track, offsets: number[], wide: boolean): Uint8Array {
  const { kind } = track;
  const stsd = need(track.stbl, 'stsd');
  const entries = readBoxes(stsd, 8).map((e) => cleanSampleEntry(kind, e));

  const dref = find(readBoxes(find(track.minf, 'dinf') ?? new Uint8Array()), 'dref');
  // Alias to files on the disk of the author
  if (dref && readBoxes(dref, 8).some((r) => !(r.data[3] & 1))) throw new CleaningError('Videos referencing other files are not supported');
  const dinf = box('dinf', box('dref', u32be(0), u32be(1), box('url ', u32be(1))));

  const table = new Uint8Array(8 + offsets.length * (wide ? 8 : 4));
  const view = viewOf(table);
  view.setUint32(4, offsets.length);
  offsets.forEach((o, i) => (wide ? view.setBigUint64(8 + i * 8, BigInt(o)) : view.setUint32(8 + i * 4, o)));

  const copy = (boxes: Box[], keep: Set<string>) => boxes.filter((x) => keep.has(x.type)).map((x) => box(x.type, x.data));
  const stsc = need(track.stbl, 'stsc');
  const stbl = box(
    'stbl',
    box('stsd', stsd.subarray(0, 4), u32be(entries.length), ...entries),
    ...copy(track.stbl, STBL_KEEP),
    box('stsc', stsc),
    box(wide ? 'co64' : 'stco', table),
  );

  const mdhd = zeroDates(need(track.mdia, 'mdhd'));
  viewOf(mdhd).setUint16(mdhd[0] === 1 ? 32 : 20, 0x55c4); // "und"
  const mdia = box(
    'mdia',
    box('mdhd', mdhd),
    box('hdlr', u32be(0), new Uint8Array(4), fromLatin1(kind), new Uint8Array(13)),
    box('minf', ...copy(track.minf, MINF_KEEP), dinf, stbl),
  );
  return box('trak', box('tkhd', zeroDates(need(track.boxes, 'tkhd'))), ...copy(track.boxes, new Set(['edts'])), mdia);
}

interface Movie {
  boxes: TopBox[];
  ftyp?: Uint8Array;
  moov: Box[];
  tracks: Track[];
  kept: Track[];
}

async function load(source: Source): Promise<Movie> {
  const { blob } = source;
  const boxes = await topBoxes(blob);
  const top = boxes.find((x) => x.type === 'moov');
  if (!top) throw new InvalidFileError('Not a video, or a corrupted one');
  const moovData = await readBox(blob, top);
  const type = boxes.find((x) => x.type === 'ftyp');
  const ftyp = type && (await readBox(blob, type));
  return guard('MP4', () => {
    const moov = readBoxes(moovData, 0, true);
    if (find(moov, 'cmov')) throw new CleaningError('Compressed QuickTime headers are not supported');
    need(moov, 'mvhd');
    const tracks = moov.filter((x) => x.type === 'trak').map((x) => readTrack(x.data));
    const chapters = chapterIds(tracks);
    const kept = tracks.filter((t) => TRACK_KINDS.has(t.kind) && !chapters.has(t.id));
    if (!kept.length) throw new InvalidFileError('Video without any track');
    return { boxes, ftyp, moov, tracks, kept };
  });
}

/** Defaults values for the samples of a fragment */
interface Defaults {
  size: number;
}

/** Rebuilds a fragment, with only the data of the tracks that we're keeping. */
function writeFragment(
  source: Source, moof: Box[], moofAt: number, ids: Set<number>, defaults: Map<number, Defaults>,
): (Uint8Array | Blob)[] {
  const trafs: { head: Uint8Array[]; runs: { data: Uint8Array; range: Range }[] }[] = [];
  let previousEnd: number | undefined;
  for (const { type, data } of moof) {
    if (type !== 'traf') continue;
    const boxes = readBoxes(data);
    const tfhd = need(boxes, 'tfhd');
    const view = viewOf(tfhd);
    const flags = view.getUint32(0) & 0xffffff;
    const id = view.getUint32(4);
    let at = 8;
    let base: number | undefined;
    if (flags & 1) {
      base = Number(view.getBigUint64(at));
      at += 8;
    } else if (flags & 0x20000 || previousEnd === undefined) base = moofAt;
    const rest = tfhd.subarray(at);
    if (flags & 2) at += 4;
    if (flags & 8) at += 4;
    const fallback = flags & 0x10 ? view.getUint32(at) : defaults.get(id)?.size ?? 0;

    let position = base ?? previousEnd!;
    const runs: { data: Uint8Array; range: Range }[] = [];
    for (const { type: name, data: trun } of boxes) {
      if (name === 'senc' || name === 'saiz') throw new CleaningError('Encrypted videos are not supported');
      if (name !== 'trun') continue;
      const run = viewOf(trun);
      const options = run.getUint32(0) & 0xffffff;
      const count = run.getUint32(4);
      let offset = 8;
      if (options & 1) {
        position = (base ?? previousEnd!) + run.getInt32(offset);
        offset += 4;
      }
      const start = offset;
      if (options & 4) offset += 4;
      let size = 0;
      if (options & 0x200) {
        const stride = [0x100, 0x200, 0x400, 0x800].filter((f) => options & f).length * 4;
        const skip = options & 0x100 ? 4 : 0;
        for (let i = 0; i < count; i++) size += run.getUint32(offset + i * stride + skip);
      } else size = count * fallback;
      // Always with an explicit offset, that is filled later
      const head = trun.slice(0, 8);
      viewOf(head).setUint32(0, ((trun[0] << 24) | options | 1) >>> 0);
      runs.push({ data: concat([head, new Uint8Array(4), trun.subarray(start)]), range: { at: position, size } });
      position += size;
    }
    previousEnd = position;
    if (!ids.has(id)) continue;
    const tfhdFlags = (flags & ~1) | 0x20000;
    trafs.push({
      head: [
        box('tfhd', u32be(tfhdFlags), u32be(id), rest),
        ...boxes.filter((x) => ['tfdt', 'sdtp', 'sbgp', 'sgpd', 'subs'].includes(x.type)).map((x) => box(x.type, x.data)),
      ],
      runs,
    });
  }
  if (!trafs.length) return [];
  const mfhd = box('mfhd', need(moof, 'mfhd'));
  const build = () => box('moof', mfhd, ...trafs.map((t) => box('traf', ...t.head, ...t.runs.map((r) => box('trun', r.data)))));
  let offset = build().length + 8;
  const media: Blob[] = [];
  for (const { data, range } of trafs.flatMap((t) => t.runs)) {
    if (range.at < 0 || range.at + range.size > source.blob.size) throw new RangeError('Samples out of bounds');
    viewOf(data).setInt32(8, offset);
    offset += range.size;
    media.push(source.blob.slice(range.at, range.at + range.size));
  }
  const size = media.reduce((n, m) => n + m.size, 0);
  return [build(), concat([u32be(size + 8), fromLatin1('mdat')]), ...media];
}

async function clean(source: Source, ctx: Context): Promise<(Uint8Array | Blob)[]> {
  const { blob } = source;
  const movie = await load(source);
  const { moov, kept, tracks, boxes } = movie;
  for (const track of tracks) {
    if (!kept.includes(track)) ctx.warnings.push(`Removed a track that isn't audio, video or subtitles (${track.kind})`);
  }

  const out: (Uint8Array | Blob)[] = [];
  if (movie.ftyp) {
    const ftyp = movie.ftyp.slice();
    ftyp.fill(0, 4, 8); // the minor version can be used to identify the producer
    out.push(box('ftyp', ftyp));
  }

  const mvex = find(moov, 'mvex');
  const defaults = new Map<number, Defaults>();
  const extra: Uint8Array[] = [];
  const ids = new Set(kept.map((t) => t.id));

  // Chunks are written in their original order, to keep the tracks interleaved.
  const order = kept
    .flatMap((track) => track.chunks.map((range, index) => ({ track, range, index })))
    .sort((a, b) => a.range.at - b.range.at);
  const total = order.reduce((n, c) => n + c.range.size, 0);
  const wide = total > 0xf0000000;
  const mdatHeader = wide ? 16 : 8;

  const relative = new Map(kept.map((t) => [t, new Array<number>(t.chunks.length).fill(0)]));
  const merged: Range[] = [];
  let position = 0;
  for (const { track, range, index } of order) {
    if (range.at + range.size > blob.size) throw new InvalidFileError('Truncated video');
    relative.get(track)![index] = position;
    position += range.size;
    const last = merged[merged.length - 1];
    if (last && last.at + last.size === range.at) last.size += range.size;
    else merged.push({ ...range });
  }

  const header = guard('MP4', () => {
    if (mvex) {
      const children = readBoxes(mvex).filter((x) => {
        if (x.type === 'mehd') return true;
        if (x.type !== 'trex') return false;
        const id = viewOf(x.data).getUint32(4);
        defaults.set(id, { size: viewOf(x.data).getUint32(16) });
        return ids.has(id);
      });
      extra.push(box('mvex', ...children.map((x) => box(x.type, x.data))));
    }
    const mvhd = zeroDates(need(moov, 'mvhd'));
    const build = (base: number) =>
      box(
        'moov',
        box('mvhd', mvhd),
        ...kept.map((t) => writeTrack(t, relative.get(t)!.map((o) => o + base), wide)),
        ...extra,
        ...writeGapless(moov),
      );
    const before = out.reduce((n, p) => n + (p as Uint8Array).length, 0);
    return build(before + build(0).length + mdatHeader);
  });
  out.push(header);

  if (total) {
    const size = new Uint8Array(mdatHeader);
    size.set(fromLatin1('mdat'), 4);
    if (wide) {
      viewOf(size).setUint32(0, 1);
      viewOf(size).setBigUint64(8, BigInt(total + 16));
    } else viewOf(size).setUint32(0, total + 8);
    out.push(size, ...merged.map((r) => blob.slice(r.at, r.at + r.size)));
  }

  for (const top of boxes) {
    if (top.type !== 'moof') continue;
    checkAborted(ctx);
    const data = await readBox(blob, top);
    out.push(...guard('MP4', () => writeFragment(source, readBoxes(data), top.at, ids, defaults)));
  }
  return out;
}

const isoDate = (seconds: number) => new Date((seconds - 2082844800) * 1000).toISOString();

function readDates(data: Uint8Array, prefix: string, meta: Metadata): void {
  const view = viewOf(data);
  const wide = data[0] === 1;
  const [created, modified] = wide
    ? [Number(view.getBigUint64(4)), Number(view.getBigUint64(12))]
    : [view.getUint32(4), view.getUint32(8)];
  if (created) meta[`${prefix}CreateDate`] = isoDate(created);
  if (modified) meta[`${prefix}ModifyDate`] = isoDate(modified);
}

const TAG_NAMES: Record<string, string> = {
  '\xa9xyz': 'GPSCoordinates', '\xa9mak': 'Make', '\xa9mod': 'Model', '\xa9swr': 'Software', '\xa9too': 'Encoder',
  '\xa9nam': 'Title', '\xa9ART': 'Artist', '\xa9alb': 'Album', '\xa9cmt': 'Comment', '\xa9day': 'ContentCreateDate',
  '\xa9gen': 'Genre', '\xa9wrt': 'Composer', aART: 'AlbumArtist', cprt: 'Copyright', desc: 'Description', covr: 'CoverArt',
};

function readValue(type: number, data: Uint8Array): string {
  return type === 1 || (type === 0 && !data.some((x) => x < 9)) ? decodeText(data) : describeBinary(data);
}

/** Items of an iTunes list, with the name of the custom ones. */
function readItems(boxes: Box[]): { type: string; name: string; value: Uint8Array }[] {
  return readBoxes(find(boxes, 'ilst') ?? new Uint8Array(), 0, true).flatMap(({ type, data }) => {
    const children = readBoxes(data, 0, true);
    const value = find(children, 'data');
    if (!value) return [];
    const name = type === '----' ? decodeText((find(children, 'name') ?? new Uint8Array(4)).subarray(4)) : '';
    return [{ type, name, value }];
  });
}

// QuickTime doesn't have a version there, contrary to MP4
const readMetaBoxes = (data: Uint8Array) => readBoxes(data, startsWith(data, 'hdlr', 4) ? 0 : 4, true);

const GAPLESS = 'iTunSMPB';

/** The number of samples to skip at both ends, without the unused fields. */
function normalizeGapless(value: Uint8Array): string | undefined {
  const fields = /^\s*[\dA-F]{8} ([\dA-F]{8}) ([\dA-F]{8}) ([\dA-F]{16})\b/i.exec(latin1(value.subarray(8)));
  return fields ? ` 00000000 ${fields[1]} ${fields[2]} ${fields[3]}${' 00000000'.repeat(8)}`.toUpperCase() : undefined;
}

/** Without it, players would add silence at the beginning and at the end of sounds. */
function writeGapless(moov: Box[]): Uint8Array[] {
  const meta = find(readBoxes(find(moov, 'udta') ?? new Uint8Array(), 0, true), 'meta');
  const item = meta && readItems(readMetaBoxes(meta)).find((x) => x.name === GAPLESS);
  const value = item && normalizeGapless(item.value);
  if (!value) return [];
  const custom = box(
    '----',
    box('mean', u32be(0), fromLatin1('com.apple.iTunes')),
    box('name', u32be(0), fromLatin1(GAPLESS)),
    box('data', u32be(1), u32be(0), fromLatin1(value)),
  );
  const hdlr = box('hdlr', u32be(0), u32be(0), fromLatin1('mdir'), new Uint8Array(13));
  return [box('udta', box('meta', u32be(0), hdlr, box('ilst', custom)))];
}

function readMeta(data: Uint8Array, meta: Metadata): void {
  const boxes = readMetaBoxes(data);
  const keys: string[] = [];
  const table = find(boxes, 'keys');
  if (table) for (const { data: key } of readBoxes(table, 8, true)) keys.push(decodeText(key));
  let gapless = false;
  for (const { type, name, value } of readItems(boxes)) {
    if (name === GAPLESS && normalizeGapless(value) === latin1(value.subarray(8))) {
      gapless = true;
      continue;
    }
    const index = viewOf(fromLatin1(type)).getUint32(0);
    add(meta, name || keys[index - 1] || TAG_NAMES[type] || type, readValue(viewOf(value).getUint32(0) & 0xffffff, value.subarray(8)));
  }
  for (const { type, data: content } of boxes) {
    if (type === 'xml ') meta.XML = decodeText(content.subarray(4));
  }
  if (!Object.keys(meta).length && !gapless) meta.meta = describeBinary(data);
}

function readUserData(data: Uint8Array, meta: Metadata): void {
  for (const { type, data: value } of readBoxes(data, 0, true)) {
    if (type === 'meta') {
      const found: Metadata = {};
      readMeta(value, found);
      Object.assign(meta, found);
    } else if (type === 'XMP_') Object.assign(meta, readXmp(value));
    else if (type.startsWith('\xa9') && value.length > 4) add(meta, TAG_NAMES[type] ?? type, decodeText(value.subarray(4)));
    else {
      const text = trimNul(decodeText(value.subarray(value.length > 4 && value[0] === 0 ? 4 : 0)));
      add(meta, TAG_NAMES[type] ?? type, /^[\x20-\x7e]+$/.test(text) ? text : describeBinary(value));
    }
  }
}

const XMP_UUID = '\xbe\x7a\xcf\xcb\x97\xa9\x42\xe8\x9c\x71\x99\x94\x91\xe3\xaf\xac';

function describeMovie({ moov, tracks, kept }: Movie, meta: Metadata): void {
  for (const { type, data } of moov) {
    if (type === 'mvhd') readDates(data, '', meta);
    else if (type === 'udta') readUserData(data, meta);
    else if (type === 'meta') {
      const found: Metadata = {};
      readMeta(data, found);
      Object.assign(meta, found);
    } else if (!['trak', 'mvex', 'iods', 'free', 'skip'].includes(type)) meta[type] = describeBinary(data);
  }
  tracks.forEach((track, i) => {
    const found: Metadata = {};
    if (!kept.includes(track)) found['(content)'] = `not audio, video or subtitles (${track.kind})`;
    readDates(need(track.boxes, 'tkhd'), 'Track', found);
    const mdhd = need(track.mdia, 'mdhd');
    readDates(mdhd, 'Media', found);
    const code = viewOf(mdhd).getUint16(mdhd[0] === 1 ? 32 : 20);
    if (code !== 0x55c4 && code >= 0x400) {
      found.Language = String.fromCharCode(...[10, 5, 0].map((s) => ((code >> s) & 31) + 0x60));
    }
    if (track.handler) found.HandlerDescription = track.handler;
    const udta = find(track.boxes, 'udta');
    if (udta?.length) readUserData(udta, found);
    const trackMeta = find(track.boxes, 'meta');
    if (trackMeta) readMeta(trackMeta, found);
    if (track.kind === 'vide' || track.kind === 'soun') {
      for (const { data } of readBoxes(need(track.stbl, 'stsd'), 8)) {
        if (track.kind === 'vide') {
          const name = trimNul(latin1(data, 43, 43 + Math.min(data[42], 31)));
          if (name) found.CompressorName = name;
        }
        const vendor = trimNul(latin1(data, 12, 16));
        if (vendor) found.VendorID = vendor;
        const colr = readBoxes(data, entryHeaderSize(track.kind, data), true).find((x) => x.type === 'colr')?.data;
        if (colr && /^(prof|rICC)$/.test(latin1(colr, 0, 4))) Object.assign(found, inspectIcc(colr.subarray(4)));
      }
    }
    if (Object.keys(found).length) meta[`Track ${i + 1}`] = found;
  });
}

async function inspect(source: Source): Promise<Metadata> {
  const movie = await load(source);
  const meta: Metadata = {};
  guard('MP4', () => describeMovie(movie, meta));
  for (const top of movie.boxes) {
    if (['ftyp', 'moov', 'mdat', 'moof', 'mfra', 'sidx', 'styp', 'wide'].includes(top.type)) continue;
    if (top.type === '(trailing data)') {
      meta.TrailingData = `${top.size} bytes`;
      continue;
    }
    if (top.size > 1 << 24) {
      meta[top.type] = describeBinary({ length: top.size });
      continue;
    }
    const data = await readBox(source.blob, top);
    if (top.type === 'uuid' && startsWith(data, XMP_UUID)) Object.assign(meta, readXmp(data.subarray(16)));
    else if (top.type === 'meta') readMeta(data, meta);
    else if (top.type === 'udta') readUserData(data, meta);
    else if (data.some(Boolean)) meta[top.type] = describeBinary(data);
  }
  return meta;
}

const NOT_VIDEOS = /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif|avis|crx )$/;

export const mp4: Format = {
  id: 'mp4',
  extensions: ['mp4', 'm4v', 'mov', 'qt', 'm4a', 'm4b'],
  mimes: ['video/mp4', 'video/quicktime', 'audio/mp4', 'audio/x-m4a', 'video/x-m4v'],
  sniff: (b) =>
    /^(ftyp|moov|mdat|wide|free|skip|pnot)$/.test(latin1(b, 4, 8))
    && !(startsWith(b, 'ftyp', 4) && NOT_VIDEOS.test(latin1(b, 8, 12))),
  inspect,
  clean,
};
