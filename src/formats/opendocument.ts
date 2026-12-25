import { cleanMembers, inspectMembers } from '../archive';
import { decodeText } from '../binary';
import { CleaningError, InvalidFileError } from '../errors';
import type { Format, Metadata } from '../types';
import { add, attributes, childElements, describeLeaves, type Document, elements, normalize, parseXml, remove, serializeXml } from '../xml';
import { isZip, readZip, writeZip } from './zip';

// Embedded objects have the same structure, in their own folder.
const XML_PART = /^(Object [^/]+\/)*(content|styles|settings)\.xml$/;
const MANIFEST = 'META-INF/manifest.xml';
const OMIT = [
  /^(Object [^/]+\/)*meta\.xml$/,
  /^(Object [^/]+\/)*Configurations2\//,
  /^Thumbnails\//,
  /^ObjectReplacements\//, // previews of embedded objects
  /^layout-cache$/,
  /^META-INF\/.*signatures\.xml$/,
];
const isOmitted = (name: string) => OMIT.some((r) => r.test(name));

const CHANGE_MARKERS = new Set(['tracked-changes', 'change', 'change-start', 'change-end']);
const PRIVATE_SETTINGS = /^(Printer|Rsid|CurrentDatabase|ModifyPasswordInfo|RedlineProtectionKey|TrackedChangesViewSettings)/;

/** Strips a part, and returns what was removed. */
function strip(doc: Document): Metadata {
  const meta: Metadata = {};
  for (const element of elements(doc)) {
    const { localName, tagName } = element;
    if (/^(text|table):/.test(tagName) && CHANGE_MARKERS.has(localName!)) {
      if (localName === 'tracked-changes') {
        meta.Revisions = 'tracked changes';
        Object.assign(meta, authors(describeLeaves(element)));
      }
      remove(element);
    } else if (tagName === 'office:annotation') {
      for (const child of childElements(element)) {
        if (!/^(dc:creator|dc:date|meta:date-string|meta:creator-initials|loext:sender-initials)$/.test(child.tagName)) continue;
        if (child.textContent) add(meta, `annotation ${child.tagName}`, child.textContent);
        remove(child);
      }
    } else if (tagName === 'config:config-item-set' && element.getAttribute('config:name') === 'ooo:view-settings') {
      meta['view settings'] = 'position of the cursor, zoom, …';
      remove(element);
    } else if (tagName === 'config:config-item' && PRIVATE_SETTINGS.test(element.getAttribute('config:name') ?? '')) {
      if (element.textContent) meta[element.getAttribute('config:name')!] = element.textContent;
      remove(element);
    }
    for (const attribute of attributes(element)) {
      if (/^(officeooo|loext):.*rsid$/.test(attribute.name)) {
        meta['Revision session IDs'] = 'present';
        element.removeAttributeNode(attribute);
      }
    }
  }
  return meta;
}

const authors = (meta: Metadata): Metadata =>
  Object.fromEntries(Object.entries(meta).filter(([key]) => /^dc:/.test(key)).map(([k, v]) => [`revision ${k}`, v]));

function finish(doc: Document): Uint8Array {
  normalize(doc);
  return serializeXml(doc);
}

function cleanManifest(data: Uint8Array, kept: Set<string>): Uint8Array {
  const doc = parseXml(data);
  for (const element of elements(doc)) {
    if (element.localName === 'encryption-data') throw new CleaningError('Encrypted documents are not supported');
    if (element.localName !== 'file-entry') continue;
    const path = element.getAttribute('manifest:full-path') ?? '';
    // Folders are listed too
    if (path !== '/' && !(path.endsWith('/') ? [...kept].some((k) => k.startsWith(path)) : kept.has(path))) remove(element);
  }
  return finish(doc);
}

export const opendocument: Format = {
  id: 'opendocument',
  extensions: ['odt', 'ods', 'odp', 'odg', 'odc', 'odf', 'odi', 'ott', 'ots', 'otp', 'otg'],
  mimes: ['text', 'spreadsheet', 'presentation', 'graphics', 'chart', 'formula', 'image'].map(
    (kind) => `application/vnd.oasis.opendocument.${kind}`,
  ),
  sniff: isZip,
  async inspect(source, ctx) {
    const { members, metadata } = await readZip(source, ctx);
    const found = await inspectMembers(ctx, members, ({ name, data }) => {
      if (name === 'mimetype' || name === MANIFEST || name === 'manifest.rdf' || !data.length) return {};
      try {
        if (/(^|\/)meta\.xml$/.test(name)) {
          const doc = parseXml(data);
          const meta = describeLeaves(doc);
          for (const element of elements(doc)) {
            const key = element.getAttribute('meta:name');
            if (key) meta[key] = element.textContent ?? '';
          }
          return meta;
        }
        if (XML_PART.test(name)) return strip(parseXml(data));
      } catch {
        return { '(error)': 'harmful content' };
      }
      return isOmitted(name) ? { '(content)': 'will be removed' } : undefined;
    });
    return { ...metadata, ...found };
  },
  async clean(source, ctx) {
    const { members } = await readZip(source, ctx);
    const manifest = members.find((m) => m.name === MANIFEST);
    if (!manifest || !members.some((m) => m.name === 'content.xml')) throw new InvalidFileError('Not an OpenDocument file');
    if (/encryption-data/.test(decodeText(manifest.data))) throw new CleaningError('Encrypted documents are not supported');
    if (members.some((m) => /signatures\.xml$/.test(m.name))) ctx.warnings.push('The digital signature was removed');

    const cleaned = await cleanMembers(ctx, members, ({ name, data }) => {
      if (isOmitted(name)) return 'omit';
      if (!data.length || name === 'mimetype' || name === MANIFEST) return data;
      if (name === 'manifest.rdf') return finish(parseXml(data));
      if (XML_PART.test(name)) {
        const doc = parseXml(data);
        strip(doc);
        return finish(doc);
      }
      return 'clean';
    });
    const kept = new Set(cleaned.map((m) => m.name));
    return writeZip(
      cleaned.map((m) => (m.name === MANIFEST ? { ...m, data: cleanManifest(m.data, kept) } : m)),
      'mimetype',
    );
  },
};
