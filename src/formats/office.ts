import { cleanMembers, inspectMembers, type Member } from '../archive';
import { utf8 } from '../binary';
import { InvalidFileError } from '../errors';
import type { Context, Format, Metadata, Source } from '../types';
import {
  add, attributes, childElements, describeLeaves, type Document, type Element, elements, normalize, parseXml, remove, serializeXml, unwrap,
} from '../xml';
import { isZip, readZip, writeZip } from './zip';

const CONTENT_TYPES = '[Content_Types].xml';
const APP = 'docProps/app.xml';
const CORE = 'docProps/core.xml';

// Those are mandatory for some software, so they're emptied instead of being removed.
const EMPTY_PROPERTIES: Record<string, string> = {
  [APP]: '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"/>',
  [CORE]: '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"/>',
};

/** XML files that we know how to clean. */
const PARTS = [
  /^word\/(document\d*|endnotes|footnotes|fontTable|footer\d*|header\d*|styles|stylesWithEffects|settings|numbering|comments)\.xml$/,
  /^ppt\/(presentation|presProps|tableStyles|commentAuthors)\.xml$/,
  /^ppt\/(slides|slideLayouts|slideMasters|notesSlides|notesMasters|handoutMasters|comments)\/[a-zA-Z]+\d+\.xml$/,
  /^xl\/(workbook|sharedStrings|styles|metadata|comments\d*)\.xml$/,
  /^xl\/(worksheets|chartsheets|dialogsheets|tables|pivotTables|comments)\/[a-zA-Z]+\d+\.xml$/,
  /^xl\/pivotCache\/pivotCache(Definition|Records)\d+\.xml$/,
  /^(word|ppt|xl)\/theme\/(theme|themeOverride)\d+\.xml$/,
  /^(word|ppt|xl)\/(charts|diagrams|drawings)\/[a-zA-Z]+\d*\.xml$/,
  /^(word|ppt|xl)\/drawings\/vmlDrawing\d+\.vml$/,
];

/** Files that aren't needed to display the document. */
const OMIT = [
  /^customXml\//,
  /^docProps\//,
  /^docMetadata\//,
  /^_xmlsignatures\//,
  /^(word|ppt|xl)\/printerSettings\//,
  /^word\/(webSettings|people|commentsExtended|commentsIds|commentsExtensible)\.xml$/,
  /^word\/glossary\//,
  /^ppt\/(viewProps|revisionInfo|authors)\.xml$/,
  /^ppt\/(tags|changesInfos)\//,
  /^ppt\/comments\/modernComment/,
  /^xl\/(calcChain|sharedStringsRevision)\.xml$/,
  /^xl\/(threadedComments|persons|revisions)\//,
];

const isRels = (name: string) => /(^|\/)_rels\/[^/]*\.rels$/.test(name);
const isOmitted = (name: string) => !(name in EMPTY_PROPERTIES) && !isRels(name) && OMIT.some((r) => r.test(name));
const isPart = (name: string) => PARTS.some((r) => r.test(name));

/** Relationships are targeting outside files, whose path can be revealing. */
const PRIVATE_RELATIONSHIPS = /\/(attachedTemplate|mailMergeSource|mailMergeHeaderSource|customXml|thumbnail)$/;

const REVISION_REMOVED = new Set([
  'del', 'moveFrom', 'moveFromRangeStart', 'moveFromRangeEnd', 'moveToRangeStart', 'moveToRangeEnd',
  'rPrChange', 'pPrChange', 'sectPrChange', 'tblPrChange', 'tblGridChange', 'trPrChange', 'tcPrChange', 'tblPrExChange',
  'numberingChange', 'cellIns', 'cellMerge', 'customXmlInsRangeStart', 'customXmlInsRangeEnd', 'customXmlDelRangeStart',
  'customXmlDelRangeEnd', 'customXmlMoveFromRangeStart', 'customXmlMoveFromRangeEnd', 'customXmlMoveToRangeStart',
  'customXmlMoveToRangeEnd',
]);
const REVISION_UNWRAPPED = new Set(['ins', 'moveTo']);
/** Elements that are only there to identify something or someone. */
const PRIVATE_ELEMENTS = new Set([
  'w:rsid', 'w:rsids', 'w:nsid', 'w:attachedTemplate', 'w:docVars', 'w:mailMerge', 'w:trackRevisions', 'w:dataBinding',
  'w14:docId', 'w15:docId', 'w15:dataBinding', 'w15:webExtensionLinked', 'p:custDataLst',
  'fileVersion', 'fileSharing', 'customWorkbookViews', 'customSheetViews', 'xr:revisionPtr',
]);
/** Extensions that only contain random identifiers. */
const ID_EXTENSIONS = new Set(['creationId', 'modId', 'rowId', 'colId']);

const isWord = (element: Element) => /\/wordprocessingml\/(2006\/)?main$/.test(element.namespaceURI ?? '');
const looksLikeFile = (name: string) => /[\\/]|\.[a-z]{3,4}$/i.test(name);

