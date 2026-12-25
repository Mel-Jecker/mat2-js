import { latin1 } from './binary';
import { CleaningError, InvalidFileError, Mat2Error, UnsupportedFormatError } from './errors';
import { findFormat, FORMATS } from './registry';
import type { Context, Format, Metadata, Output, Source } from './types';

export function makeSource(name: string, blob: Blob, data?: Uint8Array): Source {
  let bytes = data && Promise.resolve(data);
  return {
    name,
    blob,
    bytes: () => (bytes ??= blob.arrayBuffer().then((b) => new Uint8Array(b))),
  };
}

export const asPart = (data: Uint8Array): BlobPart => data as Uint8Array<ArrayBuffer>;

const IMAGES = new Set(['jpeg', 'png', 'gif', 'webp', 'heic']);

/** Embedded images are regularly stored with a wrong extension, or without any. */
function memberFormat(name: string, data: Uint8Array): Format | undefined {
  const head = data.subarray(0, 4096);
  const byName = findFormat(name);
  if (byName && !IMAGES.has(byName.id)) return byName;
  if (byName?.sniff?.(head)) return byName;
  const image = FORMATS.find((f) => IMAGES.has(f.id) && f.sniff!(head));
  if (image) return image;
  if (byName) throw new InvalidFileError(`${name} is not a valid ${byName.id} file`);
  return undefined;
}

export function checkAborted(ctx: Context): void {
  ctx.signal?.throwIfAborted();
}

function descend(ctx: Context, name: string): Context {
  checkAborted(ctx);
  if (ctx.depth + 1 > ctx.maxDepth) throw new CleaningError(`Too many nested files at ${ctx.path}`);
  return { ...ctx, depth: ctx.depth + 1, path: ctx.path ? `${ctx.path}/${name}` : name };
}

/** Never throws because of an invalid member: its metadata are likely still interesting. */
export async function inspectMember(ctx: Context, name: string, data: Uint8Array): Promise<Metadata> {
  const child = descend(ctx, name);
  if (!data.length) return {};
  try {
    const format = memberFormat(name, data);
    if (!format) return { '(unsupported)': 'this file could not be inspected' };
    return await format.inspect(makeSource(name, new Blob([asPart(data)]), data), child);
  } catch (error) {
    if (!(error instanceof Mat2Error)) throw error;
    return { '(error)': error.message };
  }
}

/** Returns undefined when the file should be left out. */
export async function cleanMember(ctx: Context, name: string, data: Uint8Array): Promise<Uint8Array | undefined> {
  const child = descend(ctx, name);
  if (!data.length) return data;
  const format = memberFormat(name, data);
  if (!format) {
    if (ctx.unknownMembers === 'omit') {
      ctx.warnings.push(`${child.path}: omitted, since its format isn't supported`);
      return undefined;
    }
    if (ctx.unknownMembers === 'keep') {
      ctx.warnings.push(`${child.path}: kept without being cleaned, since its format isn't supported`);
      return data;
    }
    throw new UnsupportedFormatError(`${child.path}: this file format isn't supported`);
  }
  try {
    return await flat(await format.clean(makeSource(name, new Blob([asPart(data)]), data), child));
  } catch (cause) {
    if (!(cause instanceof Mat2Error) || cause.message.startsWith(child.path)) throw cause;
    throw new CleaningError(`${child.path}: ${cause.message}`, { cause });
  }
}

async function flat(output: Output): Promise<Uint8Array> {
  if (output instanceof Uint8Array) return output;
  return new Uint8Array(await new Blob(output as BlobPart[]).arrayBuffer());
}

const DATA_URI = /data:(image\/[\w.+-]+)((?:;[\w-]+=[\w-]+)*);base64,([A-Za-z0-9+/=\s]+)/g;

function dataUriMember(mime: string, base64: string): { name: string; data: Uint8Array } | undefined {
  const extension = FORMATS.find((f) => f.mimes.includes(mime.toLowerCase().replace('image/jpg', 'image/jpeg')))?.extensions[0];
  try {
    return { name: `embedded.${extension ?? mime.slice(6)}`, data: Uint8Array.from(atob(base64.replace(/\s+/g, '')), (c) => c.charCodeAt(0)) };
  } catch {
    return undefined; // not actual base64
  }
}

/** Cleans the images that are directly embedded in HTML, CSS or SVG documents. */
export async function cleanDataUris(ctx: Context, text: string): Promise<string> {
  const out: string[] = [];
  let last = 0;
  for (const match of text.matchAll(DATA_URI)) {
    const member = dataUriMember(match[1], match[3]);
    if (!member) continue;
    const cleaned = (await cleanMember(ctx, member.name, member.data)) ?? new Uint8Array();
    out.push(text.slice(last, match.index), `data:${match[1]};base64,${btoa(latin1(cleaned))}`);
    // The match can swallow whitespaces that aren't part of the data
    out.push(/\s*$/.exec(match[3])![0]);
    last = match.index + match[0].length;
  }
  out.push(text.slice(last));
  return out.join('');
}

export async function inspectDataUris(ctx: Context, text: string): Promise<Metadata> {
  const meta: Metadata = {};
  let i = 0;
  for (const match of text.matchAll(DATA_URI)) {
    const member = dataUriMember(match[1], match[3]);
    if (!member) continue;
    i++;
    const found = await inspectMember(ctx, member.name, member.data);
    if (Object.keys(found).length) meta[`Embedded image ${i}`] = found;
  }
  return meta;
}
