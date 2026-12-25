import { PDFDocument, PDFName, PDFString, StandardFonts } from '@cantoo/pdf-lib';
import { describe, expect, it } from 'vitest';
import { clean, inspect } from '../src/index';
import { bytes, cleaned, file, fixture, read, textOf, unzip, zip } from './helpers';

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (...items: [id: string, type: string, target: string, external?: boolean][]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([id, type, target, external]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${external ? ' TargetMode="External"' : ''}/>`)
    .join('')}</Relationships>`;
const types = (...parts: string[]) =>
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/>${parts
    .map((p) => `<Override PartName="/${p}" ContentType="application/xml"/>`)
    .join('')}</Types>`;
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="' + REL + '"';

function docx(body: string, extra: Record<string, string | Uint8Array> = {}, relationships = rels()) {
  return zip('a.docx', {
    '[Content_Types].xml': types('word/document.xml', ...Object.keys(extra)),
    '_rels/.rels': rels(['rId1', 'officeDocument', 'word/document.xml']),
    'word/document.xml': `<w:document ${W}><w:body>${body}</w:body></w:document>`,
    'word/_rels/document.xml.rels': relationships,
    ...extra,
  });
}
const documentOf = async (input: File) => textOf((await unzip(await cleaned(input)))['word/document.xml']);
const p = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

describe('Word', () => {
  it('keeps the order of the content', async () => {
    const table = `<w:tbl><w:tr><w:tc>${p('2')}</w:tc></w:tr></w:tbl>`;
    const out = await documentOf(docx(`${p('1')}${table}${p('3')}<w:sectPr/>`));
    expect(out.replace(/<[^>]+>/g, '').trim()).toBe('123');
  });

  it('applies revisions', async () => {
    const out = await documentOf(docx(
      `<w:p><w:pPr><w:rPr><w:del w:author="Bob" w:id="0"/></w:rPr><w:pPrChange w:author="Bob" w:id="9"><w:pPr/></w:pPrChange></w:pPr>`
      + `<w:del w:author="Bob" w:id="1"><w:r><w:delText>gone</w:delText></w:r></w:del>`
      + `<w:ins w:author="Bob" w:id="2"><w:r><w:t>new</w:t></w:r><w:del w:author="Al" w:id="3"><w:r><w:delText>also gone</w:delText></w:r></w:del><w:r><w:t>er</w:t></w:r></w:ins></w:p>`
      + `<w:tbl><w:tr><w:trPr><w:del w:author="Bob" w:id="4"/></w:trPr><w:tc>${p('deleted row')}</w:tc></w:tr></w:tbl>${p('end')}`,
    ));
    expect(out.replace(/<[^>]+>/g, '').trim()).toBe('newerend');
    expect(out).not.toMatch(/Bob|w:ins|w:del|Change|w:tbl/);
  });

  it('anonymizes comments, identifiers and picture names', async () => {
    const input = docx(
      `<w:p w:rsidR="00AB12CD"><w:r><w:t>text</w:t></w:r><w:r><w:commentReference w:id="0"/></w:r></w:p>`
      + '<wp:docPr xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" id="1" name="Image 1" descr="C:\\Users\\bob\\x.jpg"/>',
      { 'word/comments.xml': `<w:comments ${W}><w:comment w:id="0" w:author="Bob" w:initials="B" w:date="2020-01-01T00:00:00Z">${p('a comment')}</w:comment></w:comments>` },
      rels(['rId1', 'comments', 'comments.xml']),
    );
    expect((await inspect(input)).metadata).toMatchObject({ 'word/comments.xml': { 'comment author': 'Bob' } });
    const files = await unzip(await cleaned(input));
    const all = Object.values(files).map(textOf).join('');
    expect(all).toContain('a comment');
    expect(all).not.toMatch(/bob|rsid|2020-01|initials/i);
  });

  it('removes references to removed files', async () => {
    const input = docx(p('x'), {
      'docProps/custom.xml': '<a/>', 'customXml/item1.xml': '<a>secret</a>', 'word/people.xml': '<a/>',
      'word/settings.xml': `<w:settings ${W}><w:attachedTemplate r:id="rId1"/><w:rsids><w:rsid w:val="1"/></w:rsids><w:zoom w:percent="100"/></w:settings>`,
      'word/_rels/settings.xml.rels': rels(['rId1', 'attachedTemplate', 'file:///C:/Users/bob/Normal.dotm', true]),
    }, rels(['rId1', 'customXml', '../customXml/item1.xml'], ['rId2', 'people', 'people.xml'], ['rId3', 'settings', 'settings.xml'], ['rId4', 'hyperlink', 'https://example.com', true]));
    const files = await unzip(await cleaned(input));
    expect(Object.keys(files).sort()).toEqual([
      '[Content_Types].xml', '_rels/.rels', 'word/_rels/document.xml.rels', 'word/_rels/settings.xml.rels', 'word/document.xml', 'word/settings.xml',
    ]);
    const links = textOf(files['word/_rels/document.xml.rels']);
    expect(links).toContain('settings.xml');
    expect(links).toContain('https://example.com');
    expect(Object.values(files).map(textOf).join('')).not.toMatch(/customXml|people|bob|attachedTemplate|rsid|custom\.xml/);
  });

  it('removes revisions from the fixture', async () => {
    const out = await documentOf(fixture('revision.docx'));
    expect(out).not.toMatch(/<w:(ins|del)\b/);
  });
});

it('cleans Excel files', async () => {
  const S = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"`;
  const input = zip('a.xlsx', {
    '[Content_Types].xml': types('xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/calcChain.xml', 'docProps/core.xml'),
    '_rels/.rels': rels(['rId1', 'officeDocument', 'xl/workbook.xml']),
    'docProps/core.xml': '<cp:coreProperties xmlns:cp="urn:cp" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Bob</dc:creator></cp:coreProperties>',
    'xl/workbook.xml': `<workbook ${S} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><fileVersion appName="xl" rupBuild="1"/><mc:AlternateContent><mc:Choice Requires="x15"><x15ac:absPath url="C:\\Users\\bob\\" xmlns:x15ac="urn:x"/></mc:Choice></mc:AlternateContent><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': rels(['rId1', 'worksheet', 'worksheets/sheet1.xml'], ['rId2', 'calcChain', 'calcChain.xml']),
    'xl/calcChain.xml': '<calcChain/>',
    'xl/worksheets/sheet1.xml': `<worksheet ${S}><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData><pageSetup orientation="portrait" r:id="rId1"/><legacyDrawing r:id="rId2"/></worksheet>`,
    'xl/worksheets/_rels/sheet1.xml.rels': rels(['rId1', 'printerSettings', '../printerSettings/printerSettings1.bin'], ['rId2', 'vmlDrawing', '../drawings/vmlDrawing1.vml'], ['rId3', 'comments', '../comments1.xml']),
    'xl/printerSettings/printerSettings1.bin': 'Printer of Bob',
    'xl/drawings/vmlDrawing1.vml': '<xml/>',
    'xl/comments1.xml': `<comments ${S}><authors><author>Bob</author></authors><commentList/></comments>`,
  });
  expect((await inspect(input)).metadata).toMatchObject({
    'docProps/core.xml': { 'dc:creator': 'Bob' }, 'xl/workbook.xml': { absPath: 'C:\\Users\\bob\\' }, 'xl/comments1.xml': { 'comment author': 'Bob' },
  });
  const out = await cleaned(input);
  expect((await inspect(out)).metadata).toEqual({});
  const files = await unzip(out);
  const sheet = textOf(files['xl/worksheets/sheet1.xml']);
  expect(sheet).toContain('<v>42</v>');
  expect(sheet).toContain('<legacyDrawing r:id="rId2"/>');
  expect(sheet).toMatch(/<pageSetup orientation="portrait"\/>/);
  expect(textOf(files['xl/workbook.xml'])).toContain('r:id="rId1"');
  expect(Object.values(files).map(textOf).join('')).not.toMatch(/bob|printerSettings|calcChain|fileVersion/i);
});

it('cleans PowerPoint files', async () => {
  const P = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}"`;
  const input = zip('a.pptx', {
    '[Content_Types].xml': types('ppt/presentation.xml', 'ppt/slides/slide1.xml', 'ppt/commentAuthors.xml', 'ppt/viewProps.xml'),
    '_rels/.rels': rels(['rId1', 'officeDocument', 'ppt/presentation.xml']),
    'ppt/presentation.xml': `<p:presentation ${P}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels(['rId1', 'slide', 'slides/slide1.xml'], ['rId2', 'commentAuthors', 'commentAuthors.xml'], ['rId3', 'viewProps', 'viewProps.xml']),
    'ppt/viewProps.xml': '<a/>',
    'ppt/commentAuthors.xml': `<p:cmAuthorLst ${P}><p:cmAuthor id="0" name="Bob" initials="B"/></p:cmAuthorLst>`,
    'ppt/slides/slide1.xml': `<p:sld ${P}><p:pic><p:nvPicPr><p:cNvPr id="4" name="bob.jpg"/></p:nvPicPr><a:blip r:embed="rId1"/></p:pic><p:extLst><p:ext uri="{1}"><p14:creationId xmlns:p14="urn:p14" val="123"/></p:ext></p:extLst></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': rels(['rId1', 'image', '../media/image1.jpg']),
    'ppt/media/image1.jpg': read('rotated.jpg'),
  });
  const out = await cleaned(input);
  expect((await inspect(out)).metadata).toEqual({});
  const files = await unzip(out);
  const slide = textOf(files['ppt/slides/slide1.xml']);
  expect(slide).toContain('r:embed="rId1"');
  expect(slide).not.toMatch(/bob|creationId|extLst/);
  expect(textOf(files['ppt/commentAuthors.xml'])).not.toContain('Bob');
  expect(files['ppt/media/image1.jpg']).toEqual(await bytes(await cleaned(fixture('rotated.jpg'))));
});

it('cleans OpenDocument files', async () => {
  const files = await unzip(await cleaned(fixture('revision.odt')));
  const names = Object.keys(files);
  expect(names[0]).toBe('mimetype');
  expect(names).not.toContain('meta.xml');
  expect(names.filter((n) => /Thumbnails|Configurations2/.test(n))).toEqual([]);
  expect(textOf(files['content.xml'])).not.toMatch(/tracked-changes|change-start|rsid/);
  const manifest = textOf(files['META-INF/manifest.xml']);
  expect(manifest).toContain('content.xml');
  expect(manifest).not.toMatch(/meta\.xml|Thumbnails|Configurations2/);
});

it('gives a random identifier to EPUB files', async () => {
  const read = async () => {
    const files = await unzip(await cleaned(fixture('dirty.epub')));
    expect(Object.keys(files)[0]).toBe('mimetype');
    return /<dc:identifier id="id">([\da-f-]+)</.exec(textOf(files['OEBPS/content.opf']))![1];
  };
  expect(await read()).not.toBe(await read());
});

describe('PDF', () => {
  async function make() {
    const doc = await PDFDocument.create();
    doc.setAuthor('Bob');
    const page = doc.addPage([200, 200]);
    page.drawText('Hello', { font: await doc.embedFont(StandardFonts.Helvetica), x: 20, y: 100 });
    page.drawImage(await doc.embedJpg(read('rotated.jpg')), { x: 0, y: 0, width: 50, height: 50 });
    page.node.set(PDFName.of('PieceInfo'), doc.context.obj({ Secret: 'x' }));
    page.node.set(PDFName.of('Annots'), doc.context.obj([
      doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 10, 10], T: PDFString.of('Alice'), Contents: PDFString.of('A note'), M: PDFString.of('D:2020') })),
    ]));
    return doc;
  }

  it('cleans embedded images, annotations and private data', async () => {
    const input = file('a.pdf', await (await make()).save({ useObjectStreams: false }));
    const { metadata } = await inspect(input);
    expect(metadata).toMatchObject({ Author: 'Bob', 'Annotation authors': ['Alice'] });
    expect(JSON.stringify(metadata)).toContain('iPhone 15');
    const out = await cleaned(input);
    expect((await inspect(out)).metadata).toEqual({});
    const doc = await PDFDocument.load(await bytes(out), { updateMetadata: false });
    const raw = Buffer.from(await doc.save({ useObjectStreams: false })).toString('latin1');
    expect(raw).toContain('A note');
    expect(raw).not.toMatch(/Bob|Alice|PieceInfo|iPhone|D:2020/);
  });

  it('cleans attachments', async () => {
    const doc = await make();
    await doc.attach(read('rotated.jpg'), 'photo.jpg', { creationDate: new Date(), mimeType: 'image/jpeg' });
    const input = file('a.pdf', await doc.save());
    expect((await inspect(input)).metadata).toMatchObject({ 'Attachment photo.jpg': { Make: 'Apple' } });
    expect((await inspect(await cleaned(input))).metadata).toEqual({});

    await doc.attach(new Uint8Array(100), 'secret.bin');
    const unknown = file('b.pdf', await doc.save());
    await expect(clean(unknown)).rejects.toThrow(/secret\.bin/);
    const omitted = await clean(unknown, { unknownMembers: 'omit' });
    expect(omitted.warnings).toHaveLength(1);
    expect(JSON.stringify((await inspect(omitted.file)).metadata)).not.toContain('secret.bin');
  });

  it('removes previous revisions', async () => {
    const original = Buffer.from(await (await make()).save({ useObjectStreams: false })).toString('latin1');
    // Overrides the annotation, and adds an object that isn't used by anything
    const id = /(\d+) 0 obj\s*<<[^>]*\/T \(Alice\)/.exec(original)![1];
    const root = /\/Root (\d+ 0 R)/.exec(original)![1];
    const previous = /startxref\s+(\d+)/.exec(original)![1];
    const added = `\n${id} 0 obj\n<< /Type /Annot /Subtype /Text /Rect [0 0 10 10] /Contents (Redacted) >>\nendobj\n900 0 obj\n(orphan)\nendobj\n`;
    const at = original.length + 1;
    const second = at + added.indexOf('900 0 obj') - 1;
    const pad = (n: number) => String(n).padStart(10, '0');
    const updated = `${original}${added}xref\n${id} 1\n${pad(at)} 00000 n \n900 1\n${pad(second)} 00000 n \ntrailer\n<< /Size 901 /Root ${root} /Prev ${previous} >>\nstartxref\n${original.length + added.length}\n%%EOF`;
    const input = file('a.pdf', Buffer.from(updated, 'latin1'));
    expect((await inspect(input)).metadata).toHaveProperty(['Unused objects']);
    const doc = await PDFDocument.load(await bytes(await cleaned(input)), { updateMetadata: false });
    const raw = Buffer.from(await doc.save({ useObjectStreams: false })).toString('latin1');
    expect(raw).toContain('Redacted');
    expect(raw).not.toMatch(/A note|orphan/);
  });
});
