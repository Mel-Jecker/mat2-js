import { concat, decodeText, describeBinary, fromLatin1, startsWith, trimNul, u16be, u32be, viewOf } from './binary';
import type { Metadata, MetadataValue } from './types';

export const TIFF_TAGS: Record<number, string> = {
  0x00fe: 'SubfileType', 0x0100: 'ImageWidth', 0x0101: 'ImageHeight', 0x0102: 'BitsPerSample', 0x0103: 'Compression',
  0x0106: 'PhotometricInterpretation', 0x010d: 'DocumentName', 0x010e: 'ImageDescription', 0x010f: 'Make',
  0x0110: 'Model', 0x0111: 'StripOffsets', 0x0112: 'Orientation', 0x0115: 'SamplesPerPixel', 0x0116: 'RowsPerStrip',
  0x0117: 'StripByteCounts', 0x011a: 'XResolution', 0x011b: 'YResolution', 0x011c: 'PlanarConfiguration',
  0x011d: 'PageName', 0x0128: 'ResolutionUnit', 0x0129: 'PageNumber', 0x0131: 'Software', 0x0132: 'ModifyDate',
  0x013b: 'Artist', 0x013c: 'HostComputer', 0x014a: 'SubIFD', 0x0201: 'ThumbnailOffset', 0x0202: 'ThumbnailLength',
  0x0213: 'YCbCrPositioning', 0x02bc: 'XMP', 0x4746: 'Rating', 0x8298: 'Copyright', 0x83bb: 'IPTC',
  0x8649: 'Photoshop', 0x8773: 'ICC_Profile', 0x9c9b: 'XPTitle', 0x9c9c: 'XPComment', 0x9c9d: 'XPAuthor',
  0x9c9e: 'XPKeywords', 0x9c9f: 'XPSubject',
};

const EXIF_TAGS: Record<number, string> = {
  0x829a: 'ExposureTime', 0x829d: 'FNumber', 0x8822: 'ExposureProgram', 0x8827: 'ISO', 0x9000: 'ExifVersion',
  0x9003: 'DateTimeOriginal', 0x9004: 'CreateDate', 0x9010: 'OffsetTime', 0x9011: 'OffsetTimeOriginal',
  0x9012: 'OffsetTimeDigitized', 0x9101: 'ComponentsConfiguration', 0x9201: 'ShutterSpeedValue',
  0x9202: 'ApertureValue', 0x9203: 'BrightnessValue', 0x9204: 'ExposureCompensation', 0x9205: 'MaxApertureValue',
  0x9206: 'SubjectDistance', 0x9207: 'MeteringMode', 0x9208: 'LightSource', 0x9209: 'Flash', 0x920a: 'FocalLength',
  0x9214: 'SubjectArea', 0x927c: 'MakerNote', 0x9286: 'UserComment', 0x9290: 'SubSecTime',
  0x9291: 'SubSecTimeOriginal', 0x9292: 'SubSecTimeDigitized', 0xa000: 'FlashpixVersion', 0xa001: 'ColorSpace',
  0xa002: 'ExifImageWidth', 0xa003: 'ExifImageHeight', 0xa004: 'RelatedSoundFile', 0xa20e: 'FocalPlaneXResolution',
  0xa20f: 'FocalPlaneYResolution', 0xa210: 'FocalPlaneResolutionUnit', 0xa217: 'SensingMethod', 0xa300: 'FileSource',
  0xa301: 'SceneType', 0xa401: 'CustomRendered', 0xa402: 'ExposureMode', 0xa403: 'WhiteBalance',
  0xa404: 'DigitalZoomRatio', 0xa405: 'FocalLengthIn35mmFormat', 0xa406: 'SceneCaptureType', 0xa408: 'Contrast',
  0xa409: 'Saturation', 0xa40a: 'Sharpness', 0xa420: 'ImageUniqueID', 0xa430: 'OwnerName', 0xa431: 'SerialNumber',
  0xa432: 'LensInfo', 0xa433: 'LensMake', 0xa434: 'LensModel', 0xa435: 'LensSerialNumber',
};

const GPS_TAGS: Record<number, string> = {
  0: 'GPSVersionID', 1: 'GPSLatitudeRef', 2: 'GPSLatitude', 3: 'GPSLongitudeRef', 4: 'GPSLongitude',
  5: 'GPSAltitudeRef', 6: 'GPSAltitude', 7: 'GPSTimeStamp', 12: 'GPSSpeedRef', 13: 'GPSSpeed', 16: 'GPSImgDirectionRef',
  17: 'GPSImgDirection', 18: 'GPSMapDatum', 23: 'GPSDestBearingRef', 24: 'GPSDestBearing',
  27: 'GPSProcessingMethod', 28: 'GPSAreaInformation', 29: 'GPSDateStamp', 31: 'GPSHPositioningError',
};

const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

export interface IfdEntry {
  tag: number;
  type: number;
  count: number;
  data: Uint8Array;
  /** Set for numerical types. */
  values: number[];
}

export interface Ifd {
  entries: Map<number, IfdEntry>;
  next: number;
}

/** Tells the endianness of a TIFF structure, or undefined if it isn't one. */
export function tiffEndianness(b: Uint8Array): 'le' | 'be' | undefined {
  if (startsWith(b, 'II*\0')) return 'le';
  if (startsWith(b, 'MM\0*')) return 'be';
  return undefined;
}

