export type MetadataValue = string | number | boolean | MetadataValue[] | Metadata;
export interface Metadata {
  [key: string]: MetadataValue;
}

/** What to do with archive members the library can't clean. */
export type UnknownMemberPolicy = 'abort' | 'omit' | 'keep';

export interface Options {
  /** Name of the file. Required when passing a `Blob` rather than a `File`. */
  name?: string;
  /** Cancels the operation. */
  signal?: AbortSignal;
  /** Cap on the total decompressed size of an archive, in bytes. Default: 1 GiB. */
  maxArchiveSize?: number;
  /** Cap on how deeply files can be nested in each other. Default: 8. */
  maxDepth?: number;
}

export interface CleanOptions extends Options {
  /** Default: `'abort'`. */
  unknownMembers?: UnknownMemberPolicy;
  /**
   * `'structure'` (default) removes metadata and keeps the text selectable.
   * `'flatten'` turns every page into an image.
   */
  pdfMode?: 'structure' | 'flatten';
}

export interface InspectResult {
  format: string;
  metadata: Metadata;
}

export interface CleanResult {
  file: File;
  format: string;
  /** Things that were removed or kept and that the user might want to know about. */
  warnings: string[];
}

/** A file being processed, either standalone or as a member of another one. */
export interface Source {
  name: string;
  blob: Blob;
  bytes(): Promise<Uint8Array>;
}

export interface Context {
  /** Path of the current file inside of its parents, empty at the top level. */
  path: string;
  depth: number;
  maxDepth: number;
  unknownMembers: UnknownMemberPolicy;
  pdfMode: 'structure' | 'flatten';
  signal?: AbortSignal;
  warnings: string[];
  /** Decompression budget, shared between nested archives. */
  budget: { left: number };
}

export type Output = Uint8Array | (Uint8Array | Blob)[];

export interface Format {
  id: string;
  extensions: string[];
  mimes: string[];
  /** Tells whether the content matches. Absent for text formats. */
  sniff?(head: Uint8Array): boolean;
  inspect(source: Source, ctx: Context): Promise<Metadata>;
  clean(source: Source, ctx: Context): Promise<Output>;
}
