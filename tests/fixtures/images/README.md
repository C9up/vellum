# Image fixtures

Every file is 16 x 8 pixels: red on the left half, blue on the right (except
`grey.jpg`, and `trns.png`, whose right half is transparent). They are read by
`tests/unit/images-formats.test.ts`. Made with Python PIL and ImageMagick:

- `rgb.jpg`: PIL, `quality=95, subsampling=0`.
- `exif6.jpg`: the same, with EXIF orientation 6 (`Image.Exif()`, tag 0x0112).
- `grey.jpg`: PIL, mode `L`, 40 on the left and 220 on the right.
- `cmyk.jpg`: PIL, mode `CMYK`, inks (0, 255, 255, 0) and (255, 255, 0, 0).
- `palette.png`: PIL, mode `P`, a two-colour palette.
- `trns.png`: the same palette with `transparency=1` (a tRNS chunk making the
  blue index transparent).
- `rgb16.png`: ImageMagick, `convert rgb.png -depth 16 PNG48:rgb16.png`.
- `interlaced.png`: ImageMagick, `convert rgb.png -interlace PNG PNG24:...`
  (Adam7).
- `image.gif`: PIL, converted to a 2-colour palette.
- `image.webp`: PIL, `lossless=True`.

The hostile images (decompression bombs, corrupt JPEGs) are built inside the
test, not stored.
