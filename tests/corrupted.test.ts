import { describe, expect, it } from 'vitest';
import { clean, CleaningError, inspect, InvalidFileError, isSupported, Mat2Error, UnsupportedFormatError } from '../src/index';
import { file, fixture, read } from './helpers';

describe('files with a wrong extension', () => {
  it.each([
    ['dirty.png', 'clean.pdf'], ['dirty.pdf', 'clean.png'], ['dirty.png', 'clean.torrent'], ['dirty.png', 'clean.odg'],
    ['dirty.png', 'clean.bmp'], ['dirty.png', 'clean.docx'], ['dirty.png', 'clean.flac'], ['dirty.png', 'clean.mp3'],
    ['dirty.mp3', 'clean.jpg'], ['dirty.torrent', 'clean.avi'], ['dirty.png', 'clean.tar'], ['dirty.png', 'clean.mp4'],
    ['dirty.png', 'clean.wmv'], ['dirty.png', 'clean.ogg'], ['dirty.png', 'clean.svg'], ['dirty.png', 'clean.css'],
    ['dirty.docx', 'clean.odt'], ['dirty.odt', 'clean.docx'], ['dirty.docx', 'clean.epub'], ['dirty.png', 'clean.ppm'],
    ['dirty.png', 'clean.heic'], ['dirty.mp4', 'clean.heic'], ['dirty.heic', 'clean.mp4'],
  ])('refuses %s as %s', async (name, as) => {
    await expect(clean(fixture(name, as))).rejects.toThrow(InvalidFileError);
  });
});

it('refuses unsupported files', async () => {
  for (const name of ['clean.py', 'noextension', 'photo.avif', 'archive.tar.bz2', '.txt.']) {
    expect(isSupported(file(name, 'test'))).toBe(false);
    await expect(inspect(file(name, 'test'))).rejects.toThrow(UnsupportedFormatError);
    await expect(clean(file(name, 'test'))).rejects.toMatchObject({ code: 'unsupported-format' });
  }
  await expect(clean(new Blob(['test']))).rejects.toThrow(UnsupportedFormatError);
});

it.each(['i-0e', 'i00e', '01:AAAAAAAAA', '1:aaa', 'd3:abci1e', 'de trailing', 'i1e', '', 'l'.repeat(100000)])(
  'refuses invalid torrents',
  async (content) => {
    await expect(clean(file('clean.torrent', content))).rejects.toThrow(InvalidFileError);
  },
);

it.each(['broken_xml_content_types.docx', 'no_content_types.docx'])('refuses %s', async (name) => {
  await expect(clean(fixture(name))).rejects.toThrow(InvalidFileError);
});

it.each(['embedded_corrupted.docx', 'embedded_corrupted.odt'])('shows metadata of %s, but refuses to clean it', async (name) => {
  expect((await inspect(fixture(name))).metadata).not.toEqual({});
  await expect(clean(fixture(name))).rejects.toThrow(Mat2Error);
});

it('fails properly on truncated and altered files', { timeout: 120000 }, async () => {
  const names = [
    'dirty.jpg', 'rotated.jpg', 'dirty.png', 'dirty.gif', 'dirty.webp', 'dirty.heic', 'x265.heic', 'dirty.tiff', 'dirty.bmp', 'dirty.ppm', 'dirty.docx',
    'dirty.odt', 'dirty.torrent', 'dirty.mp3', 'dirty.flac', 'dirty.ogg', 'dirty.opus', 'dirty.mov', 'fragmented.mp4', 'dirty.m4a',
    'dirty.avi', 'dirty.wmv', 'dirty.svg',
  ];
  let seed = 1;
  const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  for (const name of names) {
    const original = read(name);
    for (let i = 0; i < 30; i++) {
      let data = original.slice();
      if (i < 10) data = data.slice(0, random(data.length));
      else for (let j = 0; j < 5; j++) data[random(Math.min(data.length, 2000))] = random(256);
      for (const action of [inspect, clean]) {
        try {
          await action(file(name, data));
        } catch (error) {
          expect(error, `${name}, attempt ${i}: ${(error as Error).stack}`).toBeInstanceOf(Mat2Error);
        }
      }
    }
  }
});

it('refuses encrypted PDF files', async () => {
  const data = read('dirty.pdf');
  const text = Buffer.from(data).toString('latin1').replace(/\/Root /g, '/Encrypt 1 0 R /Root ');
  await expect(clean(file('a.pdf', new Uint8Array(Buffer.from(text, 'latin1'))))).rejects.toThrow(CleaningError);
});

it('can be aborted', async () => {
  await expect(clean(fixture('dirty.docx'), { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
  const controller = new AbortController();
  const promise = clean(fixture('dirty.docx'), { signal: controller.signal });
  controller.abort();
  await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
});

it('refuses invalid options', async () => {
  await expect(clean(fixture('dirty.jpg'), { unknownMembers: 'nope' as 'keep' })).rejects.toThrow(TypeError);
  await expect(clean(fixture('dirty.jpg'), { pdfMode: 'nope' as 'flatten' })).rejects.toThrow(TypeError);
});
