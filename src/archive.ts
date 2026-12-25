import { Gunzip, Inflate } from 'fflate';
import { concat } from './binary';
import { CleaningError, InvalidFileError } from './errors';
import { checkAborted, cleanMember, inspectMember } from './nested';
import type { Context, Metadata } from './types';

export interface Member {
  name: string;
  data: Uint8Array;
  metadata: Metadata;
}

function spend(ctx: Context, size: number): void {
  ctx.budget.left -= size;
  if (ctx.budget.left < 0) throw new CleaningError('The archive is too large once decompressed');
}

/** Decompresses while enforcing the limit, regardless of the advertised size. */
export function decompress(ctx: Context, data: Uint8Array, kind: 'deflate' | 'gzip'): Uint8Array {
  const chunks: Uint8Array[] = [];
  let ended = false;
  const stream = kind === 'gzip' ? new Gunzip() : new Inflate();
  stream.ondata = (chunk, final) => {
    spend(ctx, chunk.length);
    chunks.push(chunk);
    ended ||= final;
  };
  try {
    const step = 1 << 20;
    for (let at = 0; at < data.length; at += step) {
      checkAborted(ctx);
      stream.push(data.subarray(at, at + step), at + step >= data.length);
    }
  } catch (cause) {
    if (cause instanceof CleaningError || ctx.signal?.aborted) throw cause;
    throw new InvalidFileError('Corrupted compressed data', { cause });
  }
  if (!ended) throw new InvalidFileError('Truncated compressed data');
  return concat(chunks);
}

export function takeStored(ctx: Context, data: Uint8Array): Uint8Array {
  spend(ctx, data.length);
  return data;
}

/** Refuses names that could be harmful once extracted. */
export function checkName(name: string): void {
  if (/^([\\/]|[a-zA-Z]:)/.test(name)) throw new InvalidFileError(`The archive contains an absolute path: ${name}`);
  if (name.split(/[\\/]/).includes('..')) throw new InvalidFileError(`The archive contains a path traversal: ${name}`);
}

export function checkDuplicates(names: string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw new InvalidFileError(`The archive contains the same file twice: ${name}`);
    seen.add(name);
  }
}

/**
 * What to do with a member:
 * `'clean'` it like any other file, `'omit'` it, or use the given data instead.
 */
export type Rule = (member: Member) => 'clean' | 'omit' | Uint8Array | Promise<'clean' | 'omit' | Uint8Array>;

/** Files that operating systems like to add: they only contain metadata. */
const isJunk = (name: string) => /(^|\/)(__MACOSX\/.*|\._[^/]*|\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(name);

/** The order of the files is a fingerprint, hence why they're sorted. */
export function sortMembers<T extends { name: string }>(members: T[]): T[] {
  return [...members].sort((a, b) => (a.name < b.name ? -1 : 1));
}

export async function cleanMembers<T extends Member>(ctx: Context, members: T[], rule: Rule = () => 'clean'): Promise<T[]> {
  const out: T[] = [];
  for (const member of sortMembers(members)) {
    checkAborted(ctx);
    if (isJunk(member.name)) continue;
    const verdict = await rule(member);
    if (verdict === 'omit') continue;
    const data = verdict === 'clean' ? await cleanMember(ctx, member.name, member.data) : verdict;
    if (data) out.push({ ...member, data });
  }
  return out;
}

/** @param special metadata of files that are only meaningful in a given format, or undefined to inspect them normally */
export async function inspectMembers(
  ctx: Context,
  members: Member[],
  special: (member: Member) => Metadata | undefined = () => undefined,
): Promise<Metadata> {
  const meta: Metadata = {};
  for (const member of members) {
    checkAborted(ctx);
    const found = {
      ...member.metadata,
      ...(isJunk(member.name) 
        ? { '(content)': 'metadata from the operating system' }
        : special(member) ?? (await inspectMember(ctx, member.name, member.data))),
    };
    if (Object.keys(found).length) meta[member.name] = found;
  }
  return meta;
}
