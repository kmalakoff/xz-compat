/**
 * XZ Decompression Module
 *
 * XZ is a container format that wraps LZMA2 compressed data.
 * This module provides both synchronous and streaming XZ decoders.
 *
 * Pure JavaScript implementation, works on Node.js 0.8+
 *
 * IMPORTANT: Buffer Management Pattern
 *
 * When calling decodeLzma2(), use the direct return pattern:
 *
 * ✅ CORRECT - Fast path:
 *   const output = decodeLzma2(data, props, size) as Buffer;
 *
 * ❌ WRONG - Slow path (do NOT buffer):
 *   const chunks: Buffer[] = [];
 *   decodeLzma2(data, props, size, { write: c => chunks.push(c) });
 *   return Buffer.concat(chunks);  // ← Unnecessary copies!
 */

import { allocBuffer, type BufferLike, BufferList, Transform } from 'extract-base-iterator';
import type { Transform as TransformType } from 'stream';
import { decodeBcj } from '../filters/bcj/Bcj.ts';
import { decodeBcjArm } from '../filters/bcj/BcjArm.ts';
import { decodeBcjArm64 } from '../filters/bcj/BcjArm64.ts';
import { decodeBcjArmt } from '../filters/bcj/BcjArmt.ts';
import { decodeBcjIa64 } from '../filters/bcj/BcjIa64.ts';
import { decodeBcjPpc } from '../filters/bcj/BcjPpc.ts';
import { decodeBcjSparc } from '../filters/bcj/BcjSparc.ts';
import { decodeDelta } from '../filters/delta/Delta.ts';
import { decodeLzma2 } from '../lzma/index.ts';
import { tryLoadNative } from '../native.ts';
import type { DecodeCallback } from '../sevenz.ts';
import { checkSizeOf, verifyBlockCheck, verifyCrc32Field } from './checks.ts';

// XZ magic bytes
const XZ_MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
const XZ_FOOTER_MAGIC = [0x59, 0x5a]; // "YZ"

// Filter IDs (from XZ specification)
const FILTER_DELTA = 0x03;
const FILTER_BCJ_X86 = 0x04;
const FILTER_BCJ_PPC = 0x05;
const FILTER_BCJ_IA64 = 0x06;
const FILTER_BCJ_ARM = 0x07;
const FILTER_BCJ_ARMT = 0x08;
const FILTER_BCJ_SPARC = 0x09;
const FILTER_BCJ_ARM64 = 0x0a;
const FILTER_LZMA2 = 0x21;

// Filter info for parsing
interface FilterInfo {
  id: number;
  props: Buffer;
}

// Re-export BufferLike for public API
export type { BufferLike } from 'extract-base-iterator';

/**
 * Read a byte from Buffer or BufferList
 */
function readByte(buf: BufferLike, offset: number): number {
  return Buffer.isBuffer(buf) ? buf[offset] : buf.readByte(offset);
}

/**
 * Read UInt32LE from Buffer or BufferList (returns null if out of bounds)
 */
function readUInt32LE(buf: BufferLike, offset: number): number | null {
  if (Buffer.isBuffer(buf)) {
    if (offset < 0 || offset + 4 > buf.length) return null;
    return buf.readUInt32LE(offset);
  }
  return buf.readUInt32LEAt(offset);
}

/**
 * Compare buffer contents at offset with expected byte sequence
 * Works with both Buffer and BufferList
 */
function bufferEquals(buf: BufferLike, offset: number, expected: number[]): boolean {
  if (offset + expected.length > buf.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i++) {
    if (readByte(buf, offset + i) !== expected[i]) {
      return false;
    }
  }
  return true;
}

const MAX_SAFE = 9007199254740991;

/**
 * Decode variable-length integer (XZ multibyte encoding, xz-file-format.txt section 1.2).
 * Rejects encodings over 9 bytes, values beyond 2^53 - 1 and non-minimal encodings, as xz does.
 * Works with both Buffer and BufferList
 */