export function readIfd(b: Uint8Array, offset: number, le: boolean): Ifd {
  const view = viewOf(b);
  const entries = new Map<number, IfdEntry>();
  const n = view.getUint16(offset, le);
  for (let i = 0; i < n; i++) {
    const at = offset + 2 + i * 12;
    const tag = view.getUint16(at, le);
    const type = view.getUint16(at + 2, le);
    const count = view.getUint32(at + 4, le);
    const size = (TYPE_SIZE[type] ?? 0) * count;
    if (!size) continue;
    const start = size <= 4 ? at + 8 : view.getUint32(at + 8, le);
    if (start + size > b.length) throw new RangeError('IFD entry out of bounds');
    const values: number[] = [];
    if (type !== 2 && type !== 7) {
      for (let j = 0; j < count; j++) values.push(readValue(view, start + j * TYPE_SIZE[type], type, le));
    }
    entries.set(tag, { tag, type, count, data: b.subarray(start, start + size), values });
  }
  const end = offset + 2 + n * 12;
  return { entries, next: end + 4 <= b.length ? view.getUint32(end, le) : 0 };
}

function readValue(view: DataView, at: number, type: number, le: boolean): number {
  switch (type) {
    case 1: return view.getUint8(at);
    case 3: return view.getUint16(at, le);
    case 4: case 13: return view.getUint32(at, le);
    case 5: return view.getUint32(at, le) / view.getUint32(at + 4, le);
    case 6: return view.getInt8(at);
    case 8: return view.getInt16(at, le);
    case 9: return view.getInt32(at, le);
    case 10: return view.getInt32(at, le) / view.getInt32(at + 4, le);
    case 11: return view.getFloat32(at, le);
    default: return view.getFloat64(at, le);
  }
}

function formatEntry(name: string, entry: IfdEntry): MetadataValue {
  if (name.startsWith('XP')) return trimNul(new TextDecoder('utf-16le').decode(entry.data));
  if (name === 'UserComment') return trimNul(decodeText(entry.data.subarray(8)));
  if (entry.type === 2) return trimNul(decodeText(entry.data));
  if (entry.type === 7) {
    return /Version$/.test(name) ? decodeText(entry.data) : describeBinary(entry.data);
  }
  if (entry.count === 1) return entry.values[0];
  return entry.count <= 16 ? entry.values.join(' ') : describeBinary(entry.data);
}

export function describeIfd(ifd: Ifd, names: Record<number, string>, skip?: Set<number>): Metadata {
  const meta: Metadata = {};
  for (const entry of ifd.entries.values()) {
    if (skip?.has(entry.tag)) continue;
    const name = names[entry.tag] ?? `Tag0x${entry.tag.toString(16).padStart(4, '0')}`;
    meta[name] = formatEntry(name, entry);
  }
  return meta;
}

/** Reads the Exif and GPS directories an IFD points to. */
export function describeSubIfds(b: Uint8Array, ifd: Ifd, le: boolean): Metadata {
  const meta: Metadata = {};
  for (const [pointer, names] of [[0x8769, EXIF_TAGS], [0x8825, GPS_TAGS]] as const) {
    const at = ifd.entries.get(pointer)?.values[0];
    if (at === undefined) continue;
    try {
      const sub = readIfd(b, at, le);
      Object.assign(meta, describeIfd(sub, names, new Set([0xa005])));
      if (names === GPS_TAGS) {
        for (const [ref, tag] of [[1, 2], [3, 4]]) {
          const dms = sub.entries.get(tag)?.values;
          if (dms?.length !== 3) continue;
          const sign = /^[SW]/.test(decodeText(sub.entries.get(ref)?.data ?? new Uint8Array())) ? -1 : 1;
          meta[GPS_TAGS[tag]] = sign * Number((dms[0] + dms[1] / 60 + dms[2] / 3600).toFixed(6));
        }
      }
    } catch {
      meta[pointer === 0x8769 ? 'Exif' : 'GPS'] = '(unreadable)';
    }
  }
  return meta;
}

export interface Exif {
  metadata: Metadata;
  /** 1 to 8, 1 being the default. */
  orientation: number;
}

/** Reads an Exif block, starting at its TIFF header. */
export function readExif(b: Uint8Array): Exif {
  const result: Exif = { metadata: {}, orientation: 1 };
  const endianness = tiffEndianness(b);
  if (!endianness) return { metadata: { Exif: '(unreadable)' }, orientation: 1 };
  const le = endianness === 'le';
  try {
    const ifd = readIfd(b, viewOf(b).getUint32(4, le), le);
    const orientation = ifd.entries.get(0x0112)?.values[0] ?? 1;
    if (orientation >= 1 && orientation <= 8) result.orientation = orientation;
    result.metadata = {
      // The orientation is needed to properly display the image.
      ...describeIfd(ifd, TIFF_TAGS, new Set([0x0112, 0x8769, 0x8825])),
      ...describeSubIfds(b, ifd, le),
    };
    if (ifd.next) result.metadata.ThumbnailImage = '(embedded thumbnail)';
  } catch {
    result.metadata.Exif = '(unreadable)';
  }
  return result;
}

/** An Exif block with nothing but the orientation. */
export function orientationExif(orientation: number): Uint8Array {
  return concat([
    fromLatin1('MM\0*'), u32be(8), u16be(1),
    u16be(0x0112), u16be(3), u32be(1), u16be(orientation), u16be(0),
    u32be(0),
  ]);
}
