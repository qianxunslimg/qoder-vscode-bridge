import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleExtension } from './bundle.mjs';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const MAX_VSIX_BYTES = 2 * 1024 * 1024;
export const TARGET_VSIX_BYTES = 500 * 1024;

export function makePackageIgnore(baseIgnore) {
  if (/^\s*!out(?:\/|\s|$)/m.test(baseIgnore)) {
    throw new Error('Do not re-include out/ in .vscodeignore; its contents are generated during packaging.');
  }
  if (/^\s*!node_modules(?:\/|\s|$)/m.test(baseIgnore)) {
    throw new Error('Do not re-include node_modules/ in .vscodeignore; the extension is bundled into out/extension.js.');
  }
  const lines = ['out/**', '!out/extension.js', 'out/**/*.js.map'];
  const separator = baseIgnore.endsWith('\n') || !baseIgnore ? '' : '\n';
  return `${baseIgnore}${separator}${lines.join('\n')}\n`;
}

export function rejectTargetSelection(args, env = process.env) {
  for (const arg of args) {
    if (arg === '--target' || arg === '-t' || arg.startsWith('--target=')) {
      throw new Error(
        'This extension is a universal VSIX with no platform-specific runtime; do not pass --target.',
      );
    }
  }
  if (env.VSIX_TARGET?.trim()) {
    throw new Error(
      'VSIX_TARGET is no longer supported; this extension is a universal VSIX with no platform-specific runtime.',
    );
  }
}

function optionValue(args, longName, shortName) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === longName || arg === shortName) {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires a value.`);
      return value;
    }
    if (arg.startsWith(`${longName}=`)) {
      const value = arg.slice(longName.length + 1);
      if (!value) throw new Error(`${longName} requires a value.`);
      return value;
    }
  }
  return undefined;
}

export function resolveVsixOutputPath(projectRoot, manifest, args = []) {
  const out = optionValue(args, '--out', '-o');
  if (out) return resolve(projectRoot, out);
  return join(projectRoot, `${manifest.name}-${manifest.version}.vsix`);
}

export function listZipEntries(vsixPath) {
  const archive = readFileSync(vsixPath);
  const minimumEocdSize = 22;
  if (archive.length < minimumEocdSize) {
    throw new Error(`Not a valid VSIX/ZIP archive (file is too small): ${vsixPath}`);
  }
  const searchStart = Math.max(0, archive.length - minimumEocdSize - 0xffff);
  let eocd = -1;
  for (let offset = archive.length - minimumEocdSize; offset >= searchStart; offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd === -1) {
    throw new Error(`Not a valid VSIX/ZIP archive (missing end of central directory): ${vsixPath}`);
  }
  const entryCount = archive.readUInt16LE(eocd + 10);
  const directorySize = archive.readUInt32LE(eocd + 12);
  const directoryOffset = archive.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error(`ZIP64 VSIX archives are not supported: ${vsixPath}`);
  }
  const directoryEnd = directoryOffset + directorySize;
  if (directoryEnd > archive.length) {
    throw new Error(`Corrupted VSIX central directory: ${vsixPath}`);
  }
  const entries = [];
  let cursor = directoryOffset;
  while (cursor < directoryEnd) {
    if (cursor + 46 > directoryEnd || archive.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Corrupted VSIX central directory entry in ${vsixPath}`);
    }
    const nameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    const nameStart = cursor + 46;
    if (nameStart + nameLength > archive.length) {
      throw new Error(`Corrupted VSIX entry name in ${vsixPath}`);
    }
    entries.push(archive.subarray(nameStart, nameStart + nameLength).toString('utf8'));
    cursor = nameStart + nameLength + extraLength + commentLength;
  }
  if (entries.length !== entryCount) {
    throw new Error(`VSIX entry count mismatch: expected ${entryCount}, read ${entries.length}.`);
  }
  return entries;
}

export function normalizedArchivePath(entry) {
  return entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^extension\//, '');
}

export function findForbiddenArchiveEntries(entries) {
  return entries.filter((entry) => {
    const normalized = normalizedArchivePath(entry);
    return normalized === '.playwright-mcp'
      || normalized.startsWith('.playwright-mcp/')
      || normalized === 'docs'
      || normalized.startsWith('docs/')
      || normalized === 'README.en.md'
      || normalized === 'node_modules'
      || normalized.startsWith('node_modules/')
      || /\.map$/i.test(normalized);
  });
}

