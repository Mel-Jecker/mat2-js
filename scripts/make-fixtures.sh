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

# HEIC photos, like the ones from a phone
if [ "$(uname)" = Darwin ]; then swift ../../scripts/make-heic.swift .; fi

# The other encoders are leaving their name and settings in the image itself
ff -f lavfi -i testsrc=s=160x128 -frames:v 1 -c:v libx265 -x265-params log-level=none -pix_fmt yuv420p -tag:v hvc1 x265.mp4
python3 - x265.mp4 x265.heic <<'P'
import struct, sys
data = open(sys.argv[1], 'rb').read()
box = lambda kind, body: struct.pack('>I', len(body) + 8) + kind + body
def content(kind):
    at = data.index(kind)
    return data[at + 4:at - 4 + struct.unpack_from('>I', data, at - 4)[0]]
image = content(b'mdat')
properties = [
    box(b'hvcC', content(b'hvcC')), box(b'ispe', struct.pack('>III', 0, 160, 128)), box(b'irot', b'\x01'),
    box(b'udes', bytes(4) + b'en\0Secret\0A secret description\0\0'), box(b'crtt', struct.pack('>IQ', 0, 1 << 50)),
]
def build(start):
    return box(b'ftyp', b'mif1' + bytes(4) + b'mif1heicmiaf') + box(b'meta', bytes(4)
        + box(b'hdlr', bytes(8) + b'pict' + bytes(12) + b'Secret software\0')
        + box(b'pitm', struct.pack('>IH', 0, 1))
        + box(b'iinf', struct.pack('>IH', 0, 1) + box(b'infe', struct.pack('>IHH', 2 << 24, 1, 0) + b'hvc1Secret name\0'))
        + box(b'iprp', box(b'ipco', b''.join(properties)) + box(b'ipma', struct.pack('>IIHB', 0, 1, 1, 5) + b'\x81\x02\x83\x04\x05'))
        + box(b'iloc', struct.pack('>IBBHHHHII', 0, 0x44, 0, 1, 1, 0, 1, start, len(image)))) + struct.pack('>I', len(image) + 8) + b'mdat'
# version 0: the sizes, the number of items, then ID, data reference, number of extents, offset, and length
start = len(build(0))
open(sys.argv[2], 'wb').write(build(start) + image + box(b'mpvd', content(b'ftyp')))
P
rm x265.mp4
