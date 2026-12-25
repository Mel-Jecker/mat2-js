import { PDFDocument } from '@cantoo/pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as worker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import type { Context } from '../types';
import type { PdfEnv } from './env';

// Having the worker at hand prevents PDF.js from trying to load it from an URL.
(globalThis as { pdfjsWorker?: unknown }).pdfjsWorker ??= worker;

const SCALE = 2;

/** Turns every page into an image. */
export async function flatten(env: PdfEnv, data: Uint8Array, ctx: Context, assetsUrl: string): Promise<Uint8Array> {
  if (typeof document === 'undefined') throw new env.CleaningError('Flattening a PDF file is only possible in a web page');
  // Without them, some texts and images would silently be missing.
  const check = await fetch(`${assetsUrl}standard_fonts/FoxitFixed.pfb`, { method: 'HEAD', signal: ctx.signal }).catch(() => undefined);
  if (!check?.ok) {
    throw new env.CleaningError(`Unable to load the files required to render PDF files from ${assetsUrl}: see configure()`);
  }

  const task = pdfjs.getDocument({
    data: data.slice(), // PDF.js takes the ownership of the buffer
    cMapUrl: `${assetsUrl}cmaps/`,
    iccUrl: `${assetsUrl}iccs/`,
    standardFontDataUrl: `${assetsUrl}standard_fonts/`,
    wasmUrl: `${assetsUrl}wasm/`,
    verbosity: 0,
    enableXfa: false,
  });
  try {
    let source: pdfjs.PDFDocumentProxy;
    try {
      source = await task.promise;
    } catch (cause) {
      if ((cause as Error).name === 'PasswordException') throw new env.CleaningError('Encrypted PDF files are not supported', { cause });
      throw new env.InvalidFileError('Not a PDF file, or a corrupted one', { cause });
    }
    const out = await PDFDocument.create({ updateMetadata: false });
    for (let i = 1; i <= source.numPages; i++) {
      ctx.signal?.throwIfAborted();
      const page = await source.getPage(i);
      const { width, height } = page.getViewport({ scale: 1 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(width * SCALE);
      canvas.height = Math.ceil(height * SCALE);
      try {
        await page.render({ canvas, viewport: page.getViewport({ scale: SCALE }), intent: 'print' }).promise;
      } catch (cause) {
        throw new env.CleaningError(`Unable to render page ${i}`, { cause });
      }
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new env.CleaningError(`Page ${i} is too large to be rendered`);
      const image = await out.embedPng(await blob.arrayBuffer());
      out.addPage([width, height]).drawImage(image, { x: 0, y: 0, width, height });
      canvas.width = canvas.height = 0; // frees the memory right away
      page.cleanup();
    }
    out.context.trailerInfo.Info = undefined;
    out.context.trailerInfo.ID = undefined;
    return await out.save({ addDefaultPage: false });
  } finally {
    await task.destroy();
  }
}
