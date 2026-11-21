# Synthetic Windows PDF fixtures

[简体中文](README.md) | English

These static files contain self-authored test data and can be copied to any platform. They do not mean that Windows is supported by the product. Run `node scripts/check-windows-pdf.mjs` to check text extraction and error handling.

- `mixed.pdf` has three pages. Page 1 contains Helvetica English and unembedded Chinese text using an Adobe-GB1 CMap. Page 2 contains a small image. Page 3 uses a ToUnicode map for three mathematical symbols and has a crop box and rotation. The outline includes two internal bookmarks, an external link and a document-open action used only for testing.
- `many.pdf` has 500 pages of numbered Times-Roman text for timing and memory measurements.
- The first and last pages of `poster.pdf` exercise DPI reduction for A0 and very wide pages. Its middle pages exercise ordinary page batches.
- `large-page.pdf` is 20,000 × 10,000 points. Its text is readable, but rendering still exceeds the limit at the minimum 24 DPI.
- `zero.pdf` has an empty page tree. `truncated.pdf` contains only the first 850 bytes of `mixed.pdf`.
- `locked.pdf` and `owner-only.pdf` were generated from synthetic input with `pdf-fixture.jxa.js`. The former requires an opening password; the latter opens without a password but prohibits copying.
