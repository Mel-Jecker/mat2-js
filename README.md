# mat2-js

Read and remove the metadata of files, directly in the browser.

This is a JavaScript rewrite of [mat2](https://0xacab.org/jvoisin/mat2), the
Metadata Anonymisation Toolkit. Files never leave the device of the user:
there is no server, and no external tool.

```js
import { clean, inspect, isSupported } from 'mat2-js';

input.addEventListener('change', async () => {
  const file = input.files[0];
  if (!isSupported(file)) return;

  const { metadata } = await inspect(file);
  // { Make: 'Apple', GPSLatitude: 46.5191, GPSLongitude: 6.5668, … }

  const { file: cleaned, warnings } = await clean(file);
  // `cleaned` is a new File, with the same name, that's ready to be uploaded.
});
```

# Installation

The package isn't published on npm. Build it with Node.js 22.13 or later:

```bash
npm install
npm run build
```

- **With a bundler**, import `dist/index.js`.
- **With a `<script>` tag**, for example from a WordPress plugin, copy the whole
  `dist/global` folder, and load `mat2.min.js`: everything is in `window.Mat2`.
  The other files are only downloaded when dealing with PDF files.

The library guesses where its files are. When this isn't possible, because it's
bundled or concatenated with other scripts, tell it where `dist/global` is:

```js
Mat2.configure({ baseUrl: 'https://example.com/wp-content/plugins/example/mat2/' });
```

The core is about 75 KB gzipped, plus 250 KB for PDF files, and 800 KB to
flatten them.

# API

## `inspect(file, options?)`

Resolves to `{ format, metadata }`. For archives and documents, `metadata`
contains one object per embedded file.

## `clean(file, options?)`

Resolves to `{ file, format, warnings }`.

| Option | Default | |
|---|---|---|
| `unknownMembers` | `'abort'` | What to do with embedded files that aren't supported: `'abort'`, `'omit'` them, or `'keep'` them **without cleaning them**. The last two add a warning. |
| `pdfMode` | `'structure'` | `'structure'` keeps the text of PDF files selectable. `'flatten'` turns pages into images: it's more thorough, but the result can't be searched, nor used by screen readers. |

Those options are also available for `inspect`:

| Option | Default | |
|---|---|---|
| `name` | `file.name` | Mandatory for a `Blob`, unless it has a type. |
| `signal` | | An `AbortSignal`. |
| `maxArchiveSize` | 1 GiB | Limits the total size of archives, once decompressed. |
| `maxDepth` | 8 | Limits how deep files can be nested. |

## Errors

If something goes wrong, `clean` throws instead of returning a file that's only
partially cleaned. All errors are extending `Mat2Error`, and have a `code`:

| Class | `code` | |
|---|---|---|
| `UnsupportedFormatError` | `unsupported-format` | There is no cleaner for this file, or for one of its members. |
| `InvalidFileError` | `invalid-file` | The file is corrupted, or doesn't match its extension. |
| `CleaningError` | `cleaning-failed` | The file can't be safely cleaned: encrypted document, too large archive, … |

# Supported formats

| | |
|---|---|
| Images | JPEG, PNG, GIF, WebP, HEIC, TIFF, BMP, PPM, SVG |
| Documents | PDF, DOCX, XLSX, PPTX, OpenDocument (ODT, ODS, ODP, ODG, …), EPUB |
| Audio | MP3, FLAC, OGG (Vorbis and Opus), M4A |
| Video | MP4, MOV, AVI, WMV |
| Archives | ZIP, TAR, TAR.GZ |
| Others | HTML, XHTML, CSS, NCX, torrent, plain text |

AVIF, WebM, RAR, `.tar.bz2`, `.tar.xz`, and the old binary formats of
Microsoft Office aren't supported.

# Limits

Please read the [threat model](./doc/threat_model.md), and the
[implementation notes](./doc/implementation_notes.md), to know what is removed
and what isn't. Notably:

- The content itself isn't altered: neither faces on a picture, nor names in
  the text of a document.
- HEIC photos lose their HDR version, depth map and embedded video: only what's
  displayed by default is kept.
- Watermarks and steganography aren't detected.
- Encoders can leave their name inside of compressed audio and video.
- This isn't a security sanitizer: scripts are kept in HTML, SVG and PDF files.

# Demo

`npm run demo` serves a small page to try the library with your own files, on
<http://127.0.0.1:8123/demo/>.

# Tests

```bash
npm test               # requires exiftool, FFmpeg and Poppler to run everything
npm run test:browser   # requires `npx playwright install`
```

# License

This library is free software: you can redistribute it and/or modify it under
the terms of the GNU Lesser General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version. See the [LICENSE](./LICENSE) file. The licenses of the bundled
dependencies are in `dist/THIRD-PARTY-LICENSES.txt`.

mat2 is copyright 2018 Julien (jvoisin) Voisin <julien.voisin+mat2@dustri.org>,
and its logo is copyright 2016 Marie Rose.

The `tests/data/dirty_with_nsid.docx` file is licensed under GPLv3, and was
borrowed from the [Calibre project](https://calibre-ebook.com/downloads/demos/demo.docx).
