import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { makePackageIgnore, parseEmittedFiles } from '../scripts/package-vsix.mjs';

const vsce = fileURLToPath(new URL('../node_modules/@vscode/vsce/vsce', import.meta.url));

test('only whitelists files emitted inside the output directory', () => {
  const root = join(tmpdir(), 'qoder-package-project');
  const js = join(root, 'out', 'nested', 'model[1].js');
  const map = `${js}.map`;
  const output = `TSFILE: ${js}\nTSFILE: ${map}\n`;
  assert.deepEqual(parseEmittedFiles(output, root), [js, map]);

  const ignore = makePackageIgnore('src/**\n', [js, map], root);
  assert.match(ignore, /src\/\*\*/);
  assert.match(ignore, /out\/\*\*/);
  assert.ok(ignore.includes('!out/nested/model\\[1\\].js\n'));
  assert.throws(() => makePackageIgnore('', [join(root, 'src', 'model.js')], root), /outside.*out/i);
  assert.throws(() => parseEmittedFiles('no output', root), /no files/i);
});

test('vsce excludes stale output while preserving current files and other ignore rules', () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-package-test-'));
  const current = join(root, 'out', 'extension.js');
  const nested = join(root, 'out', 'nested', 'model[1].js');
  const ignorePath = join(root, '.test-vscodeignore');
  const write = (path, content = '') => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };

  try {
    write(join(root, 'package.json'), JSON.stringify({
      name: 'package-test', publisher: 'test', version: '1.0.0', engines: { vscode: '>=1.106.0' },
      main: './out/extension.js', activationEvents: ['onStartupFinished'],
    }));
    write(join(root, 'README.md'), '# Test\n');
    write(current, 'current');
    write(nested, 'nested');
    write(join(root, 'out', 'stale.js'), 'stale');
    write(join(root, 'out', 'stale.js.map'), 'stale map');
    write(join(root, 'src', 'private.ts'), 'private');
    write(ignorePath, makePackageIgnore('src/**\n', [current, nested], root));

    const files = execFileSync(process.execPath,
      [vsce, 'ls', '--no-yarn', '--no-dependencies', '--ignoreFile', ignorePath],
      { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
    assert.ok(files.includes('out/extension.js'));
    assert.ok(files.includes('out/nested/model[1].js'));
    assert.ok(!files.includes('out/stale.js'));
    assert.ok(!files.includes('out/stale.js.map'));
    assert.ok(!files.includes('src/private.ts'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
