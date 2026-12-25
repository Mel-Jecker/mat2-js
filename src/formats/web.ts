import { decodeStrict, latin1, utf8 } from '../binary';
import { InvalidFileError } from '../errors';
import { cleanDataUris, inspectDataUris } from '../nested';
import type { Format, Metadata, Source } from '../types';
import { childElements, describeLeaves, elements, normalize, parseXml, serializeXml } from '../xml';

// Strings and unquoted URLs can contain things looking like comments.
const CSS_TOKEN = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\(\s*[^"')\s][^)]*\)|\/\*[\s\S]*?(?:\*\/|$)/gi;

export function stripCssComments(css: string, onComment?: (comment: string) => void): string {
  return css.replace(CSS_TOKEN, (token) => {
    if (!token.startsWith('/*')) return token;
    onComment?.(token.slice(2).replace(/\*\/$/, ''));
    return '';
  });
}

function describeCss(css: string): Metadata {
  const meta: Metadata = {};
  stripCssComments(css, (comment) => {
    for (const line of comment.split(/\r?\n/)) {
      const parts = line.split(':');
      const text = line.replace(/^[\s*]+|[\s*]+$/g, '');
      if (parts.length === 2) meta[parts[0].replace(/^[\s*]+|[\s*]+$/g, '')] = parts[1].trim();
      else if (text) meta['harmful data'] = text;
    }
    if (!comment.trim()) meta['harmful data'] = 'empty comment';
  });
  return meta;
}

export const css: Format = {
  id: 'css',
  extensions: ['css'],
  mimes: ['text/css'],
  async inspect(source, ctx) {
    const text = decodeStrict(await source.bytes());
    return { ...describeCss(text), ...(await inspectDataUris(ctx, text)) };
  },
  async clean(source, ctx) {
    return utf8(await cleanDataUris(ctx, stripCssComments(decodeStrict(await source.bytes()))));
  },
};

const VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
// Elements whose closing tag can be left out.
const OPTIONAL_END = new Set([
  'html', 'head', 'body', 'p', 'li', 'dt', 'dd', 'option', 'optgroup', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot',
  'colgroup', 'caption', 'rt', 'rp',
]);
const RAW = new Set(['script', 'style', 'textarea', 'xmp', 'noembed', 'noframes', 'iframe']);

const TOKEN = new RegExp(
  [
    '<!--[\\s\\S]*?(?:-->|$)', // comment
    '<!\\[CDATA\\[[\\s\\S]*?\\]\\]>',
    '<[!?][^>]*>', // doctype, or processing instruction
    '<\\/([a-zA-Z][^\\s/>]*)[^>]*>', // closing tag
    '<([a-zA-Z][^\\s/>]*)((?:[^>"\'=]|=\\s*"[^"]*"|=\\s*\'[^\']*\'|=|["\'])*?)>', // opening tag
  ].join('|'),
  'g',
);

function parseAttributes(raw: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const m of raw.matchAll(/([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    attributes.set(m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attributes;
}

/** The `<meta>` that change how a page is displayed, in a normalized form. */
function functionalMeta(attributes: Map<string, string>): string | undefined {
  if (attributes.has('charset') || attributes.get('http-equiv')?.toLowerCase() === 'content-type') {
    return '<meta charset="utf-8"/>';
  }
  if (attributes.get('name')?.toLowerCase() === 'viewport') {
    return `<meta name="viewport" content="${(attributes.get('content') ?? '').replace(/"/g, '&quot;')}"/>`;
  }
  return undefined;
}

interface Html {
  output: string;
  metadata: Metadata;
}

/**
 * Browsers are able to make sense of anything, but we're refusing documents
 * with mismatched tags, since we might not see them in the way a browser would.
 */
function processHtml(input: string): Html {
  let output = '';
  const metadata: Metadata = {};
  const stack: string[] = [];
  let titles = 0; // titles are mandatory, so they're kept, but emptied
  let titleText = '';
  const xhtml = /^\s*(<\?xml|<!DOCTYPE[^>]*XHTML)/i.test(input);

  const emit = (text: string) => {
    if (titles) titleText += text;
    else output += text;
  };

  TOKEN.lastIndex = 0;
  let at = 0;
  for (let match = TOKEN.exec(input); match; match = TOKEN.exec(input)) {
    emit(input.slice(at, match.index));
    at = TOKEN.lastIndex;
    const [token, closing, opening, rawAttributes] = match;

    if (closing) {
      const tag = closing.toLowerCase();
      if (VOID.has(tag)) continue; // meaningless
      while (stack.length && stack[stack.length - 1] !== tag && OPTIONAL_END.has(stack[stack.length - 1])) stack.pop();
      if (stack[stack.length - 1] !== tag) {
        if (tag === 'p' || tag === 'br') continue;
        throw new InvalidFileError(`The closing tag ${closing} doesn't match any opened tag`);
      }
      stack.pop();
      if (tag === 'title') titles--;
      emit(`</${closing}>`);
    } else if (opening) {
      const tag = opening.toLowerCase();
      if (tag === 'meta') {
        const attributes = parseAttributes(rawAttributes);
        const functional = functionalMeta(attributes);
        if (functional) emit(functional);
        else if (attributes.size) {
          const name = attributes.get('name') ?? attributes.get('property') ?? attributes.get('http-equiv');
          metadata[name || 'harmful metadata'] = attributes.get('content') || 'harmful data';
        }
        continue;
      }
      emit(token);
      if (VOID.has(tag) || (/\/\s*$/.test(rawAttributes) && (xhtml || !RAW.has(tag)))) continue;
      if (RAW.has(tag)) {
        const end = new RegExp(`</${tag}[^>]*>`, 'gi');
        end.lastIndex = at;
        const close = end.exec(input);
        if (!close) throw new InvalidFileError(`The tag ${opening} is never closed`);
        const content = input.slice(at, close.index);
        at = TOKEN.lastIndex = end.lastIndex;
        if (tag === 'style') {
          emit(stripCssComments(content, (c) => (metadata['CSS comment'] = c.trim() || 'empty comment')));
        } else if (tag === 'script' && /ld\+json/i.test(rawAttributes)) {
          // Structured data only exist for search engines
          output = output.slice(0, output.length - token.length);
          metadata['JSON-LD'] = content.trim();
          continue;
        } else emit(content);
        emit(close[0]);
        continue;
      }
      stack.push(tag);
      if (tag === 'title') titles++;
    } else if (token.startsWith('<!--')) {
      metadata.Comment = token.replace(/^<!--|-->$/g, '').trim() || 'empty comment';
    } else if (token.startsWith('<?') && !/^<\?xml\s/i.test(token)) {
      metadata['Processing instruction'] = token;
    } else {
      emit(token.replace(/(<\?xml[^>]*encoding=)["'][^"']*["']/i, '$1"utf-8"'));
    }
  }
  emit(input.slice(at));

  const unclosed = stack.filter((tag) => !OPTIONAL_END.has(tag));
  if (unclosed.length) throw new InvalidFileError(`Some tags were left unclosed: ${unclosed.join(', ')}`);
  const title = titleText.replace(/<\/title>/gi, '').trim();
  if (title) metadata.title = title;
  return { output, metadata };
}

async function readHtml(source: Source): Promise<string> {
  const bytes = await source.bytes();
  const head = latin1(bytes, 0, 1024);
  const charset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1] ?? /<\?xml[^>]*encoding=["']([\w-]+)/i.exec(head)?.[1];
  if (charset && !/^utf-?(8|16)/i.test(charset) && bytes[0] !== 0xff && bytes[0] !== 0xfe) {
    try {
      return new TextDecoder(charset, { fatal: true }).decode(bytes);
    } catch (cause) {
      throw new InvalidFileError(`Unable to decode the file as ${charset}`, { cause });
    }
  }
  return decodeStrict(bytes);
}

export const html: Format = {
  id: 'html',
  extensions: ['html', 'htm', 'xhtml', 'xht'],
  mimes: ['text/html', 'application/xhtml+xml'],
  async inspect(source, ctx) {
    const { output, metadata } = processHtml(await readHtml(source));
    return { ...metadata, ...(await inspectDataUris(ctx, output)) };
  },
  async clean(source, ctx) {
    const { output } = processHtml(await readHtml(source));
    return utf8(await cleanDataUris(ctx, output));
  },
};

/** Navigation files of EPUB */
export const ncx: Format = {
  id: 'ncx',
  extensions: ['ncx'],
  mimes: ['application/x-dtbncx+xml'],
  async inspect(source) {
    const root = parseXml(await source.bytes()).documentElement!;
    const meta: Metadata = {};
    for (const child of childElements(root)) {
      if (child.localName === 'head') {
        for (const element of elements(child)) {
          const content = element.getAttribute('content');
          if (content) meta[element.getAttribute('name') || 'harmful metadata'] = content;
        }
      } else if (child.localName === 'docTitle' || child.localName === 'docAuthor') {
        const text = Object.values(describeLeaves(child)).join(', ');
        if (text) meta[child.localName] = text;
      }
    }
    return meta;
  },
  async clean(source) {
    const doc = parseXml(await source.bytes());
    for (const child of childElements(doc.documentElement!)) {
      if (child.localName === 'head') {
        child.textContent = '';
        const element = doc.createElementNS(child.namespaceURI, 'meta');
        element.setAttribute('name', '');
        element.setAttribute('content', '');
        child.appendChild(element);
      } else if (child.localName === 'docTitle' || child.localName === 'docAuthor') {
        for (const element of elements(child)) if (!childElements(element).length) element.textContent = '';
      }
    }
    normalize(doc);
    return serializeXml(doc);
  },
};
