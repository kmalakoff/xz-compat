import assert from 'assert';
import spawn from 'cross-spawn-cb';
import fs from 'fs';
import os from 'os';
import path from 'path';
import url from 'url';
import * as api from 'xz-compat';

const root = process.cwd();
const major = +process.versions.node.split('.')[0];
const minor = +process.versions.node.split('.')[1];
const canImportESM = (major === 12 && minor >= 17) || (major === 13 && minor >= 2) || major > 13;

function evalScript(script: string, cwd: string, callback: (err?: Error) => void, cleanup?: () => void) {
  const expected = String(api.isNativeAvailable());
  spawn(process.execPath, ['-e', script], { cwd, encoding: 'utf8' }, (err, res) => {
    try {
      if (err) return callback(new Error(`${err.message}\n${(err as { stderr?: string }).stderr || ''}`));
      assert.equal(String(res?.stdout).trim(), expected);
      callback();
    } finally {
      if (cleanup) cleanup();
    }
  });
}

describe('node -e', () => {
  it('cjs build by name', (done) => {
    evalScript("var m = require('xz-compat'); console.log(m.isNativeAvailable());", root, done);
  });

  if (!canImportESM) return;

  it('esm build by name', (done) => {
    evalScript("import('xz-compat').then(function (m) { console.log(m.isNativeAvailable()); })", root, done);
  });

  it('esm build from a directory with no node_modules above it', (done) => {
    // the eval's global require resolves from the cwd, so the cwd must be outside this repository
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'node-eval-'));
    const specifier = url.pathToFileURL(path.join(root, 'dist', 'esm', 'index.js')).href;
    evalScript(`import(${JSON.stringify(specifier)}).then(function (m) { console.log(m.isNativeAvailable()); })`, cwd, done, () => {
      fs.rmdirSync(cwd);
    });
  });
});
