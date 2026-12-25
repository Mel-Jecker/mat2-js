import { CleaningError, InvalidFileError } from '../errors';
import { cleanDataUris, inspectDataUris } from '../nested';
import type { Format, Metadata, Source } from '../types';
import { add, attributes, childElements, type Document, type Element, normalize, parseXml, remove, serializeXml } from '../xml';
import { stripCssComments } from './web';

const SVG = 'http://www.w3.org/2000/svg';
const NAMESPACES = new Set([SVG, 'http://www.w3.org/1999/xhtml', 'http://www.w3.org/1998/Math/MathML']);
const ATTRIBUTE_NAMESPACES = new Set(['http://www.w3.org/1999/xlink', 'http://www.w3.org/XML/1998/namespace']);
const XMLNS = 'http://www.w3.org/2000/xmlns/';
const DESCRIPTIVE = new Set(['metadata', 'title', 'desc']);
const PRIVATE_CSS = /(^|;)\s*-inkscape-[^;]*/g;

async function load(source: Source): Promise<Document> {
  const bytes = await source.bytes();
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) throw new CleaningError('Compressed SVG files are not supported');
  const doc = parseXml(bytes);
  const root = doc.documentElement!;
  if (root.localName !== 'svg' || root.namespaceURI !== SVG) throw new InvalidFileError('Not an SVG file');
  return doc;
}

/** Strips everything that isn't SVG, and returns what was found. */
function strip(doc: Document): Metadata {
  const meta: Metadata = {};
  const describe = (element: Element) => {
    const children = childElements(element);
    for (const { name, value } of attributes(element)) {
      if (value && !name.startsWith('xmlns')) add(meta, `${element.tagName}@${name}`, value);
    }
    if (children.length) children.forEach(describe);
    else add(meta, element.tagName, element.textContent?.trim() || '(empty)');
  };
  const visit = (element: Element) => {
    if (
      !NAMESPACES.has(element.namespaceURI ?? '')
      || (element.namespaceURI === SVG && DESCRIPTIVE.has(element.localName!))
      || /ns\.adobe\.com/.test(element.getAttribute('requiredExtensions') ?? '')
    ) {
      describe(element);
      remove(element);
      return;
    }
    for (const attribute of attributes(element)) {
      const { name, value, namespaceURI } = attribute;
      if (namespaceURI === XMLNS || name === 'xmlns') {
        // The serializer adds back the namespaces that are really used.
        if (!NAMESPACES.has(value) && !ATTRIBUTE_NAMESPACES.has(value)) element.removeAttributeNode(attribute);
      } else if ((namespaceURI && !ATTRIBUTE_NAMESPACES.has(namespaceURI)) || name.startsWith('data-')) {
        add(meta, name, value);
        element.removeAttributeNode(attribute);
      } else if (name === 'style' && value.search(PRIVATE_CSS) !== -1) {
        add(meta, 'style', value.match(PRIVATE_CSS)!.join('').replace(/^;/, ''));
        element.setAttribute('style', value.replace(PRIVATE_CSS, '').replace(/^;/, ''));
      }
    }
    if (element.localName === 'style') {
      const css = element.textContent ?? '';
      const stripped = stripCssComments(css, (comment) => add(meta, 'CSS comment', comment.trim()));
      if (stripped !== css) element.textContent = stripped;
    }
    childElements(element).forEach(visit);
  };
  visit(doc.documentElement!);
  return meta;
}

function comments(doc: Document): Metadata {
  const meta: Metadata = {};
  const visit = (node: { childNodes: ArrayLike<any> }) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 8) add(meta, 'Comment', child.data.trim());
      else if (child.nodeType !== 7) visit(child);
    }
  };
  visit(doc);
  return meta;
}

const toText = (doc: Document) => new TextDecoder().decode(serializeXml(doc));
/** Newlines in attributes are escaped by the serializer, but have no meaning in base64. */
const compact = (text: string) =>
  text.replace(/data:image\/[^"']+/g, (uri) => (uri.includes(';base64,') ? uri.replace(/&#x?[\da-f]+;|\s+/gi, '') : uri));

export const svg: Format = {
  id: 'svg',
  extensions: ['svg'],
  mimes: ['image/svg+xml'],
  async inspect(source, ctx) {
    const doc = await load(source);
    const meta = { ...comments(doc), ...strip(doc) };
    return { ...meta, ...(await inspectDataUris(ctx, compact(toText(doc)))) };
  },
  async clean(source, ctx) {
    const doc = await load(source);
    strip(doc);
    normalize(doc);
    return new TextEncoder().encode(await cleanDataUris(ctx, compact(toText(doc))));
  },
};
