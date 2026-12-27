import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  assertTargetMatchesRuntime,
  assertVsixArchiveHygiene,
  findForbiddenArchiveEntries,
  listZipEntries,
  makePackageIgnore,
  parseEmittedFiles,
  readWorkerRuntimeInfo,
  resolveTargetSelection,
  resolveVsixOutputPath,
} from '../scripts/package-vsix.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const vsce = fileURLToPath(new URL('../node_modules/@vscode/vsce/vsce', import.meta.url));

function buildStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.data ?? '');
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);

    localParts.push(local, data);
    centralParts.push(central);
    offset += local.length + data.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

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
  assert.ok(!ignore.includes('!out/nested/model\\[1\\].js.map'));
  assert.match(ignore, /^out\/\*\*\/\*\.js\.map$/m);
  assert.ok(!ignore.includes('!out/**/*.js.map'));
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

test('excludes browser artifacts, docs, English README, and sourcemaps from VSIX contents', () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-package-hygiene-'));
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
    write(join(root, 'README.en.md'), '# Test English\n');
    write(join(root, 'docs', 'images', 'qoder-team-chat.png'), 'png');
    write(join(root, '.playwright-mcp', 'console-test.log'), 'log');
    write(join(root, '.playwright-mcp', 'page-test.png'), 'png');
    const extensionJs = join(root, 'out', 'extension.js');
    const extensionMap = `${extensionJs}.map`;
    write(extensionJs, 'extension');
    write(extensionMap, '{}');
    write(join(root, 'out', 'stale.js.map'), '{}');
    const baseIgnore = readFileSync(join(projectRoot, '.vscodeignore'), 'utf8');
    write(ignorePath, makePackageIgnore(baseIgnore, [extensionJs, extensionMap], root));

    const files = execFileSync(process.execPath,
      [vsce, 'ls', '--no-yarn', '--no-dependencies', '--ignoreFile', ignorePath],
      { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
    assert.ok(files.includes('out/extension.js'));
    assert.ok(!files.includes('out/extension.js.map'));
    assert.ok(!files.includes('out/stale.js.map'));
    assert.ok(!files.includes('README.en.md'));
    assert.ok(!files.some(file => file.startsWith('.playwright-mcp/')));
    assert.ok(!files.some(file => file.startsWith('docs/')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects an explicit VSIX target that mismatches the bundled worker runtime', () => {
  const runtime = readWorkerRuntimeInfo(projectRoot);
  assert.ok(runtime?.target, 'bundled worker runtime target should be readable');
  assert.doesNotThrow(() => assertTargetMatchesRuntime(runtime.target, runtime));
  assert.throws(
    () => assertTargetMatchesRuntime('darwin-arm64', { version: '1.1.83', target: 'linux-x64' }),
    /does not match.*linux-x64/i,
  );
  assert.deepEqual(resolveTargetSelection(['--target', 'linux-x64'], {}), {
    target: 'linux-x64', fromArgs: true, fromEnv: false,
  });
  assert.deepEqual(resolveTargetSelection([], { VSIX_TARGET: 'linux-x64' }), {
    target: 'linux-x64', fromArgs: false, fromEnv: true,
  });
  assert.throws(
    () => resolveTargetSelection(['--target', 'darwin-arm64'], { VSIX_TARGET: 'linux-x64' }),
    /Conflicting VSIX targets/,
  );
  const manifest = { name: 'package-test', version: '1.2.3' };
  assert.equal(resolveVsixOutputPath('/project', manifest, [], undefined), join('/project', 'package-test-1.2.3.vsix'));
  assert.equal(
    resolveVsixOutputPath('/project', manifest, ['--target', 'linux-x64'], 'linux-x64'),
    join('/project', 'package-test-linux-x64-1.2.3.vsix'),
  );
});

test('inspects VSIX archives and rejects leaked artifacts, docs, English README, and sourcemaps', () => {
  assert.deepEqual(
    findForbiddenArchiveEntries([
      'extension/package.json',
      'extension/out/extension.js',
      'extension/node_modules/dependency/index.js.map',
      'extension/.playwright-mcp/console.log',
      'extension/docs/images/qoder-team-chat.png',
      'extension/README.en.md',
      'extension/out/extension.js.map',
    ]),
    [
      'extension/node_modules/dependency/index.js.map',
      'extension/.playwright-mcp/console.log',
      'extension/docs/images/qoder-team-chat.png',
      'extension/README.en.md',
      'extension/out/extension.js.map',
    ],
  );

  const root = mkdtempSync(join(tmpdir(), 'qoder-package-zip-'));
  try {
    const clean = join(root, 'clean.vsix');
    writeFileSync(clean, buildStoredZip([
      { name: 'extension/package.json', data: '{}' },
      { name: 'extension/out/extension.js', data: 'x' },
    ]));
    assert.deepEqual(listZipEntries(clean), ['extension/package.json', 'extension/out/extension.js']);
    assert.deepEqual(assertVsixArchiveHygiene(clean), ['extension/package.json', 'extension/out/extension.js']);

    const dirty = join(root, 'dirty.vsix');
    writeFileSync(dirty, buildStoredZip([
      { name: 'extension/package.json', data: '{}' },
      { name: 'extension/README.en.md', data: '# EN' },
    ]));
    assert.throws(() => assertVsixArchiveHygiene(dirty), /disallowed.*README\.en\.md/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
