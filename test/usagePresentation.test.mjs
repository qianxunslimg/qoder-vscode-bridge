import assert from 'node:assert/strict';
import test from 'node:test';

import { usageSnapshotFromInfo } from '../out/usagePresentation.js';

test('parses real qodercli enterprise usage payloads', () => {
  const snapshot = usageSnapshotFromInfo({
    usage: {
      userType: 'enterprise',
      expiresAt: 1_893_456_000,
      totalUsagePercentage: 15.02,
      orgResourcePackage: {
        used: 1502,
        cap: 10000,
        remaining: 8498,
        percentage: 15.02,
        unit: 'credits',
      },
    },
    session: { total_credits: 12.5, model_usage: {} },
  });
  assert.ok(snapshot);
  assert.equal(snapshot.plan, 'enterprise');
  assert.equal(snapshot.source, 'organization');
  assert.equal(snapshot.expiresAt, 1_893_456_000_000);
  assert.equal(snapshot.sessionCredits, 12.5);
  assert.deepEqual(snapshot.primary, {
    used: 1502,
    total: 10000,
    remaining: 8498,
    percentage: 15.02,
    unit: 'credits',
  });
  assert.deepEqual(snapshot.organization, snapshot.primary);
});

test('prefers the organization bucket for enterprise and personal otherwise', () => {
  const enterprise = usageSnapshotFromInfo({
    userType: 'enterprise',
    userQuota: { used: 1, total: 10, remaining: 9 },
    orgResourcePackage: { used: 5, cap: 100, remaining: 95 },
  });
  assert.equal(enterprise?.source, 'organization');
  assert.equal(enterprise?.primary?.total, 100);
  assert.equal(enterprise?.personal?.total, 10);

  const personal = usageSnapshotFromInfo({
    userType: 'personal',
    userQuota: { used: 1, total: 10, remaining: 9 },
    orgResourcePackage: { used: 5, cap: 100, remaining: 95 },
  });
  assert.equal(personal?.source, 'personal');
  assert.equal(personal?.primary?.total, 10);
  assert.deepEqual(personal?.organization, {
    used: 5,
    total: 100,
    remaining: 95,
    percentage: 5,
    unit: 'credits',
  });
});

test('derives missing bucket fields and falls back to totalUsagePercentage', () => {
  const derived = usageSnapshotFromInfo({
    userType: 'personal',
    orgResourcePackage: { cap: 200, remaining: 50, percentage: 75, unit: 'tokens' },
    expiresAt: 1_700_000_000_000,
  });
  assert.equal(derived?.primary?.used, 150);
  assert.equal(derived?.primary?.percentage, 75);
  assert.equal(derived?.primary?.unit, 'tokens');
  assert.equal(derived?.expiresAt, 1_700_000_000_000);

  const percentOnly = usageSnapshotFromInfo({
    usage: { userType: 'enterprise', totalUsagePercentage: 42.6 },
  });
  assert.equal(percentOnly?.source, 'none');
  assert.equal(percentOnly?.plan, 'enterprise');
  assert.deepEqual(percentOnly?.primary, { percentage: 42.6, unit: 'credits' });

  const direct = usageSnapshotFromInfo({
    userType: 'enterprise',
    expiresAt: 1_700_000_000,
    orgResourcePackage: { used: 1, cap: 2, remaining: 1 },
  });
  assert.equal(direct?.source, 'organization');
  assert.equal(direct?.expiresAt, 1_700_000_000_000);
  assert.equal(direct?.sessionCredits, undefined);
});

test('returns undefined for malformed or empty usage payloads', () => {
  assert.equal(usageSnapshotFromInfo(undefined), undefined);
  assert.equal(usageSnapshotFromInfo(null), undefined);
  assert.equal(usageSnapshotFromInfo('usage'), undefined);
  assert.equal(usageSnapshotFromInfo([]), undefined);
  assert.equal(usageSnapshotFromInfo({}), undefined);
  assert.equal(usageSnapshotFromInfo({ usage: {} }), undefined);
  assert.equal(usageSnapshotFromInfo({ session: { total_credits: 3 } }), undefined);
  assert.equal(usageSnapshotFromInfo({
    orgResourcePackage: { used: 'many', cap: null },
  }), undefined);
});
