import { describe, expect, it } from 'vitest';
import { clean, inspect } from '../src/index';
import { fixture } from './helpers';

// Mostly comes from the testsuite of mat2
const CASES: [name: string, expected: Record<string, unknown>][] = [
  ['dirty.pdf', { Producer: 'pdfTeX-1.40.14', Creator: "'Certified by IEEE PDFeXpress at 03/19/2016 2:56:07 AM'" }],
  ['dirty.png', { Comment: 'This is a comment, be careful!' }],
  ['dirty.jpg', { Comment: 'Created with GIMP' }],
  ['rotated.jpg', { Make: 'Apple', Model: 'iPhone 15', GPSLatitude: 46.5191, GPSLongitude: -6.5668, 'dc:creator': 'John Doe', City: 'Lausanne' }],
  ['dirty.webp', { Make: 'Apple', 'dc:creator': 'John Doe', ProfileCopyright: expect.stringContaining('Apple') }],
  ['dirty.heic', {
    Make: 'Apple', GPSLatitude: 46.5191, GPSLongitude: -6.5668, 'dc:creator': 'John Doe', ThumbnailImage: '(embedded thumbnail)',
    AuxiliaryImages: ['urn:com:apple:photo:2020:aux:hdrgainmap', 'urn:com:apple:photo:2018:aux:portraiteffectsmatte'],
  }],
  ['transparent.heic', { Software: 'Secret' }],
  ['x265.heic', {
    Encoder: expect.stringContaining('x265'), UserDescription: 'en Secret A secret description', ItemName: 'Secret name',
    HandlerDescription: 'Secret software', EmbeddedVideo: expect.any(String), CreationTime: expect.any(String),
  }],
  ['dirty.gif', { Comment: 'this is a test comment' }],
  ['animated.gif', { Comment: 'Secret' }],
  ['dirty.tiff', { Model: 'C7070WZ' }],
  ['dirty.ppm', { 1: '# A metadata' }],
  ['dirty.bmp', {}],
  ['dirty.svg', { 'inkscape:version': expect.stringContaining('0.92.3') }],
  ['dirty.torrent', { 'created by': 'mktorrent 1.0' }],
  ['dirty.odt', { 'meta.xml': expect.objectContaining({ 'meta:generator': 'LibreOffice/3.3$Unix LibreOffice_project/330m19$Build-202' }) }],
  ['weird_producer.odt', {}],
  ['dirty.odf', { 'meta.xml': expect.objectContaining({ 'meta:creation-date': '2018-04-23T00:18:59.438231281' }) }],
  ['dirty.odg', { 'meta.xml': expect.objectContaining({ 'dc:date': '2018-04-23T00:26:59.385838550' }) }],
  ['revision.odt', { 'content.xml': expect.objectContaining({ Revisions: 'tracked changes' }) }],
  ['dirty.docx', {
    'docProps/app.xml': expect.objectContaining({ Application: 'LibreOffice/5.4.5.1$Linux_X86_64 LibreOffice_project/40m0$Build-1' }),
    'word/media/image1.png': expect.objectContaining({ Comment: 'This is a comment, be careful!' }),
  }],
  ['dirty_with_nsid.docx', { 'word/numbering.xml': expect.objectContaining({ 'Numbering IDs': 'present' }) }],
  ['office_revision_session_ids.docx', { 'word/document.xml': expect.objectContaining({ 'Revision session IDs': 'present' }) }],
  ['revision.docx', { 'word/document.xml': expect.objectContaining({ Revisions: expect.any(String) }) }],
  ['dirty.epub', { 'OEBPS/content.opf': expect.objectContaining({ 'dc:source': 'http://www.gutenberg.org/files/58820/58820-h/58820-h.htm' }) }],
  ['dirty.mp3', { TXXX: undefined, 'TXXX:I am a ': 'various comment', Encoder: 'LAME3.99r' }],
  ['dirty.ogg', { comments: 'Thank you for using MAT !' }],
  ['dirty.opus', { artist: 'Secret' }],
  ['dirty.flac', { comments: 'Thank you for using MAT !' }],
  ['dirty.mp4', { Encoder: 'HandBrake 0.9.4 2009112300' }],
  ['dirty.mov', { 'com.apple.quicktime.location.ISO6709': expect.stringContaining('+46.5191'), CreateDate: '2024-01-02T03:04:05.000Z' }],
  ['fragmented.mp4', { Title: 'Secret' }],
  ['fragmented_dash.mp4', { Title: 'Secret' }],
  ['dirty.m4a', { Artist: 'Secret' }],
  ['gapless.m4a', { CreateDate: '2024-01-02T03:04:05.000Z', Artist: 'Secret', iTunSMPB: expect.stringContaining('12345678') }],
  ['pcm.mov', { Artist: 'Secret' }],
  ['dirty.avi', { Software: 'MEncoder SVN-r33148-4.0.1' }],
  ['dirty.wmv', { AudioCodecName: 'Windows Media Audio V8' }],
  ['dirty.css', { version: '1.0', author: 'jvoisin' }],
  ['dirty.html', { author: 'jvoisin', generator: 'vim' }],
  ['dirty.txt', {}],
];

describe.each(CASES)('%s', (name, expected) => {
  it('shows metadata', async () => {
    const { metadata } = await inspect(fixture(name));
    expect(metadata).toMatchObject(Object.fromEntries(Object.entries(expected).filter(([, v]) => v !== undefined)));
  });

  it('removes everything, and can be cleaned again', async () => {
    const { file, format } = await clean(fixture(name));
    expect(file.name).toBe(name);
    expect(file.lastModified).toBe(0);
    expect(await inspect(file)).toEqual({ format, metadata: {} });
    const again = await clean(file);
    expect((await inspect(again.file)).metadata).toEqual({});
    if (format !== 'epub') expect(again.file.size).toBe(file.size); // it has a random identifier
  });

  it('gives the same result for the same content', async () => {
    if (name === 'dirty.epub') return;
    const [a, b] = await Promise.all([clean(fixture(name)), clean(fixture(name))]);
    expect(Buffer.from(await a.file.arrayBuffer()).equals(Buffer.from(await b.file.arrayBuffer()))).toBe(true);
  });
});
