import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The SDK spawns its bundled worker from dist/_worker at runtime (entrypoint,
// builtin/, vendor/, node_modules/ and runtime-info.json). Keep the
// .vscodeignore re-include for that directory: without it the VSIX omits the
// worker runtime and Qoder requests cannot start.
const WORKER_RUNTIME_INFO = join(
  'node_modules', '@qoder-ai', 'qoder-agent-sdk', 'dist', '_worker', 'runtime-info.json',
);

export function parseEmittedFiles(output) {
  const files = output.split(/\r?\n/)
    .filter(line => line.startsWith('TSFILE: '))
    .map(line => line.slice('TSFILE: '.length));
  if (files.length === 0) throw new Error('TypeScript emitted no files.');
  return files;
}

export function makePackageIgnore(baseIgnore, emittedFiles, projectRoot) {
  if (/^\s*!out(?:\/|\s|$)/m.test(baseIgnore)) {
    throw new Error('Do not re-include out/ in .vscodeignore; its contents are generated during packaging.');
  }
  const relativeFiles = emittedFiles.map(file => {
    const path = relative(projectRoot, file).split(sep).join('/');
    if (!path.startsWith('out/') || /[\r\n]/.test(path)) {
      throw new Error(`Emitted file outside out/ or invalid path: ${path}`);
    }
    return path;
  });
  const includes = relativeFiles
    .filter(path => !/\.js\.map$/i.test(path))
    .map(path => `!${path.replace(/[?*()[\]\\{}]/g, '\\$&')}`);
  const lines = ['out/**', ...includes, 'out/**/*.js.map'];
  const separator = baseIgnore.endsWith('\n') || !baseIgnore ? '' : '\n';
  return `${baseIgnore}${separator}${lines.join('\n')}\n`;
}

export function readWorkerRuntimeInfo(projectRoot = root) {
  const infoPath = join(projectRoot, WORKER_RUNTIME_INFO);
  if (!existsSync(infoPath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(infoPath, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read Qoder worker runtime metadata at ${infoPath}: ${error.message}`);
  }
  return {
    path: infoPath,
    version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
    target: typeof parsed.target === 'string' ? parsed.target : undefined,
  };
}

export function resolveTargetSelection(args, env = process.env) {
  const selected = [];
  let fromArgs = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--target' || arg === '-t') {
      fromArgs = true;
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new Error(`${arg} requires a VS Code target value.`);
      }
      selected.push(value);
      index += 1;
    } else if (arg.startsWith('--target=')) {
      fromArgs = true;
      const value = arg.slice('--target='.length);
      if (!value) throw new Error('--target requires a VS Code target value.');
      selected.push(value);
    }
  }
  const envTarget = env.VSIX_TARGET?.trim();
  if (envTarget) selected.push(envTarget);
  const unique = [...new Set(selected)];
  if (unique.length > 1) {
    throw new Error(`Conflicting VSIX targets: ${unique.join(', ')}. Pass only one of --target or VSIX_TARGET.`);
  }
  return { target: unique[0], fromArgs, fromEnv: Boolean(envTarget) };
}

export function assertTargetMatchesRuntime(target, runtimeInfo) {
  if (!target || !runtimeInfo?.target) return;
  if (target !== runtimeInfo.target) {
    const version = runtimeInfo.version ? ` (worker runtime ${runtimeInfo.version})` : '';
    throw new Error(
      `VSIX target "${target}" does not match the bundled Qoder worker runtime target "${runtimeInfo.target}"${version}. ` +
      `The worker runtime is platform-specific; install dependencies on a ${target} host, or omit --target to build for ${runtimeInfo.target}.`,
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

export function resolveVsixOutputPath(projectRoot, manifest, args, target) {
  const out = optionValue(args, '--out', '-o');
  if (out) return resolve(projectRoot, out);
  const platform = target ? `${target}-` : '';
  return join(projectRoot, `${manifest.name}-${platform}${manifest.version}.vsix`);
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

function normalizedArchivePath(entry) {
  return entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^extension\//, '');
}

export function findForbiddenArchiveEntries(entries) {
  return entries.filter(entry => {
    const normalized = normalizedArchivePath(entry);
    return normalized === '.playwright-mcp'
      || normalized.startsWith('.playwright-mcp/')
      || normalized === 'docs'
      || normalized.startsWith('docs/')
      || normalized === 'README.en.md'
      || /\.map$/i.test(normalized);
  });
}

export function assertVsixArchiveHygiene(vsixPath) {
  const entries = listZipEntries(vsixPath);
  const forbidden = findForbiddenArchiveEntries(entries);
  if (forbidden.length > 0) {
    const preview = forbidden.slice(0, 8).join(', ');
    const suffix = forbidden.length > 8 ? `, ... (${forbidden.length} total)` : '';
    throw new Error(`VSIX contains disallowed files: ${preview}${suffix}`);
  }
  return entries;
}

function displayPath(path) {
  const relativePath = relative(root, path);
  return relativePath && !relativePath.startsWith('..') ? relativePath : path;
}

function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg === '--ignoreFile' || arg.startsWith('--ignoreFile='))) {
    throw new Error('Use .vscodeignore instead of --ignoreFile when running npm run package.');
  }

  const runtimeInfo = readWorkerRuntimeInfo(root);
  const targetSelection = resolveTargetSelection(args, process.env);
  if (targetSelection.target && runtimeInfo?.target) {
    assertTargetMatchesRuntime(targetSelection.target, runtimeInfo);
  } else if (targetSelection.target) {
    console.warn(`[package] Warning: bundled worker runtime metadata not found at ${WORKER_RUNTIME_INFO}; cannot verify VSIX target ${targetSelection.target}.`);
  }
  const runtimeLabel = runtimeInfo
    ? `${runtimeInfo.version} (${runtimeInfo.target ?? 'unknown target'})`
    : 'not found';
  console.log(`[package] Bundled Qoder worker runtime: ${runtimeLabel}`);
  if (targetSelection.target) {
    console.log(`[package] VSIX target: ${targetSelection.target}${runtimeInfo?.target ? ' (matches bundled worker runtime)' : ''}`);
  } else {
    console.log('[package] VSIX target: unspecified (bundled worker runtime is still platform-specific to this host)');
  }

  const compile = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', './', '--listEmittedFiles'], {
    cwd: root, encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'],
  });
  if (compile.error) throw compile.error;
  if (compile.status !== 0) {
    process.stdout.write(compile.stdout);
    return compile.status ?? 1;
  }
  const diagnostics = compile.stdout.split(/\r?\n/).filter(line => line && !line.startsWith('TSFILE: '));
  if (diagnostics.length) process.stdout.write(`${diagnostics.join('\n')}\n`);
  const files = parseEmittedFiles(compile.stdout);
  const ignore = makePackageIgnore(readFileSync(join(root, '.vscodeignore'), 'utf8'), files, root);
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const vsixPath = resolveVsixOutputPath(root, manifest, args, targetSelection.target);

  const tempDir = mkdtempSync(join(tmpdir(), 'qoder-package-'));
  const ignorePath = join(tempDir, '.vscodeignore');
  try {
    writeFileSync(ignorePath, ignore);
    const vsceDir = dirname(require.resolve('@vscode/vsce/package.json'));
    const vsceArgs = [...args];
    if (targetSelection.target && !targetSelection.fromArgs) {
      vsceArgs.push('--target', targetSelection.target);
    }
    vsceArgs.push('--ignoreFile', ignorePath);
    const result = spawnSync(process.execPath,
      [join(vsceDir, 'vsce'), 'package', '--no-yarn', '--dependencies', ...vsceArgs],
      { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;

    if (!existsSync(vsixPath)) {
      throw new Error(`VSIX was not created at expected path ${vsixPath}.`);
    }
    const sizeMb = (statSync(vsixPath).size / (1024 * 1024)).toFixed(2);
    const entries = assertVsixArchiveHygiene(vsixPath);
    console.log(`[package] VSIX: ${displayPath(vsixPath)} (${sizeMb} MB, ${entries.length} entries)`);
    console.log('[package] Archive check passed: no .playwright-mcp/, docs/, README.en.md, or sourcemaps.');
    return 0;
  } finally {
    try { unlinkSync(ignorePath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmdirSync(tempDir);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`Packaging failed: ${error.message}`);
    process.exitCode = 1;
  }
}
