# Changelog

## 1.2.13 - 2026-12-28

- Fix: `decodeXZ` (pure JS) and `createXZDecoder` now decode XZ files made of concatenated streams, with or without stream padding, instead of truncating the output or throwing (#2).
- Fix: `decodeXZ` (pure JS) no longer drops every block after the first in small multi-block files (#2).
- Fix: ARM64 BCJ streams now decode to the bytes XZ Utils produces: BL and ADRP instructions are converted, B is left alone, and the filter's start offset is honoured (#3).
