/**
 * High-Level 7z-Specific Decoders
 *
 * These functions accept properties separately (matching 7z format structure)
 * and execute either the native lzma-native path or the pure JS fallback.
 *
 * This provides automatic native acceleration for 7z files while maintaining
 * the API that 7z-iterator expects.
 *
 * IMPORTANT: Buffer Management Pattern
 *
 * ❌ SLOW - DO NOT use OutputSink with buffering:
 *   const chunks: Buffer[] = [];
 *   decodeLzma2(data, props, size, { write: c => chunks.push(c) });
 *   return Buffer.concat(chunks);  // ← 3 copies: push + concat + return
 *
 *   OutWindow → chunks.push(chunk) → Buffer.concat(chunks) → result
 *              COPY TO ARRAY              COPY ALL            FINAL BUFFER
 *
 * ✅ FAST - Direct return (let decoder manage buffer):
 *   return decodeLzma2(data, props, size) as Buffer;  // ← 1 copy
 *
 *   OutWindow → pre-allocated buffer → result
 *               DIRECT WRITE
 *
 * The decodeLzma2() function internally pre-allocates the exact output size
 * and writes directly to it. Wrapping with an OutputSink that buffers to an
 * array defeats this optimization by creating unnecessary intermediate copies.
 */

import type { BufferLike } from 'extract-base-iterator';
import { decodeLzma } from './lzma/sync/lzma-decoder.ts';
import { decodeLzma2 } from './lzma/sync/lzma2-decoder.ts';
import { tryLoadNative } from './native.ts';

/** Callback for async decode operations: (error, result) => void */
export type DecodeCallback<T = Buffer> = (error: Error | null, result?: T) => void;

/** Callback invoked when an async 7z decode completes */
export type SevenZDecodeCallback = DecodeCallback<Buffer>;

const schedule = typeof setImmediate === 'function' ? setImmediate : (fn: () => void) => process.nextTick(fn);

export function decode7zLzma(data: BufferLike, properties: Buffer, unpackSize: number, callback: SevenZDecodeCallback): void;
export function decode7zLzma(data: BufferLike, properties: Buffer, unpackSize: number): Promise<Buffer>;
/**
 * Decode LZMA-compressed data from a 7z file
 */
export function decode7zLzma(data: BufferLike, properties: Buffer, unpackSize: number, callback?: SevenZDecodeCallback): Promise<Buffer> | void {
  const worker = (cb: SevenZDecodeCallback) => {
    const fallback = () => {
      schedule(() => {
        try {
          cb(null, decodeLzma(data, properties, unpackSize) as Buffer);
        } catch (err) {
          cb(err as Error);
        }
      });
    };

    const native = tryLoadNative();
    if (native?.lzma) {
      try {
        // Native lzma-native expects Buffer, convert if needed
        const buf = Buffer.isBuffer(data) ? data : data.toBuffer();
        const promise = native.lzma(buf, properties, unpackSize);
        if (promise && typeof promise.then === 'function') {
          promise.then((value) => cb(null, value), fallback);
          return;
        }
      } catch {
        // fall through to fallback
      }
    }
    fallback();
  };

  if (typeof callback === 'function') return worker(callback);
  return new Promise((resolve, reject) => worker((err, value) => (err ? reject(err) : resolve(value as Buffer))));
}

/**
 * Decode LZMA2-compressed data from a 7z file
 */
export function decode7zLzma2(data: BufferLike, properties: Buffer, unpackSize: number | undefined, callback: SevenZDecodeCallback): void;
export function decode7zLzma2(data: BufferLike, properties: Buffer, unpackSize?: number): Promise<Buffer>;
export function decode7zLzma2(data: BufferLike, properties: Buffer, unpackSize?: number, callback?: SevenZDecodeCallback): Promise<Buffer> | void {
  const worker = (cb: SevenZDecodeCallback) => {
    const fallback = () => {
      schedule(() => {
        try {
          cb(null, decodeLzma2(data, properties, unpackSize) as Buffer);
        } catch (err) {
          cb(err as Error);
        }
      });
    };

    const native = tryLoadNative();
    if (native?.lzma2) {
      try {
        // Native lzma-native expects Buffer, convert if needed
        const buf = Buffer.isBuffer(data) ? data : data.toBuffer();
        const promise = native.lzma2(buf, properties, unpackSize);
        if (promise && typeof promise.then === 'function') {
          promise.then((value) => cb(null, value), fallback);
          return;
        }
      } catch {
        // fall through to fallback
      }
    }
    fallback();
  };

  if (typeof callback === 'function') return worker(callback);
  return new Promise((resolve, reject) => worker((err, value) => (err ? reject(err) : resolve(value as Buffer))));
}
