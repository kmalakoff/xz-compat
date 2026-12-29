/**
 * XZ decoder tests
 */

import assert from 'assert';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import url from 'url';
import { createXZDecoder, decodeXZ, getXZInfo } from 'xz-compat';
import { bufferAlloc, bufferFrom } from '../../lib/compat.ts';

const __dirname = path.dirname(typeof __filename !== 'undefined' ? __filename : url.fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, '..', '..', 'fixtures');

function expectDecodeFailure(data: Buffer, done: Mocha.Done, matcher?: RegExp): void {
  decodeXZ(data, (err) => {
    if (!err) return done(new Error('Expected decodeXZ to fail'));
    if (matcher && !matcher.test(err.message)) {
      return done(new Error(`Expected "${err.message}" to match ${matcher}`));
    }
    done();
  });
}

describe('XZ decoder', () => {
  describe('decodeXZ', () => {
    it('should reject invalid magic bytes', (done) => {
      const invalidData = bufferFrom('not an xz file');
      expectDecodeFailure(invalidData, done);
    });

    it('should reject too small files', (done) => {
      const smallData = bufferFrom([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
      expectDecodeFailure(smallData, done);
    });

    it('should reject invalid block header size', (done) => {
      // XZ magic + size byte of 0 (index indicator)
      const invalidData = bufferFrom([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00]);
      expectDecodeFailure(invalidData, done);
    });

    it('should reject invalid footer magic', (done) => {
      const invalidData = bufferAlloc(20, 0);
      // Set XZ magic
      invalidData[0] = 0xfd;
      invalidData[1] = 0x37;
      invalidData[2] = 0x7a;
      invalidData[3] = 0x58;
      invalidData[4] = 0x5a;
      invalidData[5] = 0x00;
      // Set invalid footer magic
      invalidData[18] = 0xff;
      invalidData[19] = 0xff;
      expectDecodeFailure(invalidData, done, /Invalid XZ footer magic/);
    });

    it('should reject unsupported filters', (done) => {
      // This is a minimal test - in reality we'd need a real XZ file
      // But we can verify the error is thrown
      const minimalXZ = bufferFrom([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00, 0x01, 0x59, 0x5a, 0x00, 0x00, 0x08, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
      expectDecodeFailure(minimalXZ, done);
    });
  });

  describe('createXZDecoder', () => {
    it('should create a Transform stream', () => {
      const decoder = createXZDecoder();
      assert.notEqual(decoder, null);
      assert.equal(typeof decoder, 'object');
    });

    it('should have proper stream interface', () => {
      const decoder = createXZDecoder();
      assert.equal(decoder.writable, true);
      assert.equal(decoder.readable, true);
    });

    it('should work with empty input', (done) => {
      const decoder = createXZDecoder();

      decoder.on('error', (_err) => {
        // Expected to error on empty input
        done();
      });

      decoder.on('data', () => {
        done(new Error('Should not emit data for empty input'));
      });

      decoder.end(); // End with no data
    });
  });
  // Real `xz -c` output concatenated per xz-file-format.txt section 2.1 (issue #2)
  describe('concatenated streams', () => {
    const cases: Array<[string, string]> = [
      ['concat-hello-world.xz', 'helloworld'],
      ['concat-hello-space-world.xz', 'hello world'],
      ['concat-hello-empty.xz', 'hello'],
      ['concat-hello-padded-world.xz', 'helloworld'],
    ];
    for (let i = 0; i < cases.length; i++) {
      const name = cases[i][0];
      const expected = cases[i][1];

      it(`decodeXZ ${name}`, (done) => {
        decodeXZ(fs.readFileSync(path.join(FIXTURES, name)), (err, result) => {
          if (err) return done(err);
          try {
            assert.strictEqual(bufferFrom(result as Buffer).toString(), expected);
            done();
          } catch (assertErr) {
            done(assertErr as Error);
          }
        });
      });

      it(`createXZDecoder ${name}`, (done) => {
        const chunks: Buffer[] = [];
        const decoder = createXZDecoder();
        decoder.on('data', (chunk: Buffer) => chunks.push(chunk));
        decoder.on('error', done);
        decoder.on('end', () => {
          try {
            assert.strictEqual(Buffer.concat(chunks).toString(), expected);
            done();
          } catch (assertErr) {
            done(assertErr as Error);
          }
        });
        decoder.end(fs.readFileSync(path.join(FIXTURES, name)));
      });
    }
  });

  // Compared with `xz --list --robot` where xz is installed
  describe('getXZInfo', () => {
    const files = ['concat-hello-empty.xz', 'concat-hello-padded-world.xz', 'concat-hello-space-world.xz', 'concat-hello-world.xz', 'test.tar.xz', 'test-cross-platform.tar.xz'];
    function xzRobot(file: string) {
      if (typeof execFileSync !== 'function') return null; // child_process.execFileSync needs Node 0.12+
      let out: string;
      try {
        out = execFileSync('xz', ['--list', '--robot', file], { encoding: 'utf8' });
      } catch (_err) {
        return null;
      }
      const totals = out
        .split('\n')
        .filter((l) => l.indexOf('totals') === 0)[0]
        .split('\t');
      // totals: streams blocks compressed uncompressed ratio check padding; xz's compressed size includes padding
      const check = totals[6].replace('CRC', 'crc').replace('SHA-256', 'sha256').replace('None', 'none');
      return { streams: +totals[1], blocks: +totals[2], compressedSize: +totals[3] - +totals[7], uncompressedSize: +totals[4], check: check };
    }
    for (let i = 0; i < files.length; i++) {
      const name = files[i];
      it(`matches xz --list for ${name}`, () => {
        const file = path.join(FIXTURES, name);
        const info = getXZInfo(fs.readFileSync(file));
        const expected = xzRobot(file);
        if (expected) assert.strictEqual(JSON.stringify(info), JSON.stringify(expected));
        else assert.ok(info.streams >= 1);
      });
    }

    it('excludes stream padding from compressedSize', () => {
      const data = fs.readFileSync(path.join(FIXTURES, 'concat-hello-padded-world.xz'));
      const info = getXZInfo(data);
      assert.strictEqual(info.streams, 2);
      assert.strictEqual(info.uncompressedSize, 'helloworld'.length);
      assert.strictEqual(info.compressedSize, data.length - 12);
    });

    it('agrees with decodeXZ on uncompressed size', (done) => {
      const data = fs.readFileSync(path.join(FIXTURES, 'test.tar.xz'));
      decodeXZ(data, (err, result) => {
        if (err) return done(err);
        try {
          assert.strictEqual(getXZInfo(data).uncompressedSize, (result as { length: number }).length);
          done();
        } catch (assertErr) {
          done(assertErr as Error);
        }
      });
    });

    it('throws on invalid input', () => {
      assert.throws(() => getXZInfo(bufferFrom('not an xz file')));
      const data = fs.readFileSync(path.join(FIXTURES, 'test.tar.xz'));
      const bad = bufferAlloc(data.length);
      data.copy(bad);
      bad[bad.length - 1] = 0;
      assert.throws(() => getXZInfo(bad));
    });
  });
});

/**
 * Note: Actual XZ file decompression tests would require:
 * 1. Real XZ test files (not .tar.xz which requires TAR extraction)
 * 2. Known-good decompressed output for verification
 *
 * For now, we test error handling and API surface.
 * Integration tests with real XZ files should be added if this library
 * is used for XZ decompression in production.
 */