function decodeMultibyte(buf: BufferLike, offset: number, limit?: number): { value: number; bytesRead: number } {
  const end = limit === undefined ? buf.length : limit;
  let value = 0;
  let i = 0;
  let byte: number;
  do {
    if (offset + i >= end) {
      throw new Error('Truncated multibyte integer');
    }
    if (i >= 9) {
      throw new Error('Multibyte integer too large');
    }
    byte = readByte(buf, offset + i);
    value += (byte & 0x7f) * 2 ** (i * 7);
    i++;
  } while (byte & 0x80);
  if (i > 1 && byte === 0) throw new Error('Multibyte integer is not minimally encoded');
  if (value > MAX_SAFE) throw new Error('Multibyte integer too large');
  return { value, bytesRead: i };
}

/**
 * Walk the LZMA2 chunk headers (no decoding) and return the stream's total unpacked size.
 * The stream must end with its 0x00 end marker exactly at the end of the data.
 */
function measureLzma2(data: Buffer): number {
  let pos = 0;
  let unpacked = 0;
  for (;;) {
    if (pos >= data.length) throw new Error('XZ block compressed size does not match its LZMA2 data');
    const control = data[pos];
    if (control === 0) {
      pos++;
      break;
    }
    if (control === 1 || control === 2) {
      if (pos + 3 > data.length) throw new Error('XZ block compressed size does not match its LZMA2 data');
      const size = ((data[pos + 1] << 8) | data[pos + 2]) + 1;
      unpacked += size;
      pos += 3 + size;
    } else if (control >= 0x80) {
      if (pos + 5 > data.length) throw new Error('XZ block compressed size does not match its LZMA2 data');
      unpacked += (((control & 0x1f) << 16) | (data[pos + 1] << 8) | data[pos + 2]) + 1;
      pos += 5 + ((data[pos + 3] << 8) | data[pos + 4]) + 1 + (control >= 0xc0 ? 1 : 0);
    } else {
      throw new Error('Invalid LZMA2 control byte');
    }
  }
  if (pos !== data.length) throw new Error('XZ block compressed size does not match its LZMA2 data');
  return unpacked;
}

/**
 * Apply a preprocessing filter (BCJ/Delta) to decompressed data
 */
function applyFilter(data: Buffer, filter: FilterInfo): Buffer {
  switch (filter.id) {
    case FILTER_BCJ_X86:
      return decodeBcj(data, filter.props);
    case FILTER_BCJ_ARM:
      return decodeBcjArm(data, filter.props);
    case FILTER_BCJ_ARM64:
      return decodeBcjArm64(data, filter.props);
    case FILTER_BCJ_ARMT:
      return decodeBcjArmt(data, filter.props);
    case FILTER_BCJ_PPC:
      return decodeBcjPpc(data, filter.props);
    case FILTER_BCJ_SPARC:
      return decodeBcjSparc(data, filter.props);
    case FILTER_BCJ_IA64:
      return decodeBcjIa64(data, filter.props);
    case FILTER_DELTA:
      return decodeDelta(data, filter.props);
    default:
      throw new Error(`Unsupported filter: 0x${filter.id.toString(16)}`);
  }
}

/**
 * Parse and validate an XZ Block Header (xz-file-format.txt section 3.1): reserved flags, header CRC32,
 * padding and the optional sizes. `input` is the whole file or just the header at `offset`.
 */
