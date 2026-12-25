import { concat, decodeText, guard, latin1, startsWith, utf8, viewOf } from '../binary';
import { InvalidFileError } from '../errors';
import type { Format, Metadata } from '../types';

interface Ppm {
  binary: boolean;
  header: number[];
  comments: Metadata;
  raster: Uint8Array;
  trailing: number;
}

function parsePpm(b: Uint8Array): Ppm {
  if (!/^P[36][\s#]/.test(latin1(b, 0, 3))) throw new InvalidFileError('Not a PPM file');
  const binary = b[1] === 0x36;
  const comments: Metadata = {};
  let line = 0;
  let at = 2;
  const isSpace = (c: number) => c === 0x20 || (c >= 9 && c <= 13);
  /** Skips whitespaces and comments. */
  const skip = () => {
    while (at < b.length && (isSpace(b[at]) || b[at] === 0x23)) {
      if (b[at] === 0x23) {
        let end = b.indexOf(0x0a, at);
        if (end === -1) end = b.length;
        comments[line] = decodeText(b.subarray(at, end)).trim();
        at = end;
      } else if (b[at++] === 0x0a) line++;
    }
  };
  const number = (): number => {
    skip();
    const start = at;
    while (b[at] >= 0x30 && b[at] <= 0x39) at++;
    if (at === start) throw new InvalidFileError('Corrupted PPM file');
    return Number(latin1(b, start, at));
  };
  const header = [number(), number(), number()];
  const [width, height, max] = header;
  if (binary) {
    at++; // a single whitespace
    const size = width * height * 3 * (max > 255 ? 2 : 1);
    if (at + size > b.length) throw new RangeError('Truncated raster');
    return { binary, header, comments, raster: b.subarray(at, at + size), trailing: b.length - at - size };
  }
  const rows: string[] = [];
  for (skip(); at < b.length; skip()) rows.push(String(number()));
  return { binary, header, comments, raster: utf8(rows.join('\n') + '\n'), trailing: 0 };
}

export const ppm: Format = {
  id: 'ppm',
  extensions: ['ppm'],
  mimes: ['image/x-portable-pixmap'],
  sniff: (b) => /^P[36][\s#]/.test(latin1(b, 0, 3)),
  async inspect(source) {
    const b = await source.bytes();
    const { comments, trailing } = guard('PPM', () => parsePpm(b));
    return trailing ? { ...comments, TrailingData: `${trailing} bytes` } : comments;
  },
  async clean(source) {
    const b = await source.bytes();
    const { binary, header, raster } = guard('PPM', () => parsePpm(b));
    return concat([utf8(`P${binary ? 6 : 3}\n${header[0]} ${header[1]}\n${header[2]}\n`), raster]);
  },
};

interface Bmp {
  /** End of the pixels */
  end: number;
  linkedProfile?: string;
  hasProfile: boolean;
}

function parseBmp(b: Uint8Array): Bmp {
  if (!startsWith(b, 'BM')) throw new InvalidFileError('Not a BMP file');
  const view = viewOf(b);
  const pixels = view.getUint32(10, true);
  const headerSize = view.getUint32(14, true);
  let size: number;
  if (headerSize === 12) {
    size = rowSize(view.getUint16(18, true), view.getUint16(24, true)) * view.getUint16(20, true);
  } else {
    const compression = view.getUint32(30, true);
    size = compression === 0 || compression === 3 || compression === 6
      ? rowSize(view.getInt32(18, true), view.getUint16(28, true)) * Math.abs(view.getInt32(22, true))
      : view.getUint32(34, true);
  }
  if (pixels < 14 + headerSize || !size || pixels + size > b.length) throw new RangeError('Truncated pixels');
  const colourSpace = headerSize >= 124 ? view.getUint32(14 + 56, true) : 0;
  const bmp: Bmp = { end: pixels + size, hasProfile: colourSpace === 0x4d424544 || colourSpace === 0x4c494e4b };
  if (colourSpace === 0x4c494e4b) {
    const at = 14 + view.getUint32(14 + 112, true);
    bmp.linkedProfile = latin1(b, at, at + view.getUint32(14 + 116, true)).replace(/\0+$/, '');
  }
  return bmp;
}

const rowSize = (width: number, bits: number) => Math.floor((width * bits + 31) / 32) * 4;

export const bmp: Format = {
  id: 'bmp',
  extensions: ['bmp', 'dib'],
  mimes: ['image/bmp', 'image/x-ms-bmp'],
  sniff: (b) => startsWith(b, 'BM'),
  async inspect(source) {
    const b = await source.bytes();
    const { end, linkedProfile, hasProfile } = guard('BMP', () => parseBmp(b));
    const meta: Metadata = {};
    if (linkedProfile) meta.LinkedProfileName = linkedProfile;
    else if (hasProfile) meta.ICCProfile = '(embedded profile)';
    else if (end < b.length && b.subarray(end).some(Boolean)) meta.TrailingData = `${b.length - end} bytes`;
    if (viewOf(b).getUint32(6, true)) meta.Reserved = viewOf(b).getUint32(6, true);
    return meta;
  },
  async clean(source) {
    const b = await source.bytes();
    const { end, hasProfile } = guard('BMP', () => parseBmp(b));
    const out = b.slice(0, end);
    const view = viewOf(out);
    view.setUint32(2, end, true);
    view.setUint32(6, 0, true);
    if (hasProfile) {
      view.setUint32(14 + 56, 0x73524742, true); // sRGB
      out.fill(0, 14 + 112, 14 + 120);
    }
    return out;
  },
};
