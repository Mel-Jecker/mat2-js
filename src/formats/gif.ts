import { concat, decodeText, describeBinary, guard, latin1, startsWith } from '../binary';
import { InvalidFileError } from '../errors';
import type { Format, Metadata } from '../types';
import { readXmp } from '../xml';

type Block =
  | { kind: 'image'; raw: Uint8Array }
  | { kind: 'extension'; label: number; raw: Uint8Array; data: Uint8Array[] };

interface Gif {
  header: Uint8Array;
  blocks: Block[];
  trailing: number;
}

const colorTable = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);

function parse(b: Uint8Array): Gif {
  if (!startsWith(b, 'GIF87a') && !startsWith(b, 'GIF89a')) throw new InvalidFileError('Not a GIF file');
  let at = 13 + colorTable(b[10]);
  const header = b.subarray(0, at);
  const blocks: Block[] = [];
  const subBlocks = (): Uint8Array[] => {
    const data: Uint8Array[] = [];
    for (;;) {
      if (at >= b.length) throw new RangeError('Sub-block out of bounds');
      const size = b[at++];
      if (!size) return data;
      data.push(b.subarray(at, at + size));
      at += size;
    }
  };
  for (;;) {
    const start = at;
    const type = b[at++];
    if (type === 0x3b) break;
    if (type === 0x2c) {
      at += 9 + colorTable(b[at + 8]) + 1;
      subBlocks();
      blocks.push({ kind: 'image', raw: b.subarray(start, at) });
    } else if (type === 0x21) {
      const label = b[at++];
      const data = subBlocks();
      blocks.push({ kind: 'extension', label, raw: b.subarray(start, at), data });
    } else {
      throw new InvalidFileError('Corrupted GIF file');
    }
  }
  if (!blocks.some((x) => x.kind === 'image')) throw new InvalidFileError('GIF file without an image');
  return { header, blocks, trailing: b.length - at };
}

/** The number of iterations of an animation, for the extensions storing it. */
function loopCount(data: Uint8Array[]): Uint8Array | undefined {
  const id = data[0] && latin1(data[0]);
  if (id !== 'NETSCAPE2.0' && id !== 'ANIMEXTS1.0') return undefined;
  return data.find((x, i) => i > 0 && x.length === 3 && x[0] === 1);
}

function cleanGif(b: Uint8Array): Uint8Array {
  const { header, blocks } = guard('GIF', () => parse(b));
  const out = [header];
  let control: Uint8Array | undefined; // applies to the next image
  for (const block of blocks) {
    if (block.kind === 'image') {
      if (control) out.push(control);
      out.push(block.raw);
      control = undefined;
    } else if (block.label === 0xf9) {
      if (block.data[0]?.length === 4) control = concat([Uint8Array.of(0x21, 0xf9, 4), block.data[0], Uint8Array.of(0)]);
    } else if (block.label === 0x01) {
      control = undefined;
    } else if (block.label === 0xff) {
      const loop = loopCount(block.data);
      if (loop) out.push(concat([Uint8Array.of(0x21, 0xff, 11), block.data[0], Uint8Array.of(3), loop, Uint8Array.of(0)]));
    }
  }
  out.push(Uint8Array.of(0x3b));
  return concat(out);
}

function inspectGif(b: Uint8Array): Metadata {
  const { blocks, trailing } = guard('GIF', () => parse(b));
  const meta: Metadata = {};
  for (const block of blocks) {
    if (block.kind === 'image' || block.label === 0xf9) continue;
    const { label, data, raw } = block;
    if (label === 0xfe) meta.Comment = decodeText(concat(data));
    else if (label === 0x01) meta.Text = latin1(concat(data.slice(1)));
    else if (label === 0xff && data[0] && latin1(data[0]) === 'XMP DataXMP') {
      // XMP isn't stored in sub-blocks, but as is, followed by a "magic trailer"
      Object.assign(meta, readXmp(raw.subarray(14, raw.length - 258)));
    } else if (label === 0xff) {
      if (!loopCount(data)) meta[latin1(data[0] ?? new Uint8Array()) || 'Application'] = describeBinary(raw);
    } else meta[`Extension0x${label.toString(16)}`] = describeBinary(raw);
  }
  if (trailing) meta.TrailingData = `${trailing} bytes`;
  return meta;
}

export const gif: Format = {
  id: 'gif',
  extensions: ['gif'],
  mimes: ['image/gif'],
  sniff: (b) => startsWith(b, 'GIF8'),
  inspect: async (source) => inspectGif(await source.bytes()),
  clean: async (source) => cleanGif(await source.bytes()),
};
