/**
 * Integrity checks of the XZ format (xz-file-format.txt section 3.4).
 * CRC32 comes from extract-base-iterator, SHA-256 from crypto, CRC64 is implemented here.
 */

import { createHash } from 'crypto';
import { crc32 } from 'extract-base-iterator';

// Check field size by Check ID (xz-file-format.txt section 3.1.1)
export function checkSizeOf(checkId: number): number {
  if (checkId === 0) return 0;
  return 4 << (((checkId - 1) / 3) | 0);
}

export const CHECK_NONE = 0;
export const CHECK_CRC32 = 1;
export const CHECK_CRC64 = 4;
export const CHECK_SHA256 = 10;

// CRC-64/XZ (ECMA-182, reflected) polynomial 0xC96C5795D7870F42 as two 32-bit halves
const POLY_HI = 0xc96c5795;
const POLY_LO = 0xd7870f42;
const TABLE_HI: number[] = [];
const TABLE_LO: number[] = [];

// Same table construction as liblzma's crc64_table.c generator (one bit at a time, reflected), kept as 32-bit halves because BigInt is unavailable before Node 10.4
(function initTable() {
  for (let i = 0; i < 256; i++) {
    let hi = 0;
    let lo = i;
    for (let j = 0; j < 8; j++) {
      const bit = lo & 1;
      lo = ((lo >>> 1) | (hi << 31)) >>> 0;
      hi = hi >>> 1;
      if (bit) {
        hi = (hi ^ POLY_HI) >>> 0;
        lo = (lo ^ POLY_LO) >>> 0;
      }
    }
    TABLE_HI[i] = hi;
    TABLE_LO[i] = lo;
  }
})();

/**
 * CRC-64/XZ of a buffer, returned as the 8 bytes xz stores (little endian)
 */
export function crc64Bytes(buf: Buffer): number[] {
  let hi = 0xffffffff;
  let lo = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    const idx = (lo ^ buf[i]) & 0xff;
    lo = (((lo >>> 8) | (hi << 24)) ^ TABLE_LO[idx]) >>> 0;
    hi = ((hi >>> 8) ^ TABLE_HI[idx]) >>> 0;
  }
  hi = ~hi >>> 0;
  lo = ~lo >>> 0;
  return [lo & 0xff, (lo >>> 8) & 0xff, (lo >>> 16) & 0xff, lo >>> 24, hi & 0xff, (hi >>> 8) & 0xff, (hi >>> 16) & 0xff, hi >>> 24];
}

/**
 * Verify a block's uncompressed data against its stored check field.
 * Check IDs other than none, CRC32, CRC64 and SHA-256 are skipped, as xz does for a check it does not support.
 */
export function verifyBlockCheck(checkId: number, data: Buffer, stored: Buffer): void {
  let expected: number[] | undefined;
  if (checkId === CHECK_CRC32) {
    const value = crc32(data);
    expected = [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24];
  } else if (checkId === CHECK_CRC64) {
    expected = crc64Bytes(data);
  } else if (checkId === CHECK_SHA256) {
    if (createHash('sha256').update(data).digest('hex') !== stored.toString('hex')) throw new Error('XZ block SHA-256 check mismatch');
    return;
  } else return;

  for (let i = 0; i < expected.length; i++) {
    if (stored[i] !== expected[i]) throw new Error(`XZ block ${checkId === CHECK_CRC32 ? 'CRC32' : 'CRC64'} check mismatch`);
  }
}

export function verifyCrc32Field(data: Buffer, stored: number, what: string): void {
  if (crc32(data) !== stored >>> 0) throw new Error(`XZ ${what} CRC32 mismatch`);
}