export function assertVsixSize(sizeBytes) {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new Error(`Invalid VSIX size: ${sizeBytes}`);
  }
  if (sizeBytes >= MAX_VSIX_BYTES) {
    throw new Error(
      `VSIX is too large: ${(sizeBytes / 1024).toFixed(1)} KB (limit ${(MAX_VSIX_BYTES / 1024).toFixed(0)} KB).`,
    );
  }
}

export function findMissingRequiredArchiveEntries(entries) {
  const normalized = entries.map(normalizedArchivePath);
  const lower = normalized.map((entry) => entry.toLowerCase());
  const missing = [];
  if (!normalized.includes('package.json')) missing.push('extension/package.json');
  if (!normalized.includes('out/extension.js')) missing.push('extension/out/extension.js');
  if (!lower.includes('readme.md')) missing.push('extension/readme.md');
  if (!normalized.some((entry) => entry.startsWith('media/'))) missing.push('extension/media/**');
  return missing;
}

export function assertVsixArchiveHygiene(vsixPath) {
  const entries = listZipEntries(vsixPath);
  const forbidden = findForbiddenArchiveEntries(entries);
  if (forbidden.length > 0) {
    const preview = forbidden.slice(0, 8).join(', ');
    const suffix = forbidden.length > 8 ? `, ... (${forbidden.length} total)` : '';
    throw new Error(`VSIX contains disallowed files: ${preview}${suffix}`);
  }
  const missing = findMissingRequiredArchiveEntries(entries);
  if (missing.length > 0) {
    throw new Error(`VSIX is missing required entries: ${missing.join(', ')}`);
  }
  return entries;
}

function displayPath(targetPath) {
  const relativePath = relative(root, targetPath);
  return relativePath && !relativePath.startsWith('..') ? relativePath : targetPath;
}

function runChecked(command, args, options) {
  const result = spawnSync(command, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${command} ${args.join(' ')}`);
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg === '--ignoreFile' || arg.startsWith('--ignoreFile='))) {
    throw new Error('Use .vscodeignore instead of --ignoreFile when running npm run package.');
  }
  rejectTargetSelection(args, process.env);

  console.log('[package] Type-checking with tsc --noEmit...');
  runChecked(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit'], {
    cwd: root,
    stdio: 'inherit',
  });

  console.log('[package] Bundling src/extension.ts with esbuild...');
  const bundleResult = await bundleExtension({
    outfile: join(root, 'out', 'extension.js'),
    minify: true,
    logLevel: 'warning',
  });
  for (const warning of bundleResult.warnings ?? []) {
    console.warn(`[package] esbuild warning: ${warning.text}`);
  }

  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const vsixPath = resolveVsixOutputPath(root, manifest, args);
  const ignore = makePackageIgnore(readFileSync(join(root, '.vscodeignore'), 'utf8'));
  const tempDir = mkdtempSync(join(tmpdir(), 'qoder-package-'));
  const ignorePath = join(tempDir, '.vscodeignore');
  try {
    writeFileSync(ignorePath, ignore);
    const vsceDir = dirname(require.resolve('@vscode/vsce/package.json'));
    const vsceArgs = [
      join(vsceDir, 'vsce'),
      'package',
      '--no-yarn',
      '--no-dependencies',
      '--ignoreFile',
      ignorePath,
      ...args,
    ];
    runChecked(process.execPath, vsceArgs, { cwd: root, stdio: 'inherit' });
    if (!existsSync(vsixPath)) {
      throw new Error(`VSIX was not created at expected path ${vsixPath}.`);
    }
    const sizeBytes = statSync(vsixPath).size;
    assertVsixSize(sizeBytes);
    const entries = assertVsixArchiveHygiene(vsixPath);
    const sizeKb = (sizeBytes / 1024).toFixed(1);
    console.log(`[package] VSIX: ${displayPath(vsixPath)} (${sizeKb} KB, ${entries.length} entries)`);
    console.log('[package] Archive check passed: universal bundle, no node_modules/, .playwright-mcp/, docs/, README.en.md, or sourcemaps.');
    if (sizeBytes > TARGET_VSIX_BYTES) {
      console.warn(`[package] Warning: VSIX is ${sizeKb} KB (soft target ${(TARGET_VSIX_BYTES / 1024).toFixed(0)} KB).`);
    }
    return 0;
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Temporary ignore cleanup must not hide packaging results.
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((status) => {
    process.exitCode = status;
  }).catch((error) => {
    console.error(`Packaging failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