function stripRevision(element: Element, meta: Metadata): boolean {
  if (!isWord(element)) return false;
  const name = element.localName!;
  if (!REVISION_REMOVED.has(name) && !REVISION_UNWRAPPED.has(name) && name !== 'cellDel') return false;
  add(meta, 'Revisions', element.getAttribute('w:author') || 'anonymous');
  const parent = element.parentNode as Element;
  if (parent.localName === 'trPr' && name === 'del') remove(parent.parentNode as Element); // the whole row
  else if (name === 'cellDel') remove(parent.parentNode as Element); // the whole cell
  else if (REVISION_UNWRAPPED.has(name)) unwrap(element);
  else remove(element);
  return true;
}

/** Strips a part of the document, and returns what was removed. */
function strip(doc: Document): Metadata {
  const meta: Metadata = {};
  const root = doc.documentElement!;
  for (const element of elements(doc)) {
    if (element !== root && !element.parentNode) continue;
    const { localName, tagName } = element;
    if (stripRevision(element, meta)) continue;

    if (PRIVATE_ELEMENTS.has(tagName)) {
      if (tagName === 'w:nsid') meta['Numbering IDs'] = 'present';
      else if (tagName.startsWith('w:rsid')) meta['Revision session IDs'] = 'present';
      else add(meta, tagName, Object.values(describeLeaves(element)).join(', ') || attributes(element).map((a) => a.value).join(', ') || 'present');
      remove(element);
      continue;
    }
    if (tagName === 'mc:AlternateContent') {
      // Excel stores the path of the file on the disk of its author.
      const path = elements(element).find((e) => e.localName === 'absPath');
      if (path) {
        meta.absPath = path.getAttribute('url') ?? '';
        remove(element);
        continue;
      }
    }
    if (localName === 'ext' || localName === 'extLst') {
      const children = childElements(element);
      if (localName === 'ext' && children.length && children.every((c) => ID_EXTENSIONS.has(c.localName!))) {
        meta['Object IDs'] = 'present';
        const list = element.parentNode as Element;
        remove(element);
        if (!childElements(list).length) remove(list);
        continue;
      }
    }

    const isComment = localName === 'comment' && isWord(element);
    for (const attribute of attributes(element)) {
      const { name, value } = attribute;
      const local = attribute.localName ?? name;
      if (/^w\w*:(rsid|paraId$|textId$|dateUtc$)/.test(name)) {
        meta['Revision session IDs'] = 'present';
      } else if (/^xr\d*:uid$/.test(name)) {
        meta['Object IDs'] = 'present';
      } else if (isComment && ['author', 'date', 'initials'].includes(local)) {
        if (value) add(meta, `comment ${local}`, value);
        if (local === 'author') {
          attribute.value = ''; // mandatory
          continue;
        }
      } else if (tagName === 'p:cm' && name === 'dt') {
        add(meta, 'comment date', value);
      } else if (tagName === 'p:cmAuthor' && (name === 'name' || name === 'initials')) {
        if (value) add(meta, `comment ${name === 'name' ? 'author' : name}`, value);
        attribute.value = '';
        continue;
      } else if (tagName === 'pivotCacheDefinition' && /^refreshed(By|Date|DateIso)$/.test(name)) {
        add(meta, name, value);
      } else if ((localName === 'cNvPr' || localName === 'docPr') && (name === 'name' || name === 'descr') && looksLikeFile(value)) {
        // The original filename of inserted pictures
        add(meta, 'Picture name', value);
        if (name === 'name') {
          attribute.value = 'Picture';
          continue;
        }
      } else if (/^o:(title|href)$/.test(name) && looksLikeFile(value)) {
        add(meta, 'Picture name', value);
      } else if (/^a:(theme|clrScheme|fontScheme|fmtScheme)$/.test(tagName) && name === 'name') {
        if (!value || value === 'Office') continue;
        add(meta, 'Theme name', value);
        attribute.value = tagName === 'a:theme' ? '' : 'Office';
        continue;
      } else continue;
      element.removeAttributeNode(attribute);
    }
    if (tagName === 'author' && (element.parentNode as Element).tagName === 'authors' && element.textContent) {
      add(meta, 'comment author', element.textContent);
      element.textContent = '';
    }
  }
  // A table without any row is invalid
  for (const table of elements(doc)) {
    if (table.localName === 'tbl' && isWord(table) && !elements(table).some((e) => e.localName === 'tr')) remove(table);
  }
  return meta;
}

/** Resolves the target of a relationship. */
function resolve(rels: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const path = rels.replace(/_rels\/[^/]*$/, '').split('/').slice(0, -1);
  for (const step of target.split('/')) {
    if (step === '..') path.pop();
    else if (step !== '.') path.push(step);
  }
  return path.join('/');
}

const sourceOf = (rels: string) => rels.replace(/_rels\/([^/]*)\.rels$/, '$1');

/**
 * Removes the references to files that are gone, since Microsoft Office
 * considers documents with dangling ones as corrupted.
 */
