import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, rmSync, mkdtempSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bundleExtension } from '../scripts/bundle.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('the Marketplace manifest points to a 256px PNG icon', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const png = readFileSync(join(root, manifest.icon));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
});

test('the Marketplace and tab icons share a simple vector identity', () => {
  const badges = [];
  const marks = [];
  for (const file of ['icon.svg', 'bridge-dark.svg', 'bridge-light.svg']) {
    const svg = readFileSync(join(root, 'media', file), 'utf8');
    assert.match(svg, /viewBox="0 0 64 64"/);
    const badge = svg.match(/<path d="([^"]+)" fill="#1e9de0"\/>/i)?.[1];
    const mark = svg.match(/<path d="([^"]+)" fill="#fff" fill-rule="evenodd"/i)?.[1];
    assert.ok(badge && mark, `${file} must contain the chat badge and its mark`);
    badges.push(badge);
    marks.push(mark);
    assert.doesNotMatch(svg, /<script|<foreignObject/i);
  }
  assert.equal(new Set(badges).size, 1);
  assert.equal(new Set(marks).size, 1);
});

test('manifest targets native VS Code chat through qodercli without runtime dependencies', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'qoder-vscode-bridge');
  assert.equal(manifest.version, '2.0.0');
  assert.equal(manifest.engines.vscode, '>=1.106.0');
  assert.equal(manifest.main, './out/extension.js');
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.devDependencies['@types/vscode'], '1.106.0');
  assert.equal(manifest.devDependencies['@qoder-ai/qoder-agent-sdk'], undefined);
  assert.equal(manifest.devDependencies.zod, undefined);
  assert.ok(manifest.devDependencies.esbuild);
  assert.equal(manifest.contributes.languageModelChatProviders[0].vendor, 'qoder');
  const tools = manifest.contributes.languageModelTools.map((tool) => tool.name);
  assert.deepEqual(tools, ['qoder_read_file']);
  const commands = manifest.contributes.commands.map((command) => command.command);
  for (const command of [
    'qoderBridge.setPat',
    'qoderBridge.clearPat',
    'qoderBridge.refreshModels',
    'qoderBridge.showUsage',
    'qoderBridge.openControlCenter',
  ]) {
    assert.ok(commands.includes(command), `missing command ${command}`);
  }
  const properties = manifest.contributes.configuration.properties;
  for (const key of [
    'qoderBridge.cliPath',
    'qoderBridge.modelOverrides',
    'qoderBridge.includePartialMessages',
    'qoderBridge.nativeToolLoop',
    'qoderBridge.nativeToolResultTimeoutMs',
    'qoderBridge.sdkIdleTimeoutMs',
    'qoderBridge.debugLogging',
    'qoderBridge.maxNativeTools',
    'qoderBridge.maxInlineReferenceChars',
  ]) {
    assert.ok(properties[key], `missing configuration ${key}`);
  }
  assert.equal(properties['qoderBridge.maxTurns'], undefined);
  assert.equal(properties['qoderBridge.showActivity'], undefined);
  for (const script of ['compile', 'check', 'bundle', 'test', 'validate', 'smoke', 'package']) {
    assert.ok(manifest.scripts[script], `missing script ${script}`);
  }
});

test('lockfile and sources no longer reference the Qoder Agent SDK or zod', () => {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const packages = Object.keys(lock.packages ?? {});
  assert.equal(packages.some((name) => name.includes('@qoder-ai/qoder-agent-sdk')), false);
  assert.equal(packages.some((name) => /(^|\/)zod$/.test(name)), false);
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.dependencies, undefined);
});

test('esbuild bundles the extension into a small single-file CJS artifact without sourcemaps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qoder-bundle-test-'));
  const outfile = join(dir, 'extension.js');
  try {
    await bundleExtension({ outfile, minify: true, logLevel: 'silent' });
    assert.ok(existsSync(outfile));
    const size = statSync(outfile).size;
    assert.ok(size > 0 && size < 1024 * 1024, `unexpected bundle size ${size}`);
    const bundle = readFileSync(outfile, 'utf8');
    assert.match(bundle, /require\(["']vscode["']\)/);
    assert.doesNotMatch(bundle, /qoder-agent-sdk/);
    assert.equal(existsSync(`${outfile}.map`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
