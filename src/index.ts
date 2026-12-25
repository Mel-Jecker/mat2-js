import { InvalidFileError, UnsupportedFormatError } from './errors';
import { makeSource } from './nested';
import { findFormat } from './registry';
import type { CleanOptions, CleanResult, Context, Format, InspectResult, Options, Source } from './types';

export { configure, type Configuration } from './config';
export { CleaningError, type ErrorCode, InvalidFileError, Mat2Error, UnsupportedFormatError } from './errors';
export type { CleanOptions, CleanResult, InspectResult, Metadata, MetadataValue, Options, UnknownMemberPolicy } from './types';

const nameOf = (file: Blob, options?: Options): string => options?.name ?? (file as File).name ?? '';

/** Tells if there is a cleaner for a file, only based on its name and MIME type. */
export function isSupported(file: Blob, options?: Pick<Options, 'name'>): boolean {
  return findFormat(nameOf(file, options), file.type) !== undefined;
}

async function open(file: Blob, options: CleanOptions): Promise<{ format: Format; source: Source; ctx: Context }> {
  options.signal?.throwIfAborted();
  const name = nameOf(file, options);
  const format = findFormat(name, file.type);
  if (!format) throw new UnsupportedFormatError(`This file format isn't supported: ${name || file.type || 'unknown'}`);
  const { unknownMembers = 'abort', pdfMode = 'structure' } = options;
  if (!['abort', 'omit', 'keep'].includes(unknownMembers)) throw new TypeError(`Invalid unknownMembers: ${unknownMembers}`);
  if (!['structure', 'flatten'].includes(pdfMode)) throw new TypeError(`Invalid pdfMode: ${pdfMode}`);

  if (format.sniff) {
    const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
    if (!format.sniff(head)) throw new InvalidFileError(`This is not a valid ${format.id} file: ${name}`);
  }
  const ctx: Context = {
    path: '',
    depth: 0,
    maxDepth: options.maxDepth ?? 8,
    unknownMembers,
    pdfMode,
    signal: options.signal,
    warnings: [],
    budget: { left: options.maxArchiveSize ?? 2 ** 30 },
  };
  return { format, source: makeSource(name, file), ctx };
}

/** Reads the metadata of a file, without modifying it. */
export async function inspect(file: Blob, options: Options = {}): Promise<InspectResult> {
  const { format, source, ctx } = await open(file, options);
  return { format: format.id, metadata: await format.inspect(source, ctx) };
}

/**
 * Removes the metadata of a file, and returns the result as a new one.
 * Throws if anything goes wrong, instead of returning a partially cleaned file.
 */
export async function clean(file: Blob, options: CleanOptions = {}): Promise<CleanResult> {
  const { format, source, ctx } = await open(file, options);
  const output = await format.clean(source, ctx);
  ctx.signal?.throwIfAborted();
  const parts = (Array.isArray(output) ? output : [output]) as BlobPart[];
  return {
    file: new File(parts, source.name, { type: file.type || format.mimes[0], lastModified: 0 }),
    format: format.id,
    warnings: ctx.warnings,
  };
}
