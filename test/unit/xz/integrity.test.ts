/**
 * XZ integrity tests: real `xz -C <check>` output, corrupted one byte at a time,
 * must fail on the buffer path (decodeXZ) and the streaming path (createXZDecoder).
 */

import assert from 'assert';
import { crc32 } from 'extract-base-iterator';
import fs from 'fs';
import path from 'path';
import url from 'url';
import { createXZDecoder, decodeXZ } from 'xz-compat';
import { bufferAlloc } from '../../lib/compat.ts';
import { describeBothDecoderPaths } from '../../lib/decoder-paths.ts';

const __dirname = path.dirname(typeof __filename !== 'undefined' ? __filename : url.fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, '..', '..', 'fixtures');

const SOURCE = fs.readFileSync(path.join(FIXTURES, 'check-source.txt'));

type Decode = (data: Buffer, callback: (err: Error | null, output?: Buffer) => void) => void;

const decodeBuffer: Decode = (data, callback) => {
  decodeXZ(data, (err, result) => callback(err || null, result as Buffer));
};

const decodeStream: Decode = (data, callback) => {
  const chunks: Buffer[] = [];
  const decoder = createXZDecoder();
  decoder.on('data', (chunk: Buffer) => chunks.push(chunk));
  decoder.on('error', (err: Error) => callback(err));
  decoder.on('end', () => callback(null, Buffer.concat(chunks)));
  decoder.end(data);
};

const DECODERS: Array<[string, Decode]> = [
  ['decodeXZ', decodeBuffer],
  ['createXZDecoder', decodeStream],
];

interface Layout {
  checkId: number;
  checkSize: number;
  footerStart: number;
  indexStart: number;
  blockHeaderEnd: number;
  firstBlockCheckStart: number;
  firstBlockDataEnd: number;
}

function readVli(data: Buffer, offset: number): number {
  let value = 0;
  let i = 0;
  let byte: number;
  do {
    byte = data[offset + i];
    value += (byte & 0x7f) * 2 ** (7 * i);
    i++;
  } while (byte & 0x80);
  return value;
}

// Offsets of a single-stream file, from its footer and first block header
function layoutOf(data: Buffer): Layout {
  const end = data.length;
  const checkId = data[end - 3] & 0x0f;
  const checkSize = checkId === 0 ? 0 : 4 << Math.floor((checkId - 1) / 3);
  const footerStart = end - 12;
  const indexStart = footerStart - (data.readUInt32LE(end - 8) + 1) * 4;
  const blockHeaderEnd = 12 + (data[12] + 1) * 4;
  // The first block's padded size comes from the first index record
  const unpadded = readVli(data, indexStart + 2);
  const firstBlockEnd = 12 + Math.ceil(unpadded / 4) * 4;
  return { checkId, checkSize, footerStart, indexStart, blockHeaderEnd, firstBlockCheckStart: firstBlockEnd - checkSize, firstBlockDataEnd: firstBlockEnd - checkSize };
}

// Buffer.concat of one buffer returns that same buffer on old Node, so copy explicitly
function copyOf(data: Buffer): Buffer {
  const copy = bufferAlloc(data.length);
  data.copy(copy);
  return copy;
}

function range(from: number, to: number): number[] {
  const result: number[] = [];
  for (let i = from; i < to; i++) result.push(i);
  return result;
}

// Both decoders can report a failure synchronously, so chaining one flip into the next grows the stack by a few
// frames per flip (about 7800 frames after 444 stream flips on Node 8). Windows frames are larger and Node 8 and 10 died
// of it, so each flip starts on a fresh stack.
const nextStack = typeof setImmediate === 'function' ? setImmediate : (fn: () => void) => process.nextTick(fn);

// Flip every offset in turn; each corrupted copy must fail with an error
function expectEveryFlipFails(data: Buffer, offsets: number[], decode: Decode, done: Mocha.Done): void {
  let index = 0;
  const next = () => {
    if (index >= offsets.length) return done();
    const offset = offsets[index++];
    const corrupted = copyOf(data);
    corrupted[offset] ^= 0x01;
    decode(corrupted, (err) => {
      if (!err) return done(new Error(`Corrupting byte ${offset} of ${data.length} was not detected`));
      nextStack(next);
    });
  };
  next();
}

const FIXTURE_NAMES = ['check-none.xz', 'check-crc32.xz', 'check-crc64.xz', 'check-sha256.xz', 'check-crc64-blocks.xz'];

