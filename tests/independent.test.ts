/** Checks the results with tools that have nothing in common with the library. */
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { cleaned, decode, exiftool, fixture, hasExiftool, hasFfmpeg, onDisk } from './helpers';

// What's left is needed to use the file, or computed by exiftool.
const STRUCTURAL: RegExp[] = [
  /^(File|Composite|JFIF|PNG|GIF|RIFF|PPM|BMP|Vorbis|Opus|MPEG|FLAC|SVG|HTML|XML|ZIP):/, /^APP14:/,
];
const ALLOWED: Record<string, RegExp> = {
  jpg: /^(IFD0:Orientation|IFD0:YCbCrPositioning|ExifIFD:.*Version|ICC-header:|ICC_Profile:(Red|Green|Blue|Media|Chromatic|ProfileDesc|ProfileCopy))/,
  webp: /^(IFD0:Orientation|ICC-header:|ICC_Profile:(Red|Green|Blue|Media|Chromatic|ProfileDesc|ProfileCopy))/,
  heic: /^(QuickTime:|Meta:|ICC-header:|ICC_Profile:(Red|Green|Blue|Media|Chromatic|ProfileDesc|ProfileCopy))/,
  tiff: /^IFD0:(SubfileType|Image|Bits|Compression|Photometric|Strip|Orientation|Samples|Rows|[XY]Resolution|ResolutionUnit|PlanarC)/,
  pdf: /^PDF:(PDFVersion|Linearized|PageCount|PageLayout|PageMode|EmbeddedImageFilter)/,
  wmv: /^ASF:/,
  mp4: /^(QuickTime|Track\d+|H264):/, mov: /^(QuickTime|Track\d+|H264):/, m4a: /^(QuickTime:|Track\d+:|iTunes:iTunSMPB$)/,
};
// Fields that are always there, but that should be empty
const EMPTY = /(Date|FileID|Author|Artist|Title|Comment|Make|Model|Software|Creator|Vendor|CompressorName|HandlerDescription|Manufacturer|ProfileID(?!C)|ProfileCopyright|ProfileDescription|Location|GPS|Encoder|Tool|MinorVersion|CodecName|CodecDescription)/;
// The name of the MP3 encoder is needed by players, but not its version. The rest are binary fields.
const isEmpty = (value: unknown) =>
  /^([\s0:.\-Z]*|1601:01:01 00:00:00Z)$/.test(String(value))
  || atob(/^base64:(.*)/.exec(String(value))?.[1] ?? '').startsWith('LAME     ');

describe.runIf(hasExiftool).concurrent.each([
  'dirty.jpg', 'rotated.jpg', 'dirty.png', 'dirty.webp', 'dirty.heic', 'transparent.heic', 'x265.heic',
  'dirty.gif', 'animated.gif', 'dirty.tiff', 'dirty.bmp', 'dirty.ppm',
  'dirty.svg', 'dirty.pdf', 'dirty.mp3', 'dirty.flac', 'dirty.ogg', 'dirty.opus', 'dirty.mp4', 'dirty.mov', 'dirty.m4a', 'gapless.m4a',
  'pcm.mov', 'fragmented.mp4', 'fragmented_dash.mp4', 'dirty.avi', 'dirty.wmv',
])('exiftool: %s', (name) => {
  it('finds nothing', async () => {
    const meta = await exiftool(await cleaned(fixture(name)));
    const allowed = ALLOWED[name.split('.').pop()!];
    const unexpected = Object.keys(meta).filter((k) => !STRUCTURAL.some((r) => r.test(k)) && !allowed?.test(k));
    expect(unexpected).toEqual([]);
    expect(Object.entries(meta).filter(([k, v]) => EMPTY.test(k) && !isEmpty(v))).toEqual([]);
    expect(meta['ExifTool:Warning']).toBeUndefined();
    expect(meta['File:Comment']).toBeUndefined();
  });
});

