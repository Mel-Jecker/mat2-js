import type { CleaningError, InvalidFileError } from '../errors';
import type { Context, Metadata } from '../types';

/**
 * What the PDF modules need from the main one. They're in their own files, only
 * loaded when needed, so importing it directly would lead to duplicated classes.
 */
export interface PdfEnv {
  InvalidFileError: typeof InvalidFileError;
  CleaningError: typeof CleaningError;
  cleanJpeg(data: Uint8Array): Uint8Array;
  inspectJpeg(data: Uint8Array): Metadata;
  isIcc(data: Uint8Array): boolean;
  sanitizeIcc(data: Uint8Array): Uint8Array | undefined;
  inspectIcc(data: Uint8Array): Metadata;
  readXmp(data: Uint8Array): Metadata;
  cleanMember(ctx: Context, name: string, data: Uint8Array): Promise<Uint8Array | undefined>;
  inspectMember(ctx: Context, name: string, data: Uint8Array): Promise<Metadata>;
}
