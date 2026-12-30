// BCJ (ARM64/AArch64) filter codec - converts ARM64 branch instruction addresses
// This filter makes ARM64 executables more compressible by LZMA
//
// ARM64 uses 32-bit fixed-width instructions. Branch instructions use 26-bit signed offsets.
//
// Reference: https://github.com/kornelski/7z/blob/main/C/Bra.c

import { bufferFrom } from 'extract-base-iterator';
import type { Transform } from 'stream';
import createBufferingDecoder from '../../utils/create-buffering-decoder.ts';

/**
 * Decode ARM64 BCJ filtered data
 * Reverses the BCJ transformation by converting absolute addresses back to relative
 *
 * Matches the XZ Utils ARM64 filter (little-endian, 4-byte aligned):
 * - BL (top 6 bits 100101): 26-bit word offset
 * - ADRP ((instr & 0x9F000000) === 0x90000000): 21-bit page offset, converted
 *   only when it lies within +/-512 MiB (the 18 high bits are a sign extension)
 * - B (0x14000000) is NOT converted
 *
 * @param input - ARM64 BCJ filtered data
 * @param properties - Optional 4-byte little-endian start offset (multiple of 4)
 * @param _unpackSize - Unused for ARM64 BCJ
 * @returns Unfiltered data
 */
export function decodeBcjArm64(input: Buffer, properties?: Buffer, _unpackSize?: number): Buffer {
  const output = bufferFrom(input); // Copy since we modify in place
  let startOffset = 0;
  if (properties && properties.length >= 4) {
    startOffset = (properties[0] | (properties[1] << 8) | (properties[2] << 16) | (properties[3] << 24)) >>> 0;
  }

  for (let pos = 0; pos + 4 <= output.length; pos += 4) {
    const instr = (output[pos] | (output[pos + 1] << 8) | (output[pos + 2] << 16) | (output[pos + 3] << 24)) >>> 0;
    const pc = (startOffset + pos) >>> 0;
    let result: number;

    if (instr >>> 26 === 0x25) {
      // BL: subtract position (in words)
      result = (0x94000000 | ((instr - (pc >>> 2)) & 0x03ffffff)) >>> 0;
    } else if ((instr & 0x9f000000) >>> 0 === 0x90000000) {
      // ADRP: 21-bit page offset split as immlo (bits 29-30) and immhi (bits 5-23)
      const src = ((instr >>> 29) & 3) | ((instr >>> 3) & 0x001ffffc);
      if (((src + 0x00020000) & 0x001c0000) !== 0) continue;
      const dest = (src - (pc >>> 12)) >>> 0;
      result = ((instr & 0x9000001f) | ((dest & 3) << 29) | ((dest & 0x0003fffc) << 3) | ((0 - (dest & 0x00020000)) & 0x00e00000)) >>> 0;
    } else {
      continue;
    }

    output[pos] = result & 0xff;
    output[pos + 1] = (result >>> 8) & 0xff;
    output[pos + 2] = (result >>> 16) & 0xff;
    output[pos + 3] = (result >>> 24) & 0xff;
  }

  return output;
}

/**
 * Create an ARM64 BCJ decoder Transform stream
 */
export function createBcjArm64Decoder(properties?: Buffer, unpackSize?: number): Transform {
  return createBufferingDecoder(decodeBcjArm64, properties, unpackSize);
}