function removeDangling(members: Member[]): Member[] {
  const names = new Set(members.map((m) => m.name.toLowerCase()));
  const exists = (name: string) => names.has(decodeURI(name).toLowerCase());
  const out = new Map(members.map((m) => [m.name, m]));

  for (const { name, data } of members) {
    if (!isRels(name)) continue;
    const source = sourceOf(name);
    if (source && !source.endsWith('/') && !names.has(source.toLowerCase())) {
      out.delete(name);
      continue;
    }
    const doc = parseXml(data);
    const removed = new Set<string>();
    for (const element of childElements(doc.documentElement!)) {
      const external = element.getAttribute('TargetMode') === 'External';
      const target = (element.getAttribute('Target') ?? '').replace(/#.*$/, '');
      if (PRIVATE_RELATIONSHIPS.test(element.getAttribute('Type') ?? '') || (!external && target && !exists(resolve(name, target)))) {
        removed.add(element.getAttribute('Id') ?? '');
        remove(element);
      }
    }
    normalize(doc);
    out.set(name, { ...out.get(name)!, data: serializeXml(doc) });

    const part = members.find((m) => m.name.toLowerCase() === source.toLowerCase());
    if (!removed.size || !part || !isPart(part.name)) continue;
    const partDoc = parseXml(part.data);
    let changed = false;
    for (const element of elements(partDoc)) {
      for (const attribute of attributes(element)) {
        if (!/\/officeDocument\/(2006\/)?relationships$/.test(attribute.namespaceURI ?? '') || !removed.has(attribute.value)) continue;
        changed = true;
        if (/^(legacyDrawing|legacyDrawingHF|custData|tags)$/.test(element.localName!)) remove(element);
        else element.removeAttributeNode(attribute);
      }
    }
    if (changed) out.set(part.name, { ...part, data: serializeXml(partDoc) });
  }

  const types = out.get(CONTENT_TYPES)!;
  const doc = parseXml(types.data);
  for (const element of childElements(doc.documentElement!)) {
    if (element.localName === 'Override' && !exists((element.getAttribute('PartName') ?? '').replace(/^\//, ''))) remove(element);
  }
  normalize(doc);
  out.set(CONTENT_TYPES, { ...types, data: serializeXml(doc) });
  return [...out.values()];
}

async function open(source: Source, ctx: Context) {
  const zip = await readZip(source, ctx);
  const types = zip.members.find((m) => m.name === CONTENT_TYPES);
  if (!types) throw new InvalidFileError(`Not a Microsoft Office file: there is no ${CONTENT_TYPES}`);
  if (parseXml(types.data).documentElement!.localName !== 'Types') {
    throw new InvalidFileError(`Not a Microsoft Office file: invalid ${CONTENT_TYPES}`);
  }
  return zip;
}

export const office: Format = {
  id: 'office',
  extensions: ['docx', 'xlsx', 'pptx', 'dotx', 'xltx', 'potx', 'ppsx'],
  mimes: ['wordprocessingml.document', 'spreadsheetml.sheet', 'presentationml.presentation'].map(
    (kind) => `application/vnd.openxmlformats-officedocument.${kind}`,
  ),
  sniff: isZip,
  async inspect(source, ctx) {
    const { members, metadata } = await open(source, ctx);
    const found = await inspectMembers(ctx, members, ({ name, data }) => {
      if (!data.length || name === CONTENT_TYPES) return {};
      try {
        if (/^docProps\/.*\.xml$/.test(name)) {
          const doc = parseXml(data);
          const meta = describeLeaves(doc);
          for (const element of elements(doc)) {
            const key = element.getAttribute('name');
            if (key) meta[key] = element.textContent ?? '';
          }
          return meta;
        }
        if (isRels(name)) {
          const meta: Metadata = {};
          for (const element of elements(parseXml(data))) {
            const type = element.getAttribute('Type') ?? '';
            if (element.getAttribute('TargetMode') === 'External' && PRIVATE_RELATIONSHIPS.test(type)) {
              add(meta, type.replace(/.*\//, ''), element.getAttribute('Target') ?? '');
            }
          }
          return meta;
        }
        if (isPart(name)) return strip(parseXml(data));
      } catch {
        return { '(error)': 'harmful content' };
      }
      return isOmitted(name) ? { '(content)': 'will be removed' } : undefined;
    });
    return { ...metadata, ...found };
  },
  async clean(source, ctx) {
    const { members } = await open(source, ctx);
    if (members.some((m) => m.name.startsWith('_xmlsignatures/'))) ctx.warnings.push('The digital signature was removed');
    if (members.some((m) => /threadedComment|modernComment/.test(m.name))) ctx.warnings.push('Threaded comments were removed');

    const cleaned = await cleanMembers(ctx, members, ({ name, data }) => {
      if (name in EMPTY_PROPERTIES) {
        return utf8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${EMPTY_PROPERTIES[name]}`);
      }
      if (isOmitted(name)) return 'omit';
      if (!data.length || name === CONTENT_TYPES || isRels(name)) return data;
      if (!isPart(name)) return 'clean';
      const doc = parseXml(data);
      strip(doc);
      normalize(doc);
      return serializeXml(doc);
    });
    return writeZip(removeDangling(cleaned), CONTENT_TYPES);
  },
};
