# Changelog

## 1.3.3 - 2026-12-29

### Fixed

- Importing the ES module build from node -e, node -p or a script piped to Node no longer resolves files and dependencies from the current directory (or crashes); it now behaves as it does from a script file.

## 1.3.2 - 2026-12-29

### Fixed

- Corrupted xz data now fails with an error instead of decoding into wrong data when lzma-native is not used. The decoder verifies each block's CRC32, CRC64 or SHA-256 check, the CRC32 of the stream header, stream footer, block headers and index, and that the index's sizes match the decoded blocks, on both `decodeXZ` and `createXZDecoder`. It also rejects what `xz` rejects: stream padding that is not a multiple of four bytes, non-zero padding, a block header or index with a non-minimal or oversized integer, an LZMA2 chunk that needs properties it does not carry, and a range coder stream that does not start with a zero byte or end cleanly. Streams that use a check type `xz` does not support are decoded without verifying that check, as `xz` does.
- `decodeXZ` with lzma-native also rejects malformed stream structure, such as bad stream padding, before decoding.
- The pure-JS LZMA2 decoder no longer allocates the full dictionary size a block claims when the block's output is smaller, so small files decode with far less memory (an xz file made with the default preset claimed 8 MiB per block whatever its size).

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
