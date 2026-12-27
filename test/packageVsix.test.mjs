import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  MAX_VSIX_BYTES,
  TARGET_VSIX_BYTES,
  assertVsixArchiveHygiene,
  assertVsixSize,
  findForbiddenArchiveEntries,
  findMissingRequiredArchiveEntries,
  listZipEntries,
  makePackageIgnore,
  normalizedArchivePath,
  rejectTargetSelection,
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

test('package ignore enables only the single bundled extension file', () => {
  assert.equal(MAX_VSIX_BYTES, 2 * 1024 * 1024);
  assert.equal(TARGET_VSIX_BYTES, 500 * 1024);
  const ignore = makePackageIgnore('src/**\nnode_modules/**\n');
  assert.match(ignore, /^src\/\*\*$/m);
  assert.match(ignore, /^node_modules\/\*\*$/m);
  assert.match(ignore, /^out\/\*\*$/m);
  assert.match(ignore, /^!out\/extension\.js$/m);
  assert.match(ignore, /^out\/\*\*\/\*\.js\.map$/m);
  assert.throws(
    () => makePackageIgnore('src/**\n!out/extension.js\n'),
    /Do not re-include out\//,
  );
  assert.throws(
    () => makePackageIgnore('src/**\n!node_modules/foo/**\n'),
    /Do not re-include node_modules\//,
  );
});

test('rejects platform-specific target selection for a universal VSIX', () => {
  assert.doesNotThrow(() => rejectTargetSelection([], {}));
  for (const args of [['--target', 'linux-x64'], ['--target=linux-x64'], ['-t', 'linux-x64']]) {
    assert.throws(() => rejectTargetSelection(args, {}), /universal VSIX/);
  }
  assert.throws(() => rejectTargetSelection([], { VSIX_TARGET: 'linux-x64' }), /VSIX_TARGET is no longer supported/);
});

test('resolves default and explicit VSIX output paths', () => {
  const manifest = { name: 'package-test', version: '1.2.3' };
  assert.equal(
    resolveVsixOutputPath('/project', manifest, []),
    join('/project', 'package-test-1.2.3.vsix'),
  );
  assert.equal(
    resolveVsixOutputPath('/project', manifest, ['--out', 'dist/test.vsix']),
    join('/project', 'dist/test.vsix'),
  );
  assert.equal(
    resolveVsixOutputPath('/project', manifest, ['-o', 'dist/short.vsix']),
    join('/project', 'dist/short.vsix'),
  );
  assert.throws(() => resolveVsixOutputPath('/project', manifest, ['--out']), /requires a value/);
});

test('enforces the VSIX size budget', () => {
  assert.doesNotThrow(() => assertVsixSize(1024));
  assert.doesNotThrow(() => assertVsixSize(MAX_VSIX_BYTES - 1));
  assert.throws(() => assertVsixSize(MAX_VSIX_BYTES), /VSIX is too large/);
  assert.throws(() => assertVsixSize(MAX_VSIX_BYTES + 1), /VSIX is too large/);
  assert.throws(() => assertVsixSize(0), /Invalid VSIX size/);
  assert.throws(() => assertVsixSize(Number.NaN), /Invalid VSIX size/);
});

test('vsce includes README, media, and bundled extension while excluding private artifacts', () => {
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
    write(join(root, 'node_modules', 'dependency', 'index.js'), 'dep');
    write(join(root, 'media', 'icon.png'), 'png');
    write(join(root, 'media', 'icon.svg'), '<svg/>');
    write(join(root, 'src', 'private.ts'), 'private');
    write(join(root, 'out', 'extension.js'), 'extension');
    write(join(root, 'out', 'extension.js.map'), '{}');
    write(join(root, 'out', 'stale.js'), 'stale');
    const baseIgnore = readFileSync(join(projectRoot, '.vscodeignore'), 'utf8');
    write(ignorePath, makePackageIgnore(baseIgnore));

    const files = execFileSync(process.execPath,
      [vsce, 'ls', '--no-yarn', '--no-dependencies', '--ignoreFile', ignorePath],
      { cwd: root, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    assert.ok(files.includes('out/extension.js'), files.join('\n'));
    assert.ok(files.includes('README.md'), files.join('\n'));
    assert.ok(files.includes('media/icon.png'), files.join('\n'));
    assert.ok(files.includes('media/icon.svg'), files.join('\n'));
    assert.equal(files.includes('out/extension.js.map'), false);
    assert.equal(files.includes('out/stale.js'), false);
    assert.equal(files.includes('src/private.ts'), false);
    assert.equal(files.includes('README.en.md'), false);
    assert.equal(files.some((file) => file.startsWith('.playwright-mcp/')), false);
    assert.equal(files.some((file) => file.startsWith('docs/')), false);
    assert.equal(files.some((file) => file.startsWith('node_modules/')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inspects VSIX archives and rejects leaked artifacts, dependencies, docs, and sourcemaps', () => {
  assert.equal(normalizedArchivePath('extension/out/extension.js'), 'out/extension.js');
  assert.deepEqual(
    findForbiddenArchiveEntries([
      'extension/package.json',
      'extension/out/extension.js',
      'extension/node_modules/dependency/index.js',
      'extension/node_modules/dependency/index.js.map',
      'extension/.playwright-mcp/console.log',
      'extension/docs/images/qoder-team-chat.png',
      'extension/README.en.md',
      'extension/out/extension.js.map',
    ]),
    [
      'extension/node_modules/dependency/index.js',
      'extension/node_modules/dependency/index.js.map',
      'extension/.playwright-mcp/console.log',
      'extension/docs/images/qoder-team-chat.png',
      'extension/README.en.md',
      'extension/out/extension.js.map',
    ],
  );

  const root = mkdtempSync(join(tmpdir(), 'qoder-package-zip-'));
  try {
    const cleanEntries = [
      { name: 'extension/package.json', data: '{}' },
      { name: 'extension/out/extension.js', data: 'x' },
      { name: 'extension/README.md', data: '# Qoder' },
      { name: 'extension/media/icon.png', data: 'png' },
    ];
    const clean = join(root, 'clean.vsix');
    writeFileSync(clean, buildStoredZip(cleanEntries));
    assert.deepEqual(listZipEntries(clean), cleanEntries.map((entry) => entry.name));
    assert.deepEqual(assertVsixArchiveHygiene(clean), cleanEntries.map((entry) => entry.name));
    assert.deepEqual(findMissingRequiredArchiveEntries(cleanEntries.map((entry) => entry.name)), []);

    const missing = join(root, 'missing.vsix');
    writeFileSync(missing, buildStoredZip([
      { name: 'extension/package.json', data: '{}' },
    ]));
    assert.deepEqual(findMissingRequiredArchiveEntries(listZipEntries(missing)), [
      'extension/out/extension.js',
      'extension/readme.md',
      'extension/media/**',
    ]);
    assert.throws(() => assertVsixArchiveHygiene(missing), /missing required entries.*out\/extension\.js/i);

    const dirty = join(root, 'dirty.vsix');
    writeFileSync(dirty, buildStoredZip([
      ...cleanEntries,
      { name: 'extension/node_modules/dep/index.js', data: 'dep' },
    ]));
    assert.throws(() => assertVsixArchiveHygiene(dirty), /disallowed files.*node_modules/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
