import assert from 'node:assert/strict';
import test from 'node:test';

import '../scripts/vscode-mock-require.cjs';
const { TokenStore } = await import('../out/tokenStore.js');

test('notifies only for changes to the Qoder PAT', () => {
  let onChange, calls = 0, disposed = false;
  const store = new TokenStore({
    onDidChange(listener) { onChange = listener; return { dispose() { disposed = true; } }; },
  });
  const subscription = store.onDidChange(() => calls++);
  onChange({ key: 'another-extension.secret' });
  onChange({ key: 'qoderBridge.personalAccessToken' });
  assert.equal(calls, 1);
  subscription.dispose();
  assert.equal(disposed, true);
});

test('trims PAT values and clears whitespace-only input', async () => {
  let stored;
  let deleted = false;
  const store = new TokenStore({
    async get() { return stored; },
    async store(_key, value) { stored = value; },
    async delete() { stored = undefined; deleted = true; },
  });

  await store.set('  token-a  ');
  assert.equal(stored, 'token-a');
  assert.equal(await store.get(), 'token-a');

  await store.set('   ');
  assert.equal(stored, undefined);
  assert.equal(deleted, true);
  assert.equal(await store.get(), undefined);
});

test('falls back to the environment PAT only when SecretStorage has none', async () => {
  const previous = process.env.QODER_PERSONAL_ACCESS_TOKEN;
  process.env.QODER_PERSONAL_ACCESS_TOKEN = '  env-token  ';
  try {
    let stored;
    const store = new TokenStore({ async get() { return stored; } });
    assert.equal(await store.get(), 'env-token');

    stored = '  secret-token  ';
    assert.equal(await store.get(), 'secret-token');

    stored = '   ';
    assert.equal(await store.get(), 'env-token');

    delete process.env.QODER_PERSONAL_ACCESS_TOKEN;
    assert.equal(await store.get(), undefined);
  } finally {
    if (previous === undefined) {
      delete process.env.QODER_PERSONAL_ACCESS_TOKEN;
    } else {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = previous;
    }
  }
});