function parseBlockHeader(input: Buffer, offset: number): BlockHeader {
  const blockHeaderSizeRaw = input[offset];
  if (blockHeaderSizeRaw === 0) {
    throw new Error('Invalid block header size (index indicator found instead of block)');
  }
  const headerSize = (blockHeaderSizeRaw + 1) * 4;
  const headerEnd = offset + headerSize;
  if (headerEnd > input.length) throw new Error('Truncated XZ block header');
  verifyCrc32Field(input.slice(offset, headerEnd - 4), input.readUInt32LE(headerEnd - 4), 'block header');

  // Fields end before the trailing CRC32
  const fieldsEnd = headerEnd - 4;
  const blockFlags = input[offset + 1];
  if ((blockFlags & 0x3c) !== 0) throw new Error('Unsupported XZ block header flags');
  const numFilters = (blockFlags & 0x03) + 1;
  let pos = offset + 2;

  let compressedSize: number | undefined;
  let uncompressedSize: number | undefined;
  if (blockFlags & 0x40) {
    const result = decodeMultibyte(input, pos, fieldsEnd);
    compressedSize = result.value;
    pos += result.bytesRead;
  }
  if (blockFlags & 0x80) {
    const result = decodeMultibyte(input, pos, fieldsEnd);
    uncompressedSize = result.value;
    pos += result.bytesRead;
  }

  const filters: FilterInfo[] = [];
  let lzma2Props: Buffer | null = null;

  for (let i = 0; i < numFilters; i++) {
    const filterIdResult = decodeMultibyte(input, pos, fieldsEnd);
    const filterId = filterIdResult.value;
    pos += filterIdResult.bytesRead;

    const propsSizeResult = decodeMultibyte(input, pos, fieldsEnd);
    pos += propsSizeResult.bytesRead;
    if (pos + propsSizeResult.value > fieldsEnd) throw new Error('XZ block header filter properties exceed the header');

    const filterProps = input.slice(pos, pos + propsSizeResult.value);
    pos += propsSizeResult.value;

    if (lzma2Props) throw new Error('XZ block header has a filter after LZMA2');
    if (filterId === FILTER_LZMA2) {
      lzma2Props = filterProps;
    } else if (filterId === FILTER_DELTA || (filterId >= FILTER_BCJ_X86 && filterId <= FILTER_BCJ_ARM64)) {
      filters.push({ id: filterId, props: filterProps });
    } else {
      throw new Error(`Unsupported filter: 0x${filterId.toString(16)}`);
    }
  }

  if (!lzma2Props) {
    throw new Error('No LZMA2 filter found in XZ block');
  }
  for (; pos < fieldsEnd; pos++) {
    if (input[pos] !== 0) throw new Error('XZ block header padding is not zero');
  }

  return { filters, lzma2Props, headerSize, compressedSize, uncompressedSize };
}

interface IndexRecord {
  unpaddedSize: number;
  uncompressedSize: number;
}

/**
 * Parse and validate an XZ Index (xz-file-format.txt section 4): indicator, records, zero padding and CRC32.
 * `indexEnd` is the offset just past the index (the start of the stream footer).
 */
function parseIndex(input: BufferLike, indexStart: number, indexEnd: number): IndexRecord[] {
  if (readByte(input, indexStart) !== 0x00) {
    throw new Error('Invalid index indicator');
  }
  const crcPos = indexEnd - 4;
  let offset = indexStart + 1;

  const countResult = decodeMultibyte(input, offset, crcPos);
  offset += countResult.bytesRead;

  const records: IndexRecord[] = [];
  let totalUncompressed = 0;
  for (let i = 0; i < countResult.value; i++) {
    const unpaddedResult = decodeMultibyte(input, offset, crcPos);
    offset += unpaddedResult.bytesRead;
    const uncompressedResult = decodeMultibyte(input, offset, crcPos);
    offset += uncompressedResult.bytesRead;

    // A block is at least a minimal header (8) and one LZMA2 byte
    if (unpaddedResult.value < 9) throw new Error('Invalid unpadded size in XZ index');
    totalUncompressed += uncompressedResult.value;
    if (totalUncompressed > MAX_SAFE) throw new Error('XZ index uncompressed size is too large');
    records.push({ unpaddedSize: unpaddedResult.value, uncompressedSize: uncompressedResult.value });
  }

  // Zero padding to a multiple of four, then the CRC32 field, must fill the index exactly
  if (indexStart + Math.ceil((offset - indexStart) / 4) * 4 !== crcPos) throw new Error('XZ index size does not match the backward size');
  for (; offset < crcPos; offset++) {
    if (readByte(input, offset) !== 0x00) throw new Error('XZ index padding is not zero');
  }
  verifyCrc32Field(input.slice(indexStart, crcPos), readUInt32LE(input, crcPos) as number, 'index');
  return records;
}

