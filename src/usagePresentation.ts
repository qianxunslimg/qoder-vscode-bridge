export interface UsageBucketSnapshot {
  readonly used?: number;
  readonly total?: number;
  readonly remaining?: number;
  readonly percentage?: number;
  readonly unit: string;
}

export interface UsageSnapshot {
  readonly plan: string;
  readonly source: 'organization' | 'personal' | 'none';
  readonly expiresAt?: number;
  readonly primary?: UsageBucketSnapshot;
  readonly personal?: UsageBucketSnapshot;
  readonly organization?: UsageBucketSnapshot;
  readonly sessionCredits?: number;
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function timestampMillis(value: unknown): number | undefined {
  const timestamp = finite(value);
  if (timestamp === undefined || timestamp <= 0) {
    return undefined;
  }
  return timestamp < 1_000_000_000_000 ? timestamp * 1_000 : timestamp;
}

function percentage(
  value: unknown,
  used: number | undefined,
  total: number | undefined,
): number | undefined {
  if (used !== undefined && total !== undefined && total > 0) {
    return Math.max(0, Math.min(100, (used / total) * 100));
  }
  const explicit = finite(value);
  return explicit === undefined ? undefined : Math.max(0, Math.min(100, explicit));
}

function bucket(value: unknown, totalOverride?: unknown): UsageBucketSnapshot | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const total = finite(totalOverride ?? value.total ?? value.cap);
  const remaining = finite(value.remaining);
  const used = finite(
    value.used
    ?? (total !== undefined && remaining !== undefined ? total - remaining : undefined),
  );
  const explicitPercentage = finite(value.percentage);
  const normalizedUnit = stringValue(value.unit) ?? 'credits';
  if (
    used === undefined
    && total === undefined
    && remaining === undefined
    && explicitPercentage === undefined
  ) {
    return undefined;
  }
  return {
    used,
    total,
    remaining,
    percentage: percentage(explicitPercentage, used, total),
    unit: normalizedUnit,
  };
}

export function usageSnapshotFromInfo(info: unknown): UsageSnapshot | undefined {
  if (!isRecord(info)) {
    return undefined;
  }
  const root = isRecord(info.usage) ? info.usage : info;
  const session = isRecord(info.session) ? info.session : (isRecord(root.session) ? root.session : undefined);

  const personal = bucket(root.userQuota);
  const organization = bucket(root.orgResourcePackage, isRecord(root.orgResourcePackage) ? root.orgResourcePackage.cap : undefined);
  let fallbackPrimary: UsageBucketSnapshot | undefined;
  if (!personal && !organization) {
    const explicitPercentage = finite(root.totalUsagePercentage);
    if (explicitPercentage !== undefined) {
      fallbackPrimary = {
        percentage: Math.max(0, Math.min(100, explicitPercentage)),
        unit: 'credits',
      };
    }
  }

  const primaryCandidate = personal ?? organization ?? fallbackPrimary;
  if (!primaryCandidate) {
    return undefined;
  }

  const userType = stringValue(root.userType);
  const enterprise = userType?.toLowerCase().includes('enterprise') === true;
  const hasOrganizationTotal = (organization?.total ?? 0) > 0;
  const hasPersonalTotal = (personal?.total ?? 0) > 0;
  const useOrganization = Boolean(
    organization && (enterprise || (hasOrganizationTotal && !hasPersonalTotal)),
  );
  const primary = useOrganization ? organization : (personal ?? organization ?? fallbackPrimary);

  return {
    plan: userType ?? stringValue(root.usageType) ?? 'unknown',
    source: primary === organization && organization
      ? 'organization'
      : primary === personal && personal
        ? 'personal'
        : 'none',
    expiresAt: timestampMillis(root.expiresAt),
    primary,
    personal,
    organization,
    sessionCredits: finite(session?.total_credits),
  };
}
