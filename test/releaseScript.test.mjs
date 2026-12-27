import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scriptPath = fileURLToPath(new URL('../.github/scripts/publish-release.sh', import.meta.url));
const vsixName = 'qoder-vscode-bridge-0.1.1.vsix';
const vsixContent = 'fake-vsix-binary';

function runRelease(mode) {
  const directory = mkdtempSync(join(tmpdir(), 'qoder-release-test-'));
  const logPath = join(directory, 'gh.log');
  const ghPath = join(directory, 'gh');
  writeFileSync(join(directory, vsixName), vsixContent);
  writeFileSync(
    ghPath,
    '#!/usr/bin/env sh\n' +
      'printf "%s\\n" "$*" >> "$GH_LOG"\n' +
      'if [ "$1" = release ] && [ "$2" = view ] && [ "$GH_FAKE_MODE" = missing ]; then exit 1; fi\n',
  );
  chmodSync(ghPath, 0o755);

  try {
    execFileSync('bash', [scriptPath, vsixName], {
      cwd: directory,
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        GH_FAKE_MODE: mode,
        GH_LOG: logPath,
        GITHUB_REF_NAME: 'v0.1.1',
      },
      stdio: 'pipe',
    });
    return {
      commands: readFileSync(logPath, 'utf8').trim().split('\n'),
      checksum: readFileSync(join(directory, 'SHA256SUMS'), 'utf8'),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('updates an existing release asset instead of recreating the release', () => {
  const { commands } = runRelease('existing');
  assert.deepEqual(commands, [
    'release view v0.1.1',
    `release upload v0.1.1 ${vsixName} SHA256SUMS --clobber`,
  ]);
});

test('creates a release when the tag has no release yet', () => {
  const { commands } = runRelease('missing');
  assert.deepEqual(commands, [
    'release view v0.1.1',
    `release create v0.1.1 ${vsixName} SHA256SUMS --verify-tag --title v0.1.1 --generate-notes`,
  ]);
});

test('generates SHA256SUMS alongside the VSIX before publishing', () => {
  const { checksum } = runRelease('existing');
  const expected = createHash('sha256').update(vsixContent).digest('hex');
  assert.equal(checksum, `${expected}  ${vsixName}\n`);
});