interface BlockHeader {
  filters: FilterInfo[];
  lzma2Props: Buffer;
  headerSize: number;
  compressedSize?: number;
  uncompressedSize?: number;
}

interface BlockRecord {
  compressedPos: number;
  headerSize: number;
  compressedDataSize: number;
  uncompressedSize: number;
  checkId: number;
  checkSize: number;
  /** Bytes of the block including its padding, which precede the next block */
  paddedSize: number;
}

interface StreamRecord {
  blocks: BlockRecord[];
  checkId: number;
}

/**
 * Locate every block of every concatenated stream (xz-file-format.txt section 2.1).
 * Streams are walked from the end: each footer gives its index, whose records give
 * the size of the blocks before it, which gives the start of that stream. Stream
 * padding (null bytes, multiple of 4) may follow any stream.
 * Validates each stream header, footer and index (flags, CRC32, sizes).
 * Works with both Buffer and BufferList. Blocks are returned in file order.
 */
function parseStreamList(input: BufferLike): StreamRecord[] {
  if (input.length < 12 || !bufferEquals(input, 0, XZ_MAGIC)) {
    throw new Error('Invalid XZ magic bytes');
  }

  const streams: StreamRecord[] = [];
  let end = input.length;
  while (end > 0) {
    // Stream padding is null bytes in a multiple of four; the footer ends in non-null "YZ"
    let paddingStart = end;
    while (paddingStart > 12 && readByte(input, paddingStart - 1) === 0x00) {
      paddingStart--;
    }
    if ((end - paddingStart) % 4 !== 0) throw new Error('XZ stream padding is not a multiple of four bytes');
    end = paddingStart;
    if (!bufferEquals(input, end - 2, XZ_FOOTER_MAGIC)) {
      throw new Error('Invalid XZ footer magic');
    }
    if (end < 32) throw new Error('Truncated XZ stream');

    // Footer: CRC32 (covers backward size and flags), backward size, stream flags, magic
    const footerStart = end - 12;
    verifyCrc32Field(input.slice(footerStart + 4, end - 2), readUInt32LE(input, footerStart) as number, 'stream footer');
    const backwardSize = readUInt32LE(input, end - 8) as number;
    const indexStart = footerStart - (backwardSize + 1) * 4;
    if (indexStart < 12) {
      throw new Error('Invalid backward size');
    }

    // Stream flags: first byte zero, high nibble of the second reserved, low nibble the check ID
    const flagsHi = readByte(input, end - 4);
    const flagsLo = readByte(input, end - 3);
    if (flagsHi !== 0 || (flagsLo & 0xf0) !== 0) throw new Error('Unsupported XZ stream flags');
    const checkId = flagsLo & 0x0f;
    const checkSize = checkSizeOf(checkId);

    // Index records give the size of the blocks, hence where this stream starts
    const records = parseIndex(input, indexStart, footerStart);
    let blocksSize = 0;
    for (let i = 0; i < records.length; i++) {
      blocksSize += Math.ceil(records[i].unpaddedSize / 4) * 4;
    }
    const streamStart = indexStart - blocksSize - 12;
    if (streamStart < 0 || !bufferEquals(input, streamStart, XZ_MAGIC)) {
      throw new Error('Invalid XZ magic bytes');
    }

    // Header: magic, stream flags (must equal the footer's), CRC32 of the flags
    if (readByte(input, streamStart + 6) !== flagsHi || readByte(input, streamStart + 7) !== flagsLo) throw new Error('XZ stream header and footer flags differ');
    verifyCrc32Field(input.slice(streamStart + 6, streamStart + 8), readUInt32LE(input, streamStart + 8) as number, 'stream header');

    // Re-position the blocks now that the stream start is known
    const blocks: BlockRecord[] = [];
    let pos = streamStart + 12;
    for (let i = 0; i < records.length; i++) {
      // Compressed data size = unpadded size - block header - check
      const headerByte = readByte(input, pos);
      if (headerByte === 0) throw new Error('Invalid block header size (index indicator found instead of block)');
      const headerSize = (headerByte + 1) * 4;
      const compressedDataSize = records[i].unpaddedSize - headerSize - checkSize;
      if (compressedDataSize < 1) throw new Error('XZ index unpadded size does not match the block header');
      const paddedSize = Math.ceil(records[i].unpaddedSize / 4) * 4;
      blocks.push({ compressedPos: pos, headerSize, compressedDataSize, uncompressedSize: records[i].uncompressedSize, checkId, checkSize, paddedSize });
      pos += paddedSize;
    }
    streams.unshift({ blocks, checkId });
    end = streamStart;
  }
  return streams;
}