describeBothDecoderPaths('XZ integrity checks', () => {
  for (let f = 0; f < FIXTURE_NAMES.length; f++) {
    const name = FIXTURE_NAMES[f];
    const data = fs.readFileSync(path.join(FIXTURES, name));
    const layout = layoutOf(data);

    describe(name, () => {
      for (let d = 0; d < DECODERS.length; d++) {
        const decoderName = DECODERS[d][0];
        const decode = DECODERS[d][1];

        describe(decoderName, () => {
          it('decodes the unmodified file', (done) => {
            decode(data, (err, output) => {
              if (err) return done(err);
              try {
                assert.strictEqual(output?.toString(), SOURCE.toString());
                done();
              } catch (assertErr) {
                done(assertErr as Error);
              }
            });
          });

          it('rejects a corrupted stream header', (done) => {
            expectEveryFlipFails(data, range(6, 12), decode, done);
          });

          it('rejects a corrupted stream footer', (done) => {
            expectEveryFlipFails(data, range(layout.footerStart, data.length - 2), decode, done);
          });

          it('rejects a corrupted block header', (done) => {
            expectEveryFlipFails(data, range(12, layout.blockHeaderEnd), decode, done);
          });

          it('rejects a corrupted index', (done) => {
            expectEveryFlipFails(data, range(layout.indexStart, layout.footerStart), decode, done);
          });

          // Without a check nothing can detect a flipped data byte, and there is no check field
          if (layout.checkId !== 0) {
            it('rejects corrupted block data', (done) => {
              expectEveryFlipFails(data, range(layout.blockHeaderEnd, layout.firstBlockDataEnd), decode, done);
            });

            it('rejects a corrupted block check', (done) => {
              expectEveryFlipFails(data, range(layout.firstBlockCheckStart, layout.firstBlockCheckStart + layout.checkSize), decode, done);
            });
          }
        });
      }
    });
  }

  // The dictionary size in the block header is a claim, not a size to allocate: the decoder windows at most the
  // output size it was told to expect. Memory use is not observable here, so this guards that an enormous claim still decodes.
  describe('claimed dictionary size', () => {
    const base = fs.readFileSync(path.join(FIXTURES, 'check-crc32.xz'));

    // LZMA2 dictionary size byte 40 claims 4 GiB - 1, the largest value
    function withDictionaryByte(value: number): Buffer {
      const data = copyOf(base);
      const headerEnd = 12 + (data[12] + 1) * 4;
      let pos = 14;
      // compressed and uncompressed sizes (both present, flags 0xc0), then filter id 0x21 and its 1 byte of properties
      for (let field = 0; field < 2; field++) while (data[pos++] & 0x80);
      assert.strictEqual(data[pos], 0x21);
      assert.strictEqual(data[pos + 1], 0x01);
      data[pos + 2] = value;
      data.writeUInt32LE(crc32(data.slice(12, headerEnd - 4)), headerEnd - 4);
      return data;
    }

    for (let d = 0; d < DECODERS.length; d++) {
      const decode = DECODERS[d][1];
      it(`${DECODERS[d][0]} decodes a small file that claims a 4 GiB dictionary`, (done) => {
        decode(withDictionaryByte(40), (err, output) => {
          if (err) return done(err);
          try {
            assert.strictEqual(output?.toString(), SOURCE.toString());
            done();
          } catch (assertErr) {
            done(assertErr as Error);
          }
        });
      });
    }
  });

  // xz decodes a stream whose check type it does not support without verifying it
  describe('unsupported check type', () => {
    const base = fs.readFileSync(path.join(FIXTURES, 'check-crc32.xz'));
    const layout = layoutOf(base);

    // Check ID 3 is reserved and its field is 4 bytes like CRC32's
    function withCheckId3(corruptCheck: boolean): Buffer {
      const data = copyOf(base);
      data[7] = 0x03;
      data[data.length - 3] = 0x03;
      data.writeUInt32LE(crc32(data.slice(6, 8)), 8);
      data.writeUInt32LE(crc32(data.slice(layout.footerStart + 4, data.length - 2)), layout.footerStart);
      if (corruptCheck) data[layout.firstBlockCheckStart] ^= 0xff;
      return data;
    }

    for (let d = 0; d < DECODERS.length; d++) {
      const decode = DECODERS[d][1];
      it(`${DECODERS[d][0]} decodes without verifying`, (done) => {
        decode(withCheckId3(true), (err, output) => {
          if (err) return done(err);
          try {
            assert.strictEqual(output?.toString(), SOURCE.toString());
            done();
          } catch (assertErr) {
            done(assertErr as Error);
          }
        });
      });
    }
  });
});
