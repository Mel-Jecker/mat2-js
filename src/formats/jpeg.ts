import { concat, decodeText, describeBinary, fromLatin1, guard, latin1, startsWith, u16be, viewOf } from '../binary';
import { InvalidFileError } from '../errors';
import { orientationExif, readExif } from '../exif';
import { inspectIcc, sanitizeIcc } from '../icc';
import type { Format, Metadata } from '../types';
import { readXmp } from '../xml';

const EXIF = 'Exif\0';
const XMP = 'http://ns.adobe.com/xap/1.0/\0';
const ICC = 'ICC_PROFILE\0';
const PHOTOSHOP = 'Photoshop 3.0\0';

interface Segment {
  marker: number;
  payload: Uint8Array;
  /** Entropy-coded data, only after a start of scan. */
  scan?: Uint8Array;
}

interface Jpeg {
  segments: Segment[];
  trailing: number;
}

/** @param tablesOnly accept streams without an image, like the shared tables of TIFF files. */
function parse(b: Uint8Array, tablesOnly = false): Jpeg {
  if (!startsWith(b, '\xff\xd8')) throw new InvalidFileError('Not a JPEG file');
  const view = viewOf(b);
  const segments: Segment[] = [];
  let at = 2;
  let ended = false;
  while (at < b.length && !ended) {
    if (b[at] !== 0xff) throw new InvalidFileError('Corrupted JPEG file');
    while (b[at] === 0xff) at++; // markers can be preceded by any number of 0xff
    const marker = b[at++];
    if (marker === 0xd9) {
      ended = true;
    } else {
      const length = view.getUint16(at);
      if (length < 2 || at + length > b.length) throw new RangeError('Segment out of bounds');
      const segment: Segment = { marker, payload: b.subarray(at + 2, at + length) };
      at += length;
      if (marker === 0xda) {
        const start = at;
        for (;;) {
          at = b.indexOf(0xff, at);
          if (at === -1 || at + 1 >= b.length) {
            at = b.length;
            break;
          }
          const next = b[at + 1];
          if (next === 0xff) at++;
          else if (next === 0 || (next >= 0xd0 && next <= 0xd7)) at += 2;
          else break;
        }
        segment.scan = b.subarray(start, at);
      }
      segments.push(segment);
    }
  }
  if (!tablesOnly && !(segments.some((s) => s.scan) && segments.some((s) => isFrame(s.marker)))) {
    throw new InvalidFileError('JPEG file without an image');
  }
  return { segments, trailing: b.length - at };
}

const isFrame = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
// Frames, Huffman and quantization tables, scans, restart interval, …
const isDecoding = (m: number) => (m >= 0xc0 && m <= 0xcf && m !== 0xc8) || (m >= 0xda && m <= 0xdf);

function iccProfile(segments: Segment[]): Uint8Array | undefined {
  const chunks = segments
    .filter((s) => s.marker === 0xe2 && startsWith(s.payload, ICC))
    .sort((x, y) => x.payload[ICC.length] - y.payload[ICC.length]);
  return chunks.length ? concat(chunks.map((s) => s.payload.subarray(ICC.length + 2))) : undefined;
}

function writeSegment(marker: number, ...payload: Uint8Array[]): Uint8Array {
  const body = concat(payload);
  return concat([Uint8Array.of(0xff, marker), u16be(body.length + 2), body]);
}

export interface JpegOptions {
  /** Whether to keep the orientation, true by default. */
  orientation?: boolean;
  tablesOnly?: boolean;
}

export function cleanJpeg(b: Uint8Array, { orientation = true, tablesOnly = false }: JpegOptions = {}): Uint8Array {
  const { segments } = guard('JPEG', () => parse(b, tablesOnly));
  const out: Uint8Array[] = [Uint8Array.of(0xff, 0xd8)];

  const jfif = segments.find((s) => s.marker === 0xe0 && startsWith(s.payload, 'JFIF\0') && s.payload.length >= 14);
  // Everything but the thumbnail
  if (jfif) out.push(writeSegment(0xe0, jfif.payload.subarray(0, 12), new Uint8Array(2)));

  const exif = segments.find((s) => s.marker === 0xe1 && startsWith(s.payload, EXIF));
  if (exif && orientation) {
    const value = readExif(exif.payload.subarray(6)).orientation;
    if (value !== 1) out.push(writeSegment(0xe1, fromLatin1(`${EXIF}\0`), orientationExif(value)));
  }

  // The Adobe segment tells how colours are encoded.
  const adobe = segments.find((s) => s.marker === 0xee && startsWith(s.payload, 'Adobe') && s.payload.length >= 12);
  if (adobe) out.push(writeSegment(0xee, fromLatin1('Adobe\0d\0\0\0\0'), adobe.payload.subarray(11, 12)));

  const profile = iccProfile(segments);
  const icc = profile && sanitizeIcc(profile);
  if (icc) {
    const size = 65000;
    const count = Math.ceil(icc.length / size);
    for (let i = 0; i < count; i++) {
      out.push(writeSegment(0xe2, fromLatin1(ICC), Uint8Array.of(i + 1, count), icc.subarray(i * size, (i + 1) * size)));
    }
  }

  for (const { marker, payload, scan } of segments) {
    if (!isDecoding(marker)) continue;
    out.push(writeSegment(marker, payload));
    if (scan) out.push(scan);
  }
  out.push(Uint8Array.of(0xff, 0xd9));
  return concat(out);
}