describe.runIf(hasFfmpeg).concurrent.each([
  'dirty.jpg', 'rotated.jpg', 'dirty.png', 'dirty.webp', 'dirty.gif', 'animated.gif', 'dirty.tiff', 'dirty.bmp',
  'dirty.mp3', 'dirty.flac', 'dirty.ogg', 'dirty.opus', 'dirty.mp4', 'dirty.mov', 'dirty.m4a', 'gapless.m4a', 'pcm.mov',
  'fragmented.mp4', 'fragmented_dash.mp4', 'dirty.avi', 'dirty.wmv',
])('ffmpeg: %s', (name) => {
  it('decodes to the very same content', async () => {
    // The cover of audio files is exposed as a video track
    const args = /\.(mp3|flac|ogg)$/.test(name) ? ['-vn'] : [];
    expect(await decode(await cleaned(fixture(name)), args)).toBe(await decode(fixture(name), args));
  });
});

it.runIf(hasFfmpeg)('keeps the video seekable', async () => {
  const seek = (input: File) => decode(input, ['-ss', '1']);
  for (const name of ['dirty.mp4', 'dirty.avi', 'dirty.wmv', 'dirty.mov']) {
    expect(await seek(await cleaned(fixture(name)))).toBe(await seek(fixture(name)));
  }
});

it.runIf(hasExiftool)('keeps the gapless playback of sounds, but nothing more', async () => {
  const meta = await exiftool(await cleaned(fixture('gapless.m4a')));
  expect(meta['iTunes:iTunSMPB']).toBe('0 400 50 ABB0 0 0 0 0 0 0 0 0');
});

it.runIf(hasExiftool)('keeps the orientation and the colours of photos', async () => {
  for (const name of ['rotated.jpg', 'dirty.webp', 'dirty.heic']) {
    const [before, after] = [await exiftool(fixture(name)), await exiftool(await cleaned(fixture(name)))];
    expect(after[name.endsWith('.heic') ? 'QuickTime:Rotation' : 'IFD0:Orientation']).toBe('Rotate 90 CW');
    for (const key of ['RedMatrixColumn', 'GreenMatrixColumn', 'BlueMatrixColumn', 'RedTRC', 'ChromaticAdaptation']) {
      expect(after[`ICC_Profile:${key}`]).toBeDefined();
      expect(after[`ICC_Profile:${key}`]).toEqual(before[`ICC_Profile:${key}`]);
    }
  }
});

const pdftotext = (input: File) => onDisk(input, (path) => execFileSync('pdftotext', ['-layout', path, '-']).toString());
const hasPoppler = (() => {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

it.runIf(hasPoppler)('keeps PDF files readable, and visually identical', async () => {
  const [before, after] = [fixture('dirty.pdf'), await cleaned(fixture('dirty.pdf'))];
  expect((await pdftotext(before)).length).toBeGreaterThan(1000);
  expect(await pdftotext(after)).toBe(await pdftotext(before));
  const render = (input: File) =>
    onDisk(input, (path) => execFileSync('pdftoppm', ['-r', '40', path], { maxBuffer: 1e9 }));
  expect((await render(after)).equals(await render(before))).toBe(true);
});

const hasTextutil = process.platform === 'darwin';
it.runIf(hasTextutil)('gives documents that other software can open', async () => {
  const text = (input: File) => onDisk(input, (path) => execFileSync('textutil', ['-convert', 'txt', '-stdout', path]).toString());
  for (const name of ['dirty.docx', 'dirty_with_nsid.docx', 'office_revision_session_ids.docx', 'dirty.odt']) {
    const before = await text(fixture(name));
    expect(before.trim()).not.toBe('');
    expect(await text(await cleaned(fixture(name)))).toBe(before);
  }
});

it.runIf(process.platform === 'darwin' && hasFfmpeg)('keeps HEIC photos identical for the decoder of Apple', async () => {
  const pixels = (input: File) => onDisk(input, (path) => {
    execFileSync('sips', ['-s', 'format', 'tiff', path, '--out', `${path}.tiff`], { stdio: 'ignore' });
    return execFileSync('ffmpeg', ['-v', 'error', '-i', `${path}.tiff`, '-f', 'framemd5', '-']).toString();
  });
  for (const name of ['dirty.heic', 'transparent.heic', 'x265.heic']) {
    expect(await pixels(await cleaned(fixture(name)))).toBe(await pixels(fixture(name)));
  }
});

it('removes the traces of the encoder from HEIC photos', async () => {
  const text = async (input: File) => Buffer.from(await input.arrayBuffer()).toString('latin1');
  expect(await text(fixture('x265.heic'))).toMatch(/x265/);
  expect(await text(await cleaned(fixture('x265.heic')))).not.toMatch(/x265|Secret|udes|crtt/);
});
