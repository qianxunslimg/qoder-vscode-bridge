import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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
  const includes = emittedFiles.map(file => {
    const path = relative(projectRoot, file).split(sep).join('/');
    if (!path.startsWith('out/') || /[\r\n]/.test(path)) {
      throw new Error(`Emitted file outside out/ or invalid path: ${path}`);
    }
    return `!${path.replace(/[?*()[\]\\{}]/g, '\\$&')}`;
  });
  const separator = baseIgnore.endsWith('\n') || !baseIgnore ? '' : '\n';
  return `${baseIgnore}${separator}out/**\n${includes.join('\n')}\n`;
}

function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg === '--ignoreFile' || arg.startsWith('--ignoreFile='))) {
    throw new Error('Use .vscodeignore instead of --ignoreFile when running npm run package.');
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

  const tempDir = mkdtempSync(join(tmpdir(), 'qoder-package-'));
  const ignorePath = join(tempDir, '.vscodeignore');
  try {
    writeFileSync(ignorePath, ignore);
    const vsceDir = dirname(require.resolve('@vscode/vsce/package.json'));
    const result = spawnSync(process.execPath,
      [join(vsceDir, 'vsce'), 'package', '--no-yarn', '--dependencies', ...args, '--ignoreFile', ignorePath],
      { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    return result.status ?? 1;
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