/**
 * Check one decoded block against what the stream recorded: header sizes, decoded size, padding and integrity check.
 * Run before any of the block's output is released.
 */
function verifyBlock(input: BufferLike, record: BlockRecord, output: Buffer): void {
  if (output.length !== record.uncompressedSize) throw new Error('XZ block decoded size does not match the index');

  const dataEnd = record.compressedPos + record.headerSize + record.compressedDataSize;
  const checkPos = record.compressedPos + record.paddedSize - record.checkSize;
  for (let i = dataEnd; i < checkPos; i++) {
    if (readByte(input, i) !== 0x00) throw new Error('XZ block padding is not zero');
  }
  if (record.checkSize > 0) verifyBlockCheck(record.checkId, output, input.slice(checkPos, checkPos + record.checkSize));
}

/**
 * Validate the parts of a block that can be checked before decoding: header, its recorded sizes and the LZMA2 framing.
 */
function verifyBlockInput(record: BlockRecord, header: BlockHeader, compressedData: Buffer): void {
  if (header.headerSize !== record.headerSize) throw new Error('XZ block header size does not match the index');
  if (header.compressedSize !== undefined && header.compressedSize !== record.compressedDataSize) throw new Error('XZ block header compressed size does not match the index');
  if (header.uncompressedSize !== undefined && header.uncompressedSize !== record.uncompressedSize) throw new Error('XZ block header uncompressed size does not match the index');
  if (measureLzma2(compressedData) !== record.uncompressedSize) throw new Error('XZ block LZMA2 data size does not match the index');
}

function parseStreams(input: BufferLike): BlockRecord[] {
  const streams = parseStreamList(input);
  const result: BlockRecord[] = [];
  for (let i = 0; i < streams.length; i++) {
    for (let j = 0; j < streams[i].blocks.length; j++) result.push(streams[i].blocks[j]);
  }
  return result;
}

/**
 * Pure JS XZ decompression (handles all XZ spec features)
 * Returns BufferList for memory efficiency with large files.
 */
function decodeXZPure(input: Buffer): Buffer | BufferList {
  const blockRecords = parseStreams(input);

  // Handle empty files (no blocks) - return empty buffer
  if (blockRecords.length === 0) return allocBuffer(0);

  const decodeBlock = (record: BlockRecord): Buffer => {
    const recordStart = record.compressedPos;
    const blockInfo = parseBlockHeader(input, recordStart);

    // The compressed size from the index is exact; LZMA2 data includes a 0x00 end marker which must NOT be stripped.
    const dataStart = recordStart + record.headerSize;
    const compressedData = input.slice(dataStart, dataStart + record.compressedDataSize);
    verifyBlockInput(record, blockInfo, compressedData);

    let blockOutput = decodeLzma2(compressedData, blockInfo.lzma2Props, record.uncompressedSize) as Buffer;

    // Filters are stored in the order applied during compression, so reverse them
    for (let j = blockInfo.filters.length - 1; j >= 0; j--) {
      blockOutput = applyFilter(blockOutput, blockInfo.filters[j]) as Buffer;
    }
    verifyBlock(input, record, blockOutput);
    return blockOutput;
  };

  if (blockRecords.length === 1) return decodeBlock(blockRecords[0]);

  let totalUncompressedSize = 0;
  for (let i = 0; i < blockRecords.length; i++) {
    totalUncompressedSize += blockRecords[i].uncompressedSize;
  }

  // Small multi-block: Buffer.concat directly (avoids BufferList overhead below 64KB)
  const BUFFERLIST_THRESHOLD = 64 * 1024;
  if (totalUncompressedSize < BUFFERLIST_THRESHOLD) {
    const blocks: Buffer[] = [];
    for (let i = 0; i < blockRecords.length; i++) blocks.push(decodeBlock(blockRecords[i]));
    return Buffer.concat(blocks);
  }

  // Multi-block (large): use BufferList to avoid large contiguous allocation
  const output = new BufferList();
  for (let i = 0; i < blockRecords.length; i++) {
    output.append(decodeBlock(blockRecords[i]));
  }
  return output;
}

