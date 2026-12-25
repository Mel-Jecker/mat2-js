import {
  decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, type PDFObject, PDFRawStream, PDFRef, PDFString,
} from '@cantoo/pdf-lib';
import type { Context, Metadata } from '../types';
import type { PdfEnv } from './env';

const name = (value: string) => PDFName.of(value);
/** Those are always metadata, no matter where they are. */
const PRIVATE_KEYS = ['Metadata', 'PieceInfo', 'LastModified', 'CreatorInfo', 'Thumb', 'SpiderInfo'];
const ANNOTATION_KEYS = ['M', 'CreationDate', 'NM'];

async function load(env: PdfEnv, data: Uint8Array): Promise<PDFDocument> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(data, {
      updateMetadata: false, ignoreEncryption: true, throwOnInvalidObject: true, preserveXFA: true, parseSpeed: 1500,
    });
    if (!doc.isEncrypted) doc.getPageCount();
  } catch (cause) {
    throw new env.InvalidFileError('Not a PDF file, or a corrupted one', { cause });
  }
  if (doc.isEncrypted) throw new env.CleaningError('Encrypted PDF files are not supported');
  return doc;
}

function textOf(value: PDFObject | undefined): string {
  if (value instanceof PDFString || value instanceof PDFHexString) {
    try {
      return value.decodeText();
    } catch {
      return value.asString();
    }
  }
  return value instanceof PDFName ? value.decodeText() : (value?.toString() ?? '');
}

/** Visits every object that is still in use. */
function reach(doc: PDFDocument, visit: (dict: PDFDict, ref?: PDFRef, stream?: PDFRawStream) => void): Set<PDFRef> {
  const seen = new Set<PDFRef>();
  // A queue instead of recursion, since documents can be deeply nested
  const queue: { object: PDFObject | undefined; ref?: PDFRef }[] = [{ object: doc.context.trailerInfo.Root }];
  for (let item = queue.pop(); item; item = queue.pop()) {
    const { object, ref } = item;
    if (object instanceof PDFRef) {
      if (seen.has(object)) continue;
      seen.add(object);
      queue.push({ object: doc.context.lookup(object), ref: object });
    } else if (object instanceof PDFArray) {
      for (const child of object.asArray()) queue.push({ object: child });
    } else if (object instanceof PDFDict || object instanceof PDFRawStream) {
      const dict = object instanceof PDFDict ? object : object.dict;
      visit(dict, ref, object instanceof PDFRawStream ? object : undefined);
      for (const value of dict.values()) queue.push({ object: value });
    }
  }
  return seen;
}

const isNamed = (dict: PDFDict, key: string, value: string) => dict.lookup(name(key)) === name(value);
const isAnnotation = (dict: PDFDict) =>
  dict.has(name('Rect')) && dict.has(name('Subtype')) && !isNamed(dict, 'Subtype', 'Widget');
const isSignature = (dict: PDFDict) => dict.has(name('ByteRange')) && dict.has(name('Contents'));

/** The name of the only filter of a stream, if any. */
function filterOf(dict: PDFDict): string | undefined {
  const filter = dict.lookup(name('Filter'));
  if (filter instanceof PDFName) return filter.decodeText();
  if (filter instanceof PDFArray && filter.size() === 1) return textOf(filter.lookup(0));
  return undefined;
}

