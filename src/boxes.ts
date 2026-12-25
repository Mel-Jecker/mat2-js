/** The structure shared by MP4, QuickTime and HEIC files. */
import { concat, fromLatin1, latin1, u32be, viewOf } from './binary';

export interface Box {
  type: string;
  /** Content, without its header */
  data: Uint8Array;
}

export function box(type: string, ...data: Uint8Array[]): Uint8Array {
  const body = concat(data);
  return concat([u32be(body.length + 8), fromLatin1(type), body]);
}

export function readBoxes(b: Uint8Array, at = 0, tolerant = false): Box[] {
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

export const find = (boxes: Box[], type: string) => boxes.find((x) => x.type === type)?.data;
