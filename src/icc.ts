import { concat, fromLatin1, latin1, startsWith, trimNul, u32be, viewOf } from './binary';
import type { Metadata } from './types';

// Tags that take part in colour conversion. Everything else is descriptive.
const COLOUR_TAGS = new Set([
  'rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC', 'kTRC', 'wtpt', 'bkpt', 'chad', 'cicp', 'gamt',
  'A2B0', 'A2B1', 'A2B2', 'A2B3', 'B2A0', 'B2A1', 'B2A2', 'B2A3',
  'D2B0', 'D2B1', 'D2B2', 'D2B3', 'B2D0', 'B2D1', 'B2D2', 'B2D3',
]);

interface Tag {
  name: string;
  offset: number;
  data: Uint8Array;
}

function parseTags(icc: Uint8Array): Tag[] | undefined {
  if (icc.length < 132 || !startsWith(icc, 'acsp', 36)) return undefined;
  const view = viewOf(icc);
  const count = view.getUint32(128);
  if (132 + count * 12 > icc.length) return undefined;
  const tags: Tag[] = [];
  for (let i = 0; i < count; i++) {
    const at = 132 + i * 12;
    const offset = view.getUint32(at + 4);
    const size = view.getUint32(at + 8);
    if (offset + size > icc.length) return undefined;
    tags.push({ name: latin1(icc, at, at + 4), offset, data: icc.subarray(offset, offset + size) });
  }
  return tags;
}

export const isIcc = (b: Uint8Array): boolean => parseTags(b) !== undefined;

/**
 * Rebuilds a colour profile with only what's needed to convert colours.
 * Returns undefined for unusable profiles, which should then be dropped.
 */
export function sanitizeIcc(icc: Uint8Array): Uint8Array | undefined {
  const tags = parseTags(icc)?.filter((t) => COLOUR_TAGS.has(t.name));
  if (!tags?.length) return undefined;

  const header = icc.slice(0, 128);
  header.fill(0, 4, 8); // CMM
  header.fill(0, 24, 36); // creation date
  header.fill(0, 40, 44); // platform
  header.fill(0, 48, 64); // device manufacturer, model and attributes
  header.fill(0, 80, 128); // creator, profile ID, reserved

  // The description and copyright are mandatory, but can be empty.
  const v4 = icc[8] >= 4;
  const empty = concat([fromLatin1('mluc'), u32be(0), u32be(0), u32be(12)]);
  const desc = v4 ? empty : concat([fromLatin1('desc'), u32be(0), u32be(1), new Uint8Array(79)]);
  const cprt = v4 ? empty : concat([fromLatin1('text'), u32be(0), new Uint8Array(1)]);
  tags.unshift({ name: 'desc', offset: -1, data: desc }, { name: 'cprt', offset: v4 ? -1 : -2, data: cprt });

  const table: Uint8Array[] = [u32be(tags.length)];
  const body: Uint8Array[] = [];
  const written = new Map<string, number>(); // tags can share their data
  let position = 132 + tags.length * 12;
  for (const { name, offset, data } of tags) {
    const key = `${offset}:${data.length}`;
    let at = written.get(key);
    if (at === undefined) {
      at = position;
      written.set(key, at);
      const padding = new Uint8Array((4 - (data.length % 4)) % 4);
      body.push(data, padding);
      position += data.length + padding.length;
    }
    table.push(fromLatin1(name), u32be(at), u32be(data.length));
  }
  const out = concat([header, ...table, ...body]);
  out.set(u32be(out.length), 0);
  return out;
}

/** The identifying parts of a profile. Empty for sanitized ones. */
export function inspectIcc(icc: Uint8Array): Metadata {
  const tags = parseTags(icc);
  if (!tags) return { ICCProfile: 'invalid' };
  const meta: Metadata = {};
  const names: Record<string, string> = {
    desc: 'ProfileDescription', cprt: 'ProfileCopyright', dmnd: 'DeviceMfgDesc', dmdd: 'DeviceModelDesc',
  };
  for (const { name, data } of tags) {
    if (COLOUR_TAGS.has(name)) continue;
    const text = tagText(data);
    if (text) meta[names[name] ?? `ICC:${name.trim()}`] = text;
    else if (!names[name]) meta[`ICC:${name.trim()}`] = `(binary data, ${data.length} bytes)`;
  }
  const view = viewOf(icc);
  if (view.getUint16(24)) {
    const [y, mo, d, h, mi, s] = [0, 2, 4, 6, 8, 10].map((i) => String(view.getUint16(24 + i)).padStart(2, '0'));
    meta.ProfileDateTime = `${y}:${mo}:${d} ${h}:${mi}:${s}`;
  }
  const creator = trimNul(latin1(icc, 80, 84));
  if (creator) meta.ProfileCreator = creator;
  if (icc.subarray(84, 100).some(Boolean)) {
    meta.ProfileID = Array.from(icc.subarray(84, 100), (x) => x.toString(16).padStart(2, '0')).join('');
  }
  return meta;
}

function tagText(data: Uint8Array): string {
  if (startsWith(data, 'text')) return trimNul(latin1(data, 8));
  if (startsWith(data, 'desc')) return trimNul(latin1(data, 12, 12 + viewOf(data).getUint32(8)));
  if (startsWith(data, 'mluc') && data.length >= 28) {
    const view = viewOf(data);
    if (!view.getUint32(8)) return '';
    const at = view.getUint32(24);
    return new TextDecoder('utf-16be').decode(data.subarray(at, at + view.getUint32(20)));
  }
  return '';
}

