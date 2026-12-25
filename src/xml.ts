import { type Document, DOMParser, type Element, type Node, XMLSerializer } from '@xmldom/xmldom';
import { decodeStrict, decodeText, utf8 } from './binary';
import { InvalidFileError } from './errors';
import type { Metadata } from './types';

export type { Document, Element, Node };

const MAX_EXPANDED_SIZE = 64 * 1024 * 1024;

/** Expands the entities declared by the document itself, as Illustrator likes to do. */
function expandEntities(xml: string): string {
  const doctype = /<!DOCTYPE[^[>]*(\[[\s\S]*?\]\s*)?>/.exec(xml);
  if (!doctype) return xml;
  const entities = new Map<string, string>();
  for (const m of (doctype[1] ?? '').matchAll(/<!ENTITY\s+([\w.:-]+)\s+(?:"([^"]*)"|'([^']*)')\s*>/g)) {
    entities.set(m[1], m[2] ?? m[3]);
  }
  xml = xml.slice(0, doctype.index) + xml.slice(doctype.index + doctype[0].length);
  if (!entities.size) return xml;
  let size = xml.length;
  const expand = (text: string, depth: number): string =>
    text.replace(/&([\w.:-]+);/g, (match, name: string) => {
      const value = entities.get(name);
      if (value === undefined) return match;
      size += value.length;
      if (depth > 8 || size > MAX_EXPANDED_SIZE) throw new InvalidFileError('Too many XML entities');
      return expand(value, depth + 1);
    });
  return expand(xml, 0);
}

export function parseXml(data: Uint8Array | string): Document {
  const xml = expandEntities((typeof data === 'string' ? data : decodeXml(data)).replace(/^\uFEFF/, ''));
  try {
    const doc = new DOMParser({
      onError: (level, message) => {
        if (level !== 'warning') throw new Error(message);
      },
    }).parseFromString(xml, 'text/xml');
    if (doc.documentElement) return doc;
  } catch (cause) {
    throw new InvalidFileError('Invalid XML', { cause });
  }
  throw new InvalidFileError('Invalid XML');
}

function decodeXml(data: Uint8Array): string {
  const declared = /^\s*<\?xml[^>]*\sencoding=["']([\w.-]+)["']/.exec(decodeText(data.subarray(0, 200)))?.[1];
  if (!declared || /^utf-?(8|16)/i.test(declared)) return decodeStrict(data);
  try {
    return new TextDecoder(declared, { fatal: true }).decode(data);
  } catch (cause) {
    throw new InvalidFileError(`Unable to decode XML as ${declared}`, { cause });
  }
}

export function serializeXml(doc: Document): Uint8Array {
  const body = new XMLSerializer().serializeToString(doc.documentElement!);
  return utf8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}`);
}

export function elements(root: Document | Element): Element[] {
  return Array.from(root.getElementsByTagName('*'));
}

export function childElements(node: Node): Element[] {
  return Array.from(node.childNodes).filter((n): n is Element => n.nodeType === 1);
}

export function attributes(element: Element) {
  return Array.from(element.attributes);
}

export function remove(node: Node): void {
  node.parentNode?.removeChild(node);
}

/** Replaces an element with its children. */
export function unwrap(element: Element): void {
  while (element.firstChild) element.parentNode!.insertBefore(element.firstChild, element);
  remove(element);
}

/**
 * Removes comments and processing instructions, and sorts attributes:
 * their order is enough to tell which software produced the file.
 */
export function normalize(doc: Document): void {
  const visit = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 7 || child.nodeType === 8) remove(child);
      else visit(child);
    }
  };
  visit(doc);
  for (const element of elements(doc)) {
    const sorted = attributes(element).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const attribute of sorted) element.removeAttributeNode(attribute);
    for (const attribute of sorted) element.setAttributeNodeNS(attribute);
  }
}

/** Collects the text of every leaf, keyed by tag name. */
export function describeLeaves(root: Document | Element): Metadata {
  const meta: Metadata = {};
  for (const element of elements(root)) {
    if (childElements(element).length) continue;
    const text = element.textContent?.trim();
    if (text) add(meta, element.tagName, text);
  }
  return meta;
}

export function add(meta: Metadata, key: string, value: string): void {
  const previous = meta[key];
  if (previous === undefined) meta[key] = value;
  else if (previous !== value) meta[key] = `${previous}, ${value}`;
}

/** Reads an XMP packet: properties are stored both as attributes and elements. */
export function readXmp(data: Uint8Array): Metadata {
  let doc: Document;
  try {
    // Packets are padded with whitespaces, or NUL in some cases.
    doc = parseXml(decodeText(data).replace(/\0+$/, '').trim());
  } catch {
    return { XMP: `(unreadable, ${data.length} bytes)` };
  }
  const meta: Metadata = {};
  for (const element of [doc.documentElement!, ...elements(doc.documentElement!)]) {
    for (const { name, value } of attributes(element)) {
      if (!/^(xmlns|rdf|xml)(:|$)/.test(name) && value) add(meta, name === 'x:xmptk' ? 'XMPToolkit' : name, value);
    }
    if (childElements(element).length) continue;
    const text = element.textContent?.trim();
    if (!text) continue;
    let named: Element = element;
    while (named.tagName.startsWith('rdf:') && named.parentNode?.nodeType === 1) named = named.parentNode as Element;
    add(meta, named.tagName, text);
  }
  return Object.keys(meta).length ? meta : { XMP: '(empty packet)' };
}
