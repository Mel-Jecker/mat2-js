import { concat, decodeText, describeBinary, fromLatin1, latin1, utf8 } from '../binary';
import { InvalidFileError } from '../errors';
import type { Format, Metadata, MetadataValue } from '../types';

/** Plain text can't contain metadata. */
export const text: Format = {
  id: 'text',
  extensions: ['txt', 'text', 'log'],
  mimes: ['text/plain'],
  inspect: async () => ({}),
  clean: async (source) => source.bytes(),
};

type Bencoded = number | bigint | Uint8Array | Bencoded[] | Map<string, Entry>;
interface Entry {
  value: Bencoded;
  /** The untouched encoded value, to be sure to not alter the hash of the torrent. */
  raw: Uint8Array;
}

class Decoder {
  private at = 0;
  constructor(private readonly b: Uint8Array) {}

  private fail(): never {
    throw new InvalidFileError('Not a valid torrent file');
  }

  private until(end: string): string {
    const stop = this.b.indexOf(end.charCodeAt(0), this.at);
    if (stop === -1 || stop - this.at > 32) this.fail();
    const value = latin1(this.b, this.at, stop);
    this.at = stop + 1;
    return value;
  }

  private string(): Uint8Array {
    const size = this.until(':');
    if (!/^(0|[1-9]\d*)$/.test(size)) this.fail();
    const start = this.at;
    this.at += Number(size);
    if (this.at > this.b.length) this.fail();
    return this.b.subarray(start, this.at);
  }

  private value(depth: number): Bencoded {
    if (depth > 100) this.fail();
    const type = String.fromCharCode(this.b[this.at]);
    if (type >= '0' && type <= '9') return this.string();
    this.at++;
    if (type === 'i') {
      const value = this.until('e');
      if (!/^(0|-?[1-9]\d*)$/.test(value)) this.fail();
      return Number.isSafeInteger(Number(value)) ? Number(value) : BigInt(value);
    }
    if (type === 'l') {
      const list: Bencoded[] = [];
      while (!this.end()) list.push(this.value(depth + 1));
      return list;
    }
    if (type === 'd') {
      const map = new Map<string, Entry>();
      while (!this.end()) {
        const key = latin1(this.string());
        const start = this.at;
        const value = this.value(depth + 1);
        map.set(key, { value, raw: this.b.subarray(start, this.at) });
      }
      return map;
    }
    return this.fail();
  }

  private end(): boolean {
    if (this.at >= this.b.length) this.fail();
    if (this.b[this.at] !== 0x65) return false;
    this.at++;
    return true;
  }

  decode(): Map<string, Entry> {
    const value = this.value(0);
    if (this.at !== this.b.length || !(value instanceof Map)) this.fail();
    return value;
  }
}

function describe(value: Bencoded): MetadataValue {
  if (value instanceof Uint8Array) {
    return /[\0-\x08\x0e-\x1f]/.test(latin1(value)) ? describeBinary(value) : decodeText(value);
  }
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, describe(v.value)]));
  if (Array.isArray(value)) return value.map(describe);
  return typeof value === 'bigint' ? String(value) : value;
}

const TORRENT_KEEP = ['announce', 'announce-list', 'info']; // must be sorted

export const torrent: Format = {
  id: 'torrent',
  extensions: ['torrent'],
  mimes: ['application/x-bittorrent'],
  async inspect(source) {
    const meta: Metadata = {};
    for (const [key, { value }] of new Decoder(await source.bytes()).decode()) {
      if (!TORRENT_KEEP.includes(key)) meta[decodeText(fromLatin1(key))] = describe(value);
    }
    return meta;
  },
  async clean(source) {
    const entries = new Decoder(await source.bytes()).decode();
    const out = TORRENT_KEEP.flatMap((key) => {
      const entry = entries.get(key);
      return entry ? [utf8(`${key.length}:${key}`), entry.raw] : [];
    });
    return concat([utf8('d'), ...out, utf8('e')]);
  },
};