/** Colour profiles don't have any distinctive type. */
function profileOf(env: PdfEnv, stream: PDFRawStream): Uint8Array | undefined {
  if (!stream.dict.has(name('N')) || stream.dict.has(name('Type')) || stream.dict.has(name('Subtype'))) return undefined;
  try {
    const data = decodePDFRawStream(stream).decode();
    return env.isIcc(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Removes the metadata boxes of a JPEG 2000 file. */
function cleanJpx(data: Uint8Array): { data: Uint8Array; removed: number } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 12 || view.getUint32(4) !== 0x6a502020) return { data, removed: 0 }; // raw codestream
  const kept: Uint8Array[] = [];
  let removed = 0;
  for (let at = 0; at + 8 <= data.length;) {
    let size = view.getUint32(at);
    if (size === 1) size = Number(view.getBigUint64(at + 8));
    if (size === 0 || at + size > data.length) size = data.length - at;
    if (size < 8) break;
    const type = String.fromCharCode(...data.subarray(at + 4, at + 8));
    if (['xml ', 'uuid', 'uinf', 'jp2i', 'free'].includes(type)) removed += size;
    else kept.push(data.subarray(at, at + size));
    at += size;
  }
  const out = new Uint8Array(kept.reduce((n, x) => n + x.length, 0));
  let offset = 0;
  for (const part of kept) {
    out.set(part, offset);
    offset += part.length;
  }
  return { data: out, removed };
}

interface Attachment {
  spec: PDFDict;
  name: string;
  streams: PDFRef[];
}

function attachmentOf(doc: PDFDocument, dict: PDFDict): Attachment | undefined {
  const files = dict.lookup(name('EF'));
  if (!(files instanceof PDFDict)) return undefined;
  const label = textOf(dict.lookup(name('UF'))) || textOf(dict.lookup(name('F'))) || 'attachment';
  const streams = files.values().filter((v): v is PDFRef => v instanceof PDFRef && doc.context.lookup(v) instanceof PDFRawStream);
  return { spec: dict, name: label, streams: [...new Set(streams)] };
}

const contentOf = (stream: PDFRawStream) => decodePDFRawStream(stream).decode();

export async function clean(env: PdfEnv, input: Uint8Array, ctx: Context): Promise<Uint8Array> {
  const doc = await load(env, input);
  const { context } = doc;
  const attachments: Attachment[] = [];
  let signed = false;

  context.trailerInfo.Info = undefined;
  context.trailerInfo.ID = undefined;
  doc.catalog.delete(name('Perms'));
  doc.catalog.delete(name('DSS'));
  doc.catalog.delete(name('Legal'));

  reach(doc, (dict, ref, stream) => {
    for (const key of PRIVATE_KEYS) dict.delete(name(key));
    if (isAnnotation(dict)) for (const key of [...ANNOTATION_KEYS, 'T']) dict.delete(name(key));
    if (isNamed(dict, 'Subtype', 'Widget')) dict.delete(name('M'));
    const value = dict.lookup(name('V'));
    if (value instanceof PDFDict && isSignature(value)) {
      dict.delete(name('V'));
      signed = true;
    }
    if (dict.has(name('SigFlags'))) dict.delete(name('SigFlags'));
    const attachment = attachmentOf(doc, dict);
    if (attachment) attachments.push(attachment);

    if (!stream || !ref) return;
    dict.delete(name('Length')); // set when saving, and maybe the last reference to a number
    const replace = (data: Uint8Array) => context.assign(ref, PDFRawStream.of(dict, data));
    const filter = filterOf(dict);
    if (filter === 'DCTDecode') replace(env.cleanJpeg(stream.getContents()));
    else if (filter === 'JPXDecode') replace(cleanJpx(stream.getContents()).data);
    else {
      const profile = profileOf(env, stream);
      const sanitized = profile && env.sanitizeIcc(profile);
      if (sanitized) context.assign(ref, context.flateStream(sanitized, Object.fromEntries(
        [...dict.entries()].filter(([k]) => !['Filter', 'DecodeParms', 'Length'].includes(k.decodeText())).map(([k, v]) => [k.decodeText(), v]),
      )));
    }
  });

  for (const { spec, name: label, streams } of attachments) {
    for (const ref of streams) {
      const stream = context.lookup(ref) as PDFRawStream;
      const cleaned = await env.cleanMember(ctx, label, contentOf(stream));
      if (cleaned) context.assign(ref, context.flateStream(cleaned, { Type: 'EmbeddedFile' }));
      else spec.delete(name('EF'));
    }
  }
  if (signed) ctx.warnings.push('The digital signature was removed');

  // Previous versions of modified objects, deleted pages, …
  const used = reach(doc, () => {});
  for (const [ref] of context.enumerateIndirectObjects()) if (!used.has(ref)) context.delete(ref);

  const old = /^1\.[0-4]$/.test(context.header.getVersionString());
  return doc.save({ useObjectStreams: !old, addDefaultPage: false, updateFieldAppearances: false });
}

export async function inspect(env: PdfEnv, input: Uint8Array, ctx: Context): Promise<Metadata> {
  const doc = await load(env, input);
  const { context } = doc;
  const meta: Metadata = {};
  const info = context.lookup(context.trailerInfo.Info);
  if (info instanceof PDFDict) {
    for (const [key, value] of info.entries()) {
      const text = textOf(context.lookup(value));
      if (text) meta[key.decodeText()] = text;
    }
  }
  const id = context.lookup(context.trailerInfo.ID);
  if (id instanceof PDFArray && id.size()) {
    const first = id.lookup(0);
    meta.DocumentID = first instanceof PDFHexString || first instanceof PDFString
      ? Array.from(first.asBytes(), (x) => x.toString(16).padStart(2, '0')).join('')
      : textOf(first);
  }

  const attachments: Attachment[] = [];
  const authors = new Set<string>();
  const images: Metadata = {};
  let privateData = 0;
  const used = reach(doc, (dict, ref, stream) => {
    const xmp = dict.lookup(name('Metadata'));
    if (xmp instanceof PDFRawStream) {
      try {
        const found = env.readXmp(contentOf(xmp));
        for (const [key, value] of Object.entries(found)) meta[key] ??= value;
      } catch {
        meta.XMP = '(unreadable)';
      }
    }
    privateData += PRIVATE_KEYS.filter((key) => key !== 'Metadata' && dict.has(name(key))).length;
    if (isAnnotation(dict)) {
      const author = textOf(dict.lookup(name('T')));
      if (author) authors.add(author);
      if (ANNOTATION_KEYS.some((key) => dict.has(name(key)))) meta['Annotation dates or identifiers'] = 'present';
    }
    if (isSignature(dict)) {
      meta.Signature = ['Name', 'Reason', 'Location', 'ContactInfo', 'M'].map((k) => textOf(dict.lookup(name(k)))).filter(Boolean).join(', ') || 'present';
    }
    const attachment = attachmentOf(doc, dict);
    if (attachment) attachments.push(attachment);
    if (!stream || !ref) return;
    const filter = filterOf(dict);
    let found: Metadata = {};
    if (filter === 'DCTDecode') {
      try {
        found = env.inspectJpeg(stream.getContents());
      } catch {
        found = { '(error)': 'invalid JPEG' };
      }
    } else if (filter === 'JPXDecode') {
      const { removed } = cleanJpx(stream.getContents());
      if (removed) found = { 'JPEG 2000 metadata': `${removed} bytes` };
    } else {
      const profile = profileOf(env, stream);
      if (profile) found = env.inspectIcc(profile);
    }
    if (Object.keys(found).length) images[`Object ${ref.objectNumber}`] = found;
  });
  if (authors.size) meta['Annotation authors'] = [...authors];
  if (privateData) meta['Private application data'] = `${privateData} entries`;
  Object.assign(meta, images);

  const infoRef = context.trailerInfo.Info;
  const unused = context.enumerateIndirectObjects().filter(([ref, object]) =>
    !used.has(ref) && ref !== infoRef
    // Leftovers of the file format itself
    && !(object instanceof PDFRawStream && /^\/(XRef|ObjStm)$/.test(String(object.dict.get(name('Type'))))));
  if (unused.length) meta['Unused objects'] = `${unused.length} objects, maybe from a previous version of the document`;

  for (const { name: label, streams } of attachments) {
    for (const ref of streams) {
      const stream = context.lookup(ref) as PDFRawStream;
      const found = await env.inspectMember(ctx, label, contentOf(stream));
      if (stream.dict.has(name('Params'))) found['(attachment dates)'] = 'present';
      if (Object.keys(found).length) meta[`Attachment ${label}`] = found;
    }
  }
  return meta;
}
