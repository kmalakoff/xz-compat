/**
 * LZMA Decoder Module
 *
 * Provides both synchronous and streaming LZMA1/LZMA2 decoders.
 *
 * Synchronous API: Use when input is a complete Buffer
 * Streaming API: Use with Transform streams for memory-efficient decompression
 *
 * LZMA1 vs LZMA2:
 * - LZMA2 is chunked and supports true streaming with bounded memory
 * - LZMA1 has no chunk boundaries and requires buffering all input for streaming
 */

// Streaming decoders (Transform streams)
export { createLzma2Decoder, createLzmaDecoder } from './stream/transforms.ts';
// Synchronous decoders (for Buffer input)
export { decodeLzma } from './sync/lzma-decoder.ts';
export { decodeLzma2 } from './sync/lzma2-decoder.ts';
