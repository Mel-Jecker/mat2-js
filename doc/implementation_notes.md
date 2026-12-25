Implementation notes
====================

General principles
------------------

Files are parsed, and rebuilt with only what's needed to use them. Unknown
elements are thus removed, except in formats where they can't be told apart
from actual content. Images, sounds and videos are never re-encoded.

Images
------

The orientation of photos is kept, since they would be displayed sideways
without it. Colour profiles are kept too, but only the parts that are taking
part in the conversion of colours: names, dates and identifiers are blanked.

HEIC
----

Only the visible images are kept, with their tiles and their transparency. Their
rotation is a property of the image, so the Exif block is entirely removed. So
are thumbnails, depth maps, masks of people, HDR gain maps, embedded videos, and
the texts that encoders are leaving in the compressed data. Removing the HDR gain
map or a video adds a warning. Sequences of images without a main one aren't
supported.

PDF
---

By default, the structure of the document is kept. The following are removed:
document information, XMP, authors and dates of annotations, private data of
applications, thumbnails, digital signatures, and everything that isn't
referenced any more, like previous revisions. Embedded JPEG and JPEG 2000 images
and attachments are cleaned. The names inside of embedded fonts and the content
of the pages are left untouched.

With `pdfMode: 'flatten'`, pages are rendered as images, like mat2 does. Browsers
with protections against fingerprinting can slightly alter the pixels.

Office documents
----------------

- Revisions are applied, then removed.
- The text of comments is kept, but not their author and date. The threaded
  comments of recent versions of Microsoft Office are removed, with a warning.
- Unknown parts, like macros and embedded fonts, are considered as unsupported
  files: see the `unknownMembers` option.

Archives
--------

Members are cleaned recursively. By default, an unsupported member aborts the
whole operation. Archives with path traversals, absolute paths, duplicates,
hardlinks, devices or setuid files are refused. The files added by operating
systems, like `.DS_Store`, are removed. ZIP64 isn't supported.

Audio and video
---------------

- Tracks that aren't audio, video or subtitles are removed from MP4 and MOV, along
  with their data: phones and action cameras are using them to store locations.
  Chapters are removed, and the language of tracks is reset.
- The number of samples to skip for a gapless playback is kept in MP3 and M4A.
- AVI files are full of absolute offsets, so metadata are replaced by zeros
  instead of being removed.
- The name of the encoder is often repeated inside of the compressed data, for
  example by x264 and LAME. This isn't removed.

HTML, CSS and SVG
-----------------

- `<meta>` are removed, except for the encoding and the viewport. So are
  comments, JSON-LD, and the content of `<title>`.
- Images embedded as `data:` URI are cleaned, but only when encoded in base64.
- Files with mismatched tags are refused.

Differences from mat2
---------------------

- The *lightweight* mode doesn't exist, see `pdfMode` instead.
- mat2 used to reorder the content of Word documents, moving tables to the end,
  to refuse Excel files, to escape scripts in HTML pages, and to remove the
  numbering of lists.
