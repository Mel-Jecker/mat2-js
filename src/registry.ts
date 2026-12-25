import { mp3, flac } from './formats/audio';
import { avi } from './formats/avi';
import { bmp, ppm } from './formats/bitmap';
import { css, html, ncx } from './formats/web';
import { epub } from './formats/epub';
import { gif } from './formats/gif';
import { heic } from './formats/heic';
import { jpeg } from './formats/jpeg';
import { mp4 } from './formats/mp4';
import { office } from './formats/office';
import { ogg } from './formats/ogg';
import { opendocument } from './formats/opendocument';
import { pdf } from './formats/pdf';
import { png } from './formats/png';
import { svg } from './formats/svg';
import { tar, tarGz } from './formats/tar';
import { text, torrent } from './formats/misc';
import { tiff } from './formats/tiff';
import { webp } from './formats/webp';
import { wmv } from './formats/wmv';
import { zip } from './formats/zip';
import type { Format } from './types';

export const FORMATS: Format[] = [
  jpeg, png, gif, webp, heic, tiff, bmp, ppm, svg, pdf,
  office, opendocument, epub,
  mp3, flac, ogg, mp4, avi, wmv,
  zip, tar, tarGz,
  html, ncx, css, torrent, text,
];

export function findFormat(name: string, mime = ''): Format | undefined {
  const base = name.toLowerCase().replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  // The extension has priority, since MIME types are guessed from it by browsers.
  if (dot !== -1 && dot < base.length - 1) {
    const extension = /\.tar\.\w+$/.exec(base)?.[0].slice(1) ?? base.slice(dot + 1);
    return FORMATS.find((f) => f.extensions.includes(extension));
  }
  const type = mime.toLowerCase().split(';')[0].trim();
  return type ? FORMATS.find((f) => f.mimes.includes(type)) : undefined;
}
