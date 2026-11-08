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
