import { cleanMembers, inspectMembers, type Member } from '../archive';
import { decodeText, utf8 } from '../binary';
import { CleaningError, InvalidFileError } from '../errors';
import type { Context, Format, Metadata, Source } from '../types';
import { add, attributes, childElements, elements, type Element, normalize, parseXml, serializeXml } from '../xml';
import { isZip, readZip, writeZip } from './zip';

const DC = 'http://purl.org/dc/elements/1.1/';
const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

/** `crypto.randomUUID` is only available in secure contexts. */
function randomUuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

async function open(source: Source, ctx: Context): Promise<{ members: Member[]; metadata: Metadata; packages: Set<string> }> {
  const { members, metadata } = await readZip(source, ctx);
  const container = members.find((m) => m.name === 'META-INF/container.xml');
  const packages = new Set<string>();
  if (container) {
    for (const element of elements(parseXml(container.data))) {
      if (element.localName === 'rootfile') packages.add(element.getAttribute('full-path') ?? '');
    }
  } else {
    for (const { name } of members) if (name.endsWith('.opf')) packages.add(name);
  }
  if (!members.some((m) => packages.has(m.name))) throw new InvalidFileError('Not an EPUB file');
  return { members, metadata, packages };
}

const isOmitted = (name: string) =>
  /^(iTunesMetadata\.plist|iTunesArtwork|META-INF\/(calibre_bookmarks\.txt|com\.apple\.[^/]*|metadata\.xml|signatures\.xml|manifest\.xml)|(.*\/)?\.DS_Store)$/.test(name);

/** The `<meta>` that matter to properly display the book. */
function isFunctional(element: Element): boolean {
  if (element.localName !== 'meta') return false;
  return element.getAttribute('name') === 'cover' || (element.getAttribute('property') ?? '').startsWith('rendition:');
}

const metadataElement = (root: Element) => childElements(root).find((e) => e.localName === 'metadata');

function cleanPackage(data: Uint8Array): Uint8Array {
  const doc = parseXml(data);
  const root = doc.documentElement!;
  const metadata = metadataElement(root);
  if (!metadata) throw new InvalidFileError('EPUB file without metadata');
  const kept = elements(metadata).filter(isFunctional);
  metadata.textContent = '';
  const append = (name: string, text: string) => {
    const element = doc.createElementNS(DC, `dc:${name}`);
    element.textContent = text;
    metadata.appendChild(element);
    return element;
  };
  // Those are mandatory
  const id = append('identifier', randomUuid());
  id.setAttribute('id', 'id');
  root.setAttribute('unique-identifier', 'id');
  root.removeAttribute('prefix');
  append('language', '');
  append('title', '');
  for (const element of kept) metadata.appendChild(element);
  normalize(doc);
  return serializeXml(doc);
}

function inspectPackage(data: Uint8Array): Metadata {
  let metadata: Element | undefined;
  try {
    metadata = metadataElement(parseXml(data).documentElement!);
  } catch {
    return { '(error)': 'harmful content' };
  }
  const meta: Metadata = {};
  if (!metadata) return meta;
  for (const element of elements(metadata)) {
    if (childElements(element).length || isFunctional(element)) continue;
    const content = element.getAttribute('content');
    const text = element.textContent?.trim();
    if (content) add(meta, element.getAttribute('name') || 'meta', content);
    else if (text) add(meta, element.getAttribute('property') || element.tagName, text);
    for (const { name, value } of attributes(element)) if (/:(file-as|role)$/.test(name)) add(meta, name, value);
  }
  // This is what we're using to fill the mandatory field.
  const id = meta['dc:identifier'];
  if (Object.keys(meta).length === 1 && typeof id === 'string' && UUID.test(id)) return {};
  return meta;
}

export const epub: Format = {
  id: 'epub',
  extensions: ['epub'],
  mimes: ['application/epub+zip'],
  sniff: isZip,
  async inspect(source, ctx) {
    const { members, metadata, packages } = await open(source, ctx);
    const found = await inspectMembers(ctx, members, ({ name, data }) => {
      if (packages.has(name)) return inspectPackage(data);
      if (name === 'mimetype' || name === 'META-INF/container.xml') return {};
      return isOmitted(name) ? { '(content)': decodeText(data.subarray(0, 1000)) } : undefined;
    });
    return { ...metadata, ...found };
  },
  async clean(source, ctx) {
    const { members, packages } = await open(source, ctx);
    if (members.some((m) => /^META-INF\/(encryption|rights)\.xml$/.test(m.name))) {
      // The key is derived from the identifier, that we're removing.
      throw new CleaningError('EPUB files with encrypted content or obfuscated fonts are not supported');
    }
    const cleaned = await cleanMembers(ctx, members, ({ name, data }) => {
      if (name === 'mimetype') return utf8('application/epub+zip');
      if (packages.has(name)) return cleanPackage(data);
      if (name === 'META-INF/container.xml') {
        const doc = parseXml(data);
        normalize(doc);
        return serializeXml(doc);
      }
      return isOmitted(name) ? 'omit' : 'clean';
    });
    return writeZip(cleaned, 'mimetype');
  },
};
