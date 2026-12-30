/**
 * XZ decoder tests using official tukaani-project/xz test files
 *
 * These tests verify the XZ decoder against the official test suite
 * from the xz reference implementation.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createXZDecoder, decodeXZ } from 'xz-compat';
import { describeBothDecoderPaths } from '../lib/decoder-paths.ts';
import { ensureXZTestData, getXZCacheDir } from '../lib/download.ts';

const TEST_FILES_DIR = path.join(getXZCacheDir(), 'tests', 'files');

/**
 * Helper to check if test files exist
 */
function testFilesExist(): boolean {
  return fs.existsSync(TEST_FILES_DIR) && fs.existsSync(path.join(TEST_FILES_DIR, 'good-0-empty.xz'));
}

function decodeAndAssert(data: Buffer, done: Mocha.Done, assertion: (result: Buffer) => void): void {
  decodeXZ(data, (err, result) => {
    if (err) return done(err);
    try {
      assertion(result as Buffer);
      done();
    } catch (assertErr) {
      done(assertErr as Error);
    }
  });
}

function expectDecodeError(data: Buffer, done: Mocha.Done, matcher?: RegExp | ((error: Error) => void)): void {
  decodeXZ(data, (err) => {
    if (!err) return done(new Error('Expected decodeXZ to fail'));
    try {
      if (matcher) {
        if (typeof matcher === 'function') {
          matcher(err);
        } else if (!matcher.test(err.message)) {
          throw new Error(`Expected error "${err.message}" to match ${matcher}`);
        }
      }
      done();
    } catch (assertErr) {
      done(assertErr as Error);
    }
  });
}

// Every file xz rejects (`xz -t` exits 1)
const REJECTED_FILES = [
  'bad-0-backward_size.xz',
  'bad-0-empty-truncated.xz',
  'bad-0-footer_magic.xz',
  'bad-0-header_magic.xz',
  'bad-0-nonempty_index.xz',
  'bad-0cat-alone.xz',
  'bad-0cat-header_magic.xz',
  'bad-0catpad-empty.xz',
  'bad-0pad-empty.xz',
  'bad-1-block_header-1.xz',
  'bad-1-block_header-2.xz',
  'bad-1-block_header-3.xz',
  'bad-1-block_header-4.xz',
  'bad-1-block_header-5.xz',
  'bad-1-block_header-6.xz',
  'bad-1-check-crc32-2.xz',
  'bad-1-check-crc32.xz',
  'bad-1-check-crc64.xz',
  'bad-1-check-sha256.xz',
  'bad-1-lzma2-1.xz',
  'bad-1-lzma2-10.xz',
  'bad-1-lzma2-11.xz',
  'bad-1-lzma2-2.xz',
  'bad-1-lzma2-3.xz',
  'bad-1-lzma2-4.xz',
  'bad-1-lzma2-5.xz',
  'bad-1-lzma2-6.xz',
  'bad-1-lzma2-7.xz',
  'bad-1-lzma2-8.xz',
  'bad-1-lzma2-9.xz',
  'bad-1-stream_flags-1.xz',
  'bad-1-stream_flags-2.xz',
  'bad-1-stream_flags-3.xz',
  'bad-1-vli-1.xz',
  'bad-1-vli-2.xz',
  'bad-2-compressed_data_padding.xz',
  'bad-2-index-1.xz',
  'bad-2-index-2.xz',
  'bad-2-index-3.xz',
  'bad-2-index-4.xz',
  'bad-2-index-5.xz',
  'bad-3-index-uncomp-overflow.xz',
  'unsupported-block_header.xz',
  'unsupported-filter_flags-2.xz',
  'unsupported-filter_flags-3.xz',
];

function decodeStreaming(data: Buffer, callback: (err: Error | null) => void): void {
  const decoder = createXZDecoder();
  decoder.on('data', () => undefined);
  decoder.on('error', (err: Error) => callback(err));
  decoder.on('end', () => callback(null));
  decoder.end(data);
}

