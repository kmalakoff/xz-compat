# Changelog

## 1.3.1 - 2026-12-28

### Changed

- Requires extract-base-iterator 3.5.2 or later, which rejects archive entries whose path or link target would leave the destination folder.
- `LZMA_NATIVE_DISABLE` is now read on each call, so changing it takes effect without restarting the process.

## 1.3.0 - 2026-12-28

### Fixed

- `getXZInfo().compressedSize` now counts stream padding between concatenated streams, so it matches `xz --list`. 1.2.14 reported a smaller size for padded files.

## 1.2.14 - 2026-12-28

- Added: `getXZInfo(buffer)` returns stream and block counts, compressed and uncompressed sizes and the integrity check from an XZ file's index without decoding it (#1).

## 1.2.13 - 2026-12-28

- Fix: `decodeXZ` (pure JS) and `createXZDecoder` now decode XZ files made of concatenated streams, with or without stream padding, instead of truncating the output or throwing (#2).
- Fix: `decodeXZ` (pure JS) no longer drops every block after the first in small multi-block files (#2).
- Fix: ARM64 BCJ streams now decode to the bytes XZ Utils produces: BL and ADRP instructions are converted, B is left alone, and the filter's start offset is honoured (#3).