/** Callback invoked when an async decode completes */
export type XzDecodeCallback = DecodeCallback<BufferLike>;

/**
 * Decompress XZ data. With a callback the result is provided asynchronously;
 * otherwise a Promise resolves with the decoded data.
 *
 * Returns Buffer for single-block files (most small files).
 * Returns BufferList for multi-block files (avoids large contiguous allocation).
 */
export function decodeXZ(input: Buffer, callback: XzDecodeCallback): void;
export function decodeXZ(input: Buffer): Promise<BufferLike>;
export function decodeXZ(input: Buffer, callback?: XzDecodeCallback): Promise<BufferLike> | void {
  const worker = (cb: XzDecodeCallback) => {
    const fallback = () => {
      try {
        cb(null, decodeXZPure(input));
      } catch (err) {
        cb(err as Error);
      }
    };

    const native = tryLoadNative();
    if (native?.xz?.decompress) {
      // The native decoder is more lenient than xz about stream structure, so check it here first
      try {
        parseStreamList(input);
      } catch (err) {
        cb(err as Error);
        return;
      }
      try {
        const promise = native.xz.decompress(input);
        if (promise && typeof promise.then === 'function') {
          promise.then((value) => cb(null, value as BufferLike), fallback);
          return;
        }
      } catch {
        // fall through to fallback
      }
    }
    fallback();
  };

  if (typeof callback === 'function') return worker(callback);
  return new Promise((resolve, reject) => worker((err, value) => (err ? reject(err) : resolve(value as BufferLike))));
}

// Callback-based LZMA2 decoder type (for Node 0.8+ compatibility - no promises)
type Lzma2DecodeCallback = (err: Error | null, result?: Buffer) => void;
type Lzma2Decoder = (data: Buffer, props: Buffer, size: number, callback: Lzma2DecodeCallback) => void;

/**
 * Create an XZ decompression Transform stream
 * @returns Transform stream that decompresses XZ data
 *
 * Uses native lzma-native bindings when available for better performance.
 * Falls back to pure JS implementation on older Node versions or when native is unavailable.
 */