describeBothDecoderPaths('XZ decoder - official test files', () => {
  before((done) => {
    // Download/clone XZ test data - this MUST succeed
    ensureXZTestData((err) => {
      if (err) {
        console.log('    ERROR: Failed to download XZ test data:', err.message);
        return done(new Error(`Failed to download XZ test data: ${err.message}`));
      }

      // Verify test files actually exist after download
      if (!testFilesExist()) {
        console.log('    ERROR: XZ test files not found after download');
        return done(new Error('XZ test files not found in .cache/shared/xz-<commit>/tests/files after ensureXZTestData()'));
      }

      console.log('    XZ test files ready');
      done();
    });
  });

  describe('Good files - empty streams', () => {
    it('good-0-empty.xz - one stream with no blocks', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-0-empty.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.strictEqual(result.length, 0);
      });
    });

    it('good-0pad-empty.xz - empty stream with 4-byte padding', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-0pad-empty.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.strictEqual(result.length, 0);
      });
    });

    it('good-0cat-empty.xz - two empty streams concatenated', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-0cat-empty.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.strictEqual(result.length, 0);
      });
    });

    it('good-0catpad-empty.xz - two empty streams with padding between', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-0catpad-empty.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.strictEqual(result.length, 0);
      });
    });
  });

  describe('Good files - check types', () => {
    it('good-1-check-none.xz - no integrity check', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-check-none.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });

    it('good-1-check-crc32.xz - CRC32 check', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-check-crc32.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });

    it('good-1-check-crc64.xz - CRC64 check', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-check-crc64.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });

    it('good-1-check-sha256.xz - SHA-256 check', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-check-sha256.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });
  });

  describe('Good files - block header formats', () => {
    it('good-1-block_header-1.xz - compressed and uncompressed size in header', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-block_header-1.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });

    it('good-1-block_header-2.xz - known compressed size', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-block_header-2.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });

    it('good-1-block_header-3.xz - known uncompressed size', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-block_header-3.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });
  });

  describe('Good files - LZMA2 variations', () => {
    it('good-1-lzma2-1.xz - two chunks, second sets new properties', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-lzma2-1.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });

    it('good-1-lzma2-2.xz - two chunks, second resets state', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-lzma2-2.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });

    it('good-1-lzma2-3.xz - uncompressed then LZMA with dict reset', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-lzma2-3.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });

    it('good-1-lzma2-4.xz - LZMA, uncompressed dict reset, LZMA new props', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-lzma2-4.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });

    it('good-1-lzma2-5.xz - empty LZMA2 stream with end marker only', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-1-lzma2-5.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.strictEqual(result.length, 0);
      });
    });

    it('good-2-lzma2.xz - two blocks with one uncompressed chunk each', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'good-2-lzma2.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });
  });

  describe('Good files - ARM64 BCJ', () => {
    // SHA-256 of the output of `xz -dc` (issue #3)
    const EXPECTED_SHA256 = '022bfaefea07d1647ac4ffdebd3a3e511202664207a3cd67f5af5b32e87ef524';
    const names = ['good-1-arm64-lzma2-1.xz', 'good-1-arm64-lzma2-2.xz'];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      it(`${name} - decodes to the XZ Utils output`, (done) => {
        const data = fs.readFileSync(path.join(TEST_FILES_DIR, name));
        decodeAndAssert(data, done, (result) => {
          assert.strictEqual(result.length, 8576);
          assert.strictEqual(crypto.createHash('sha256').update(result).digest('hex'), EXPECTED_SHA256);
        });
      });
    }
  });

  describe('Bad files - header errors', () => {
    it('bad-0-header_magic.xz - wrong header magic', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'bad-0-header_magic.xz'));
      expectDecodeError(data, done, /magic/i);
    });

    it('bad-0-footer_magic.xz - wrong footer magic', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'bad-0-footer_magic.xz'));
      expectDecodeError(data, done, /footer|magic/i);
    });

    it('bad-0-empty-truncated.xz - truncated file', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'bad-0-empty-truncated.xz'));
      expectDecodeError(data, done);
    });
  });

  describe('Bad files - LZMA2 errors', () => {
    it('bad-1-lzma2-1.xz - first chunk doesnt reset dictionary', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'bad-1-lzma2-1.xz'));
      expectDecodeError(data, done, /reset the dictionary/i);
    });

    it('bad-1-lzma2-6.xz - reserved control byte 0x03', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'bad-1-lzma2-6.xz'));
      expectDecodeError(data, done);
    });
  });

  describe('Every file xz rejects', () => {
    for (let i = 0; i < REJECTED_FILES.length; i++) {
      const name = REJECTED_FILES[i];
      it(`${name} - decodeXZ fails`, (done) => {
        expectDecodeError(fs.readFileSync(path.join(TEST_FILES_DIR, name)), done);
      });
      it(`${name} - createXZDecoder fails`, (done) => {
        decodeStreaming(fs.readFileSync(path.join(TEST_FILES_DIR, name)), (err) => done(err ? undefined : new Error('Expected createXZDecoder to fail')));
      });
    }
  });

  describe('Unsupported check type', () => {
    // xz decodes it without verifying the check and exits with a warning
    it('unsupported-check.xz - decodes on both paths', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'unsupported-check.xz'));
      decodeAndAssert(data, done, (result) => {
        assert.ok(result.length > 0);
      });
    });
  });

  describe('Unsupported files', () => {
    it('unsupported-filter_flags-1.xz - unsupported filter ID 0x7F', (done) => {
      const data = fs.readFileSync(path.join(TEST_FILES_DIR, 'unsupported-filter_flags-1.xz'));
      expectDecodeError(data, done, /unsupported|filter/i);
    });
  });
});