const IPTC_FIELDS: Record<number, string> = {
  5: 'ObjectName', 15: 'Category', 25: 'Keywords', 40: 'SpecialInstructions', 55: 'DateCreated', 60: 'TimeCreated',
  80: 'By-line', 85: 'By-lineTitle', 90: 'City', 95: 'Province-State', 101: 'Country', 103: 'TransmissionReference',
  105: 'Headline', 110: 'Credit', 115: 'Source', 116: 'CopyrightNotice', 118: 'Contact', 120: 'Caption-Abstract',
  122: 'Writer-Editor',
};

export function readIptc(b: Uint8Array): Metadata {
  const meta: Metadata = {};
  for (let at = 0; at + 5 <= b.length && b[at] === 0x1c;) {
    const size = (b[at + 3] << 8) | b[at + 4];
    const name = b[at + 1] === 2 ? IPTC_FIELDS[b[at + 2]] : undefined;
    if (name) {
      const value = decodeText(b.subarray(at + 5, at + 5 + size));
      meta[name] = meta[name] ? `${meta[name]}, ${value}` : value;
    }
    at += 5 + size;
  }
  return meta;
}

function readPhotoshop(b: Uint8Array): Metadata {
  const meta: Metadata = { Photoshop: describeBinary(b) };
  const view = viewOf(b);
  for (let at = 0; at + 12 <= b.length && startsWith(b, '8BIM', at);) {
    const id = view.getUint16(at + 4);
    const nameSize = (b[at + 6] + 2) & ~1;
    const size = view.getUint32(at + 6 + nameSize);
    const start = at + 10 + nameSize;
    if (id === 0x0404) Object.assign(meta, readIptc(b.subarray(start, start + size)));
    at = start + ((size + 1) & ~1);
  }
  return meta;
}

export function inspectJpeg(b: Uint8Array): Metadata {
  const { segments, trailing } = guard('JPEG', () => parse(b));
  const meta: Metadata = {};
  for (const { marker, payload } of segments) {
    if (isDecoding(marker)) continue;
    if (marker === 0xfe) meta.Comment = decodeText(payload);
    else if (marker === 0xe0 && startsWith(payload, 'JFIF\0')) {
      if (payload.length > 14) meta.JFIFThumbnail = describeBinary(payload.subarray(14));
    } else if (marker === 0xe1 && startsWith(payload, EXIF)) {
      Object.assign(meta, readExif(payload.subarray(6)).metadata);
    } else if (marker === 0xe1 && startsWith(payload, XMP)) {
      Object.assign(meta, readXmp(payload.subarray(XMP.length)));
    } else if (marker === 0xed && startsWith(payload, PHOTOSHOP)) {
      try {
        Object.assign(meta, readPhotoshop(payload.subarray(PHOTOSHOP.length)));
      } catch {
        meta.Photoshop = '(unreadable)';
      }
    } else if (marker === 0xee && startsWith(payload, 'Adobe')) {
      // Kept, since it's required to decode the image.
    } else if (marker === 0xe2 && startsWith(payload, ICC)) {
      // Handled below, since it can span over several segments.
    } else {
      const id = /^[\w .:/-]{3,}/.exec(latin1(payload, 0, 40))?.[0].trim();
      meta[`APP${marker - 0xe0}${id ? `:${id}` : ''}`] = describeBinary(payload);
    }
  }
  const icc = iccProfile(segments);
  if (icc) Object.assign(meta, inspectIcc(icc));
  if (trailing) meta.TrailingData = `${trailing} bytes`;
  return meta;
}

export const jpeg: Format = {
  id: 'jpeg',
  extensions: ['jpg', 'jpeg', 'jpe', 'jfif'],
  mimes: ['image/jpeg'],
  sniff: (b) => startsWith(b, '\xff\xd8\xff'),
  inspect: async (source) => inspectJpeg(await source.bytes()),
  clean: async (source) => cleanJpeg(await source.bytes()),
};