export function createXZDecoder(): TransformType {
  const bufferList = new BufferList();
  // Cache native module lookup (only done once)
  const native = tryLoadNative();

  // Choose decoder: native (async via callback) or pure JS (sync wrapped in callback)
  const decodeLzma2Block: Lzma2Decoder = native?.lzma2
    ? (data, props, size, cb) => {
        native.lzma2?.(data, props, size).then(
          (result) => cb(null, result),
          (err) => cb(err)
        );
      }
    : (data, props, size, cb) => {
        try {
          cb(null, decodeLzma2(data, props, size) as Buffer);
        } catch (err) {
          cb(err as Error);
        }
      };

  return new Transform({
    transform(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void) {
      bufferList.append(chunk);
      callback();
    },

    flush(callback: (error?: Error | null) => void) {
      const input: BufferLike = bufferList;

      // One-time binding for buffer access (avoids repeated Buffer.isBuffer checks)
      const getByte = Buffer.isBuffer(input) ? (offset: number) => input[offset] : (offset: number) => input.readByte(offset);

      const _getUInt32LE = Buffer.isBuffer(input) ? (offset: number) => (offset < 0 || offset + 4 > input.length ? null : input.readUInt32LE(offset)) : (offset: number) => input.readUInt32LEAt(offset);

      const _equals = (offset: number, expected: number[]): boolean => {
        if (offset + expected.length > input.length) return false;
        for (let i = 0; i < expected.length; i++) {
          if (getByte(offset + i) !== expected[i]) return false;
        }
        return true;
      };

      let blockRecords: BlockRecord[];
      try {
        blockRecords = parseStreams(input);
      } catch (err) {
        callback(err as Error);
        return;
      }

      // Decompress blocks sequentially (native is async)
      let blockIndex = 0;
      const pushBlock = (err: Error | null) => {
        if (err) return callback(err);

        if (blockIndex >= blockRecords.length) {
          // All blocks processed - purge input BufferList to free memory
          if (!Buffer.isBuffer(input)) input.clear();
          callback(null);
          return;
        }

        const record = blockRecords[blockIndex++];
        const recordStart = record.compressedPos;

        let blockInfo: BlockHeader;
        let compressedData: Buffer;
        try {
          blockInfo = parseBlockHeader(input.slice(recordStart, recordStart + record.headerSize), 0);
          const dataStart = recordStart + record.headerSize;
          compressedData = input.slice(dataStart, dataStart + record.compressedDataSize);
          verifyBlockInput(record, blockInfo, compressedData);
        } catch (headerErr) {
          callback(headerErr as Error);
          return;
        }

        // Decompress this block (native or pure JS, callback-based)
        decodeLzma2Block(compressedData, blockInfo.lzma2Props, record.uncompressedSize, (decodeErr, blockOutput) => {
          if (decodeErr || !blockOutput) {
            pushBlock(decodeErr || new Error('Decode returned no data'));
            return;
          }

          // Apply preprocessing filters in reverse order, then verify before releasing the block
          try {
            for (let j = blockInfo.filters.length - 1; j >= 0; j--) {
              blockOutput = applyFilter(blockOutput, blockInfo.filters[j]) as Buffer;
            }
            verifyBlock(input, record, blockOutput);
          } catch (verifyErr) {
            pushBlock(verifyErr as Error);
            return;
          }

          // Push the block output immediately (streaming)
          this.push(blockOutput);

          // Continue with next block
          pushBlock(null);
        });
      };

      // Start processing blocks
      pushBlock(null);
    },
  });
}

export interface XZInfo {
  /** Number of concatenated streams */
  streams: number;
  /** Number of blocks across all streams */
  blocks: number;
  /** Size of the whole input including stream padding, as `xz --list` reports it */
  compressedSize: number;
  /** Total uncompressed size from the index, without decoding */
  uncompressedSize: number;
  /** Integrity check of the first stream */
  check: 'none' | 'crc32' | 'crc64' | 'sha256';
}

const CHECK_NAMES: { [key: number]: XZInfo['check'] } = { 0: 'none', 1: 'crc32', 4: 'crc64', 10: 'sha256' };

/**
 * Read stream, block and size information from the footer and index records only.
 * Synchronous, pure JS, nothing is decoded. Throws on an invalid footer or index.
 * With streams that use different checks, `check` is the first stream's.
 */
export function getXZInfo(input: Buffer): XZInfo {
  const streams = parseStreamList(input);
  let blocks = 0;
  let uncompressedSize = 0;
  for (let i = 0; i < streams.length; i++) {
    blocks += streams[i].blocks.length;
    for (let j = 0; j < streams[i].blocks.length; j++) uncompressedSize += streams[i].blocks[j].uncompressedSize;
  }
  return { streams: streams.length, blocks, compressedSize: input.length, uncompressedSize, check: CHECK_NAMES[streams[0].checkId] ?? 'none' };
}
