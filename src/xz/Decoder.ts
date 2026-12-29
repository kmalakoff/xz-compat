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

/**
 * Decode variable-length integer (XZ multibyte encoding)
 * Works with both Buffer and BufferList
 */
function decodeMultibyte(buf: BufferLike, offset: number): { value: number; bytesRead: number } {
  let value = 0;
  let i = 0;
  let byte: number;
  do {
    if (offset + i >= buf.length) {
      throw new Error('Truncated multibyte integer');
    }
    byte = readByte(buf, offset + i);
    value |= (byte & 0x7f) << (i * 7);
    i++;
    if (i > 4) {
      throw new Error('Multibyte integer too large');
    }
  } while (byte & 0x80);
  return { value, bytesRead: i };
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
 * Parse XZ Block Header to extract filters and LZMA2 properties
 */
function parseBlockHeader(
  input: Buffer,
  offset: number,
  _checkSize: number
): {
  filters: FilterInfo[];
  lzma2Props: Buffer;
  headerSize: number;
  dataStart: number;
  dataEnd: number;
  nextOffset: number;
} {
  // Block header size
  const blockHeaderSizeRaw = input[offset];
  if (blockHeaderSizeRaw === 0) {
    throw new Error('Invalid block header size (index indicator found instead of block)');
  }
  const blockHeaderSize = (blockHeaderSizeRaw + 1) * 4;

  // Parse block header
  const blockHeaderStart = offset;
  offset++; // skip size byte

  const blockFlags = input[offset++];
  const numFilters = (blockFlags & 0x03) + 1;
  const hasCompressedSize = (blockFlags & 0x40) !== 0;
  const hasUncompressedSize = (blockFlags & 0x80) !== 0;

  // Skip optional sizes
  if (hasCompressedSize) {
    const result = decodeMultibyte(input, offset);
    offset += result.bytesRead;
  }

  if (hasUncompressedSize) {
    const result = decodeMultibyte(input, offset);
    offset += result.bytesRead;
  }

  // Parse all filters
  const filters: FilterInfo[] = [];
  let lzma2Props: Buffer | null = null;

  for (let i = 0; i < numFilters; i++) {
    const filterIdResult = decodeMultibyte(input, offset);
    const filterId = filterIdResult.value;
    offset += filterIdResult.bytesRead;

    const propsSizeResult = decodeMultibyte(input, offset);
    offset += propsSizeResult.bytesRead;

    const filterProps = input.slice(offset, offset + propsSizeResult.value);
    offset += propsSizeResult.value;

    if (filterId === FILTER_LZMA2) {
      // LZMA2 must be the last filter
      lzma2Props = filterProps;
    } else if (filterId === FILTER_DELTA || (filterId >= FILTER_BCJ_X86 && filterId <= FILTER_BCJ_ARM64)) {
      // Preprocessing filter - store for later application
      filters.push({ id: filterId, props: filterProps });
    } else {
      throw new Error(`Unsupported filter: 0x${filterId.toString(16)}`);
    }
  }

  if (!lzma2Props) {
    throw new Error('No LZMA2 filter found in XZ block');
  }

  // Skip to end of block header (must be aligned to 4 bytes)
  const blockDataStart = blockHeaderStart + blockHeaderSize;

  return {
    filters,
    lzma2Props,
    headerSize: blockHeaderSize,
    dataStart: blockDataStart,
    dataEnd: input.length,
    nextOffset: blockDataStart,
  };
}

/**
 * Parse XZ Index to get block positions
 * Works with both Buffer and BufferList
 */
function parseIndex(
  input: BufferLike,
  indexStart: number
): Array<{
  unpaddedSize: number;
  uncompressedSize: number;
}> {
  // One-time binding for buffer access (avoids repeated Buffer.isBuffer checks)
  const getByte = Buffer.isBuffer(input) ? (offset: number) => input[offset] : (offset: number) => input.readByte(offset);

  // Local multibyte decoder using bound getByte
  const decodeMultibyteLocal = (offset: number): { value: number; bytesRead: number } => {
    let value = 0;
    let i = 0;
    let byte: number;
    do {
      if (offset + i >= input.length) {
        throw new Error('Truncated multibyte integer');
      }
      byte = getByte(offset + i);
      value |= (byte & 0x7f) << (i * 7);
      i++;
      if (i > 4) {
        throw new Error('Multibyte integer too large');
      }
    } while (byte & 0x80);
    return { value, bytesRead: i };
  };

  let offset = indexStart;

  // Index indicator (0x00)
  if (getByte(offset) !== 0x00) {
    throw new Error('Invalid index indicator');
  }
  offset++;

  // Number of records
  const countResult = decodeMultibyteLocal(offset);
  const recordCount = countResult.value;
  offset += countResult.bytesRead;

  const records: Array<{ unpaddedSize: number; uncompressedSize: number }> = [];

  // Parse each record
  for (let i = 0; i < recordCount; i++) {
    // Unpadded Size (header + compressed data + check)
    const unpaddedResult = decodeMultibyteLocal(offset);
    offset += unpaddedResult.bytesRead;

    // Uncompressed size
    const uncompressedResult = decodeMultibyteLocal(offset);
    offset += uncompressedResult.bytesRead;

    records.push({ unpaddedSize: unpaddedResult.value, uncompressedSize: uncompressedResult.value });
  }

  return records;
}

// Check sizes by check type (from XZ specification)
const CHECK_SIZES: { [key: number]: number } = {
  0: 0, // None
  1: 4, // CRC32
  4: 8, // CRC64
  10: 32, // SHA-256
};

interface BlockRecord {
  compressedPos: number;
  compressedDataSize: number;
  uncompressedSize: number;
  checkSize: number;
}

interface StreamRecord {
  blocks: BlockRecord[];
  checkId: number;
  padding: number;
}

/**
 * Locate every block of every concatenated stream (xz-file-format.txt section 2.1).
 * Streams are walked from the end: each footer gives its index, whose records give
 * the size of the blocks before it, which gives the start of that stream. Stream
 * padding (null bytes, multiple of 4) may follow any stream.
 * Works with both Buffer and BufferList. Blocks are returned in file order.
 */
function parseStreamList(input: BufferLike): StreamRecord[] {
  if (input.length < 12 || !bufferEquals(input, 0, XZ_MAGIC)) {
    throw new Error('Invalid XZ magic bytes');
  }

  const streams: StreamRecord[] = [];
  let end = input.length;
  while (end > 0) {
    const paddedEnd = end;
    // Skip stream padding (null bytes) before the footer, aligned to 4 bytes
    while (end > 12 && readByte(input, end - 1) === 0x00) {
      end--;
    }
    while (end % 4 !== 0 && end > 12) {
      end++;
    }

    const padding = paddedEnd - end;

    if (!bufferEquals(input, end - 2, XZ_FOOTER_MAGIC)) {
      throw new Error('Invalid XZ footer magic');
    }

    // Backward size (at end - 8) tells us where the index starts
    const backwardSizeLE = readUInt32LE(input, end - 8);
    if (backwardSizeLE === null) {
      throw new Error('Invalid backward size');
    }
    const indexStart = end - 12 - (backwardSizeLE + 1) * 4;
    if (indexStart < 12) {
      throw new Error('Invalid backward size');
    }

    // Stream flags (footer bytes end - 4 and end - 3) give this stream's check type
    const checkId = readByte(input, end - 3) & 0x0f;
    const checkSize = CHECK_SIZES[checkId] ?? 0;

    // Index records give the size of the blocks, hence where this stream starts
    const records = parseIndex(input, indexStart);
    let blocksSize = 0;
    for (let i = 0; i < records.length; i++) {
      blocksSize += Math.ceil(records[i].unpaddedSize / 4) * 4;
    }
    const streamStart = indexStart - blocksSize - 12;
    if (streamStart < 0 || !bufferEquals(input, streamStart, XZ_MAGIC)) {
      throw new Error('Invalid XZ magic bytes');
    }

    // Re-position the blocks now that the stream start is known
    const blocks: BlockRecord[] = [];
    let pos = streamStart + 12;
    for (let i = 0; i < records.length; i++) {
      // Compressed data size = unpadded size - block header - check
      const headerSize = (readByte(input, pos) + 1) * 4;
      blocks.push({ compressedPos: pos, compressedDataSize: records[i].unpaddedSize - headerSize - checkSize, uncompressedSize: records[i].uncompressedSize, checkSize });
      pos += Math.ceil(records[i].unpaddedSize / 4) * 4;
    }
    streams.unshift({ blocks, checkId, padding });
    end = streamStart;
  }
  return streams;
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
    const blockInfo = parseBlockHeader(input, recordStart, record.checkSize);

    // XZ blocks have padding AFTER the check field to align to 4 bytes,
    // but the compressed size from the index is exact - no need to strip padding.
    // LZMA2 data includes a 0x00 end marker which must NOT be stripped.
    const dataStart = recordStart + blockInfo.headerSize;
    const compressedData = input.slice(dataStart, dataStart + record.compressedDataSize);

    let blockOutput = decodeLzma2(compressedData, blockInfo.lzma2Props, record.uncompressedSize) as Buffer;

    // Filters are stored in the order applied during compression, so reverse them
    for (let j = blockInfo.filters.length - 1; j >= 0; j--) {
      blockOutput = applyFilter(blockOutput, blockInfo.filters[j]) as Buffer;
    }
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

        // Parse block header (need to get the header bytes)
        // Read header size byte first
        const headerSizeRaw = getByte(recordStart);
        const headerSize = (headerSizeRaw + 1) * 4;

        // Read the full header to parse filters
        const headerData = input.slice(recordStart, recordStart + headerSize);
        const blockInfo = parseBlockHeader(headerData, 0, record.checkSize);

        // Extract compressed data for this block
        const dataStart = recordStart + headerSize;
        const dataEnd = dataStart + record.compressedDataSize;
        const compressedData = input.slice(dataStart, dataEnd);

        // Decompress this block (native or pure JS, callback-based)
        decodeLzma2Block(compressedData, blockInfo.lzma2Props, record.uncompressedSize, (decodeErr, blockOutput) => {
          if (decodeErr || !blockOutput) {
            pushBlock(decodeErr || new Error('Decode returned no data'));
            return;
          }

          // Apply preprocessing filters in reverse order
          for (let j = blockInfo.filters.length - 1; j >= 0; j--) {
            blockOutput = applyFilter(blockOutput, blockInfo.filters[j]) as Buffer;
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
  /** Size of the file excluding stream padding, as `xz --list` reports it */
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
  let padding = 0;
  for (let i = 0; i < streams.length; i++) {
    blocks += streams[i].blocks.length;
    padding += streams[i].padding;
    for (let j = 0; j < streams[i].blocks.length; j++) uncompressedSize += streams[i].blocks[j].uncompressedSize;
  }
  return { streams: streams.length, blocks, compressedSize: input.length - padding, uncompressedSize, check: CHECK_NAMES[streams[0].checkId] ?? 'none' };
}
