export function availabilityPercent(samples: ReadonlyArray<{ ok: boolean }>): number | null {
  if (!samples.length) return null;
  return availabilityPercentFromCounts(samples.filter(sample => sample.ok).length, samples.length);
}

export function availabilityPercentFromCounts(successCount: number, sampleCount: number): number | null {
  if (!sampleCount || sampleCount < 0 || successCount < 0 || successCount > sampleCount) return null;
  return Math.round(successCount * 100_000 / sampleCount) / 1_000;
}

/** Recent samples are supplied newest first, as returned by the monitor query. */
export function incidentTransition(
  samplesNewestFirst: ReadonlyArray<{ ok: boolean }>,
  hasOpenIncident: boolean
): 'open' | 'resolve' | null {
  if (samplesNewestFirst.length < 2) return null;
  const latestTwo = samplesNewestFirst.slice(0, 2);
  if (!hasOpenIncident && latestTwo.every(sample => !sample.ok)) return 'open';
  if (hasOpenIncident && latestTwo.every(sample => sample.ok)) return 'resolve';
  return null;
}

export function isDeploymentInImportWindow(value: string | number | Date, now = Date.now(), windowMs = 30 * 24 * 60 * 60 * 1_000): boolean {
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) && timestamp <= now && timestamp >= now - windowMs;
}

/** How often each environment is checked: live sites every minute, UAT client previews every 5 minutes. */
export const PROBE_EVERY_MS: Record<'production' | 'staging', number> = { production: 60_000, staging: 5 * 60_000 };
/** The monitor ticks about once a minute; a check due a few seconds early still runs on this tick rather than a minute late. */
const TICK_TOLERANCE_MS = 30_000;

/** Whether a target is due for a health check on this tick, from when it was last checked. */
export function isProbeDue(environment: 'production' | 'staging', lastCheckedAt: string | Date | null, now = Date.now()): boolean {
  if (environment === 'production' || lastCheckedAt === null) return true;
  const last = new Date(lastCheckedAt).getTime();
  return !Number.isFinite(last) || now - last >= PROBE_EVERY_MS[environment] - TICK_TOLERANCE_MS;
}

/**
 * The projects the Operations monitor discovers hosting for: every project with
 * a GitHub repository. A project's own `status` is not a reliable signal — the
 * client stage track (POC → Development → Completed) moved on without it, so
 * hosted projects still read 'planned' — and a completed project's live service
 * still has availability to measure. Repositories that are not hosted are
 * skipped by the hosting status check itself.
 */
export function monitoredProjects<T extends { resources?: ReadonlyArray<{ type: string }> | null }>(projects: readonly T[]): T[] {
  return projects.filter(project => (project.resources ?? []).some(resource => resource.type === 'github_repo'));
}
