import { indexOf } from '../binary';
import { loadFlatten, loadStructure, pdfAssetsUrl } from '../config';
import { CleaningError, InvalidFileError } from '../errors';
import { inspectIcc, isIcc, sanitizeIcc } from '../icc';
import { cleanMember, inspectMember } from '../nested';
import type { PdfEnv } from '../pdf/env';
import type { Format } from '../types';
import { readXmp } from '../xml';
import { cleanJpeg, inspectJpeg } from './jpeg';

async function load<T>(module: () => Promise<T>): Promise<T> {
  try {
    return await module();
  } catch (cause) {
    throw new CleaningError('Unable to load the code required for PDF files: see configure()', { cause });
  }
}

const env: PdfEnv = {
  InvalidFileError,
  CleaningError,
  // PDF viewers ignore the orientation of images
  cleanJpeg: (data) => cleanJpeg(data, { orientation: false }),
  inspectJpeg,
  isIcc, sanitizeIcc, inspectIcc, readXmp, cleanMember, inspectMember,
};

export const pdf: Format = {
  id: 'pdf',
  extensions: ['pdf'],
  mimes: ['application/pdf'],
  sniff: (b) => indexOf(b.subarray(0, 1024), '%PDF-') !== -1,
  inspect: async (source, ctx) => (await load(loadStructure)).inspect(env, await source.bytes(), ctx),
  async clean(source, ctx) {
    if (ctx.pdfMode === 'flatten') {
      return (await load(loadFlatten)).flatten(env, await source.bytes(), ctx, pdfAssetsUrl());
    }
    return (await load(loadStructure)).clean(env, await source.bytes(), ctx);
  },
};
