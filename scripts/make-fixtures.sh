#!/bin/sh
# Generates the fixtures that aren't inherited from mat2.
# Requires ffmpeg and exiftool. Only needed to change the fixtures.
set -eu
cd "$(dirname "$0")/../tests/data"
profile="${1:-/System/Library/ColorSync/Profiles/Display P3.icc}"
ff() { ffmpeg -y -loglevel error "$@"; }

# A photo taken with a phone, held vertically
ff -f lavfi -i testsrc=s=160x120 -frames:v 1 rotated.jpg
exiftool -q -overwrite_original "-icc_profile<=$profile" -Orientation#=6 -Make=Apple -Model='iPhone 15' \
  -GPSLatitude=46.5191 -GPSLatitudeRef=N -GPSLongitude=6.5668 -GPSLongitudeRef=W -DateTimeOriginal='2024:01:02 03:04:05' \
  -XMP-dc:Creator='John Doe' -IPTC:City=Lausanne rotated.jpg

if command -v cwebp >/dev/null; then cwebp -quiet rotated.jpg -metadata all -o dirty.webp; else
  python3 - <<'P'
from PIL import Image
i = Image.open('rotated.jpg')
i.save('dirty.webp', icc_profile=i.info['icc_profile'], exif=i.info['exif'])
P
fi
exiftool -q -overwrite_original -XMP-dc:Creator='John Doe' dirty.webp

# A video from a phone, with its location and a data track
src="-f lavfi -i testsrc=s=160x120:r=10:d=2 -f lavfi -i sine=d=2"
ff $src -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest -timecode 01:02:03:04 -metadata creation_time=2024-01-02T03:04:05Z dirty.mov
exiftool -q -overwrite_original -Keys:GPSCoordinates='46.5191, 6.5668, 400' -Keys:Make=Apple -UserData:GPSCoordinates='46.5191, 6.5668, 400' \
  -XMP-dc:Creator='John Doe' dirty.mov
ff $src -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest -movflags frag_keyframe+empty_moov -metadata title=Secret fragmented.mp4
ff $src -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest -movflags frag_keyframe+empty_moov+default_base_moof -metadata title=Secret fragmented_dash.mp4
ff -f lavfi -i sine=d=1 -c:a aac -metadata artist=Secret dirty.m4a
ff -f lavfi -i sine=d=1 -c:a pcm_s16be -metadata artist=Secret pcm.mov
ff -f lavfi -i sine=d=1 -c:a libopus -metadata artist=Secret dirty.opus
ff -f lavfi -i testsrc=s=64x48:r=5:d=1 animated.gif
exiftool -q -overwrite_original -Comment=Secret animated.gif

# Sounds made by iTunes and afconvert have no edit list, but a custom tag instead
ff -f lavfi -i sine=d=1 -c:a aac -use_editlist 0 -metadata artist=Secret -metadata creation_time=2024-01-02T03:04:05Z gapless.m4a
python3 - gapless.m4a <<'P'
import struct, sys
data = bytearray(open(sys.argv[1], 'rb').read())
box = lambda kind, body: struct.pack('>I', len(body) + 8) + kind + body
value = b' 00000000 00000400 00000050 000000000000ABB0 00000000 12345678' + b' 00000000' * 6
item = box(b'----', box(b'mean', bytes(4) + b'com.apple.iTunes') + box(b'name', bytes(4) + b'iTunSMPB') + box(b'data', struct.pack('>II', 1, 0) + value))
for kind in (b'moov', b'udta', b'meta', b'ilst'):  # each one is the last box of its parent
    at = data.rindex(kind) - 4
    size, = struct.unpack_from('>I', data, at)
    assert at + size == len(data)
    struct.pack_into('>I', data, at, size + len(item))
open(sys.argv[1], 'wb').write(data + item)
P
