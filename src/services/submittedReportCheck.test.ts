import { describe, expect, it, vi } from 'vitest';
import { hasSubmittedReport } from './runnerService.js';

const reports = vi.hoisted(() => new Map<string, string>());
vi.mock('./taskReportFile.js', () => ({
  submittedReportPath: (runId: string) => `/runs/${runId}/task-report.json`,
  readSubmittedReport: (runId: string) => reports.get(runId)
}));

describe('handed-in work survives a provider failure', () => {
  it('counts a saved task report as handed-in work', () => {
    reports.set('run-handed-in', JSON.stringify({ summary: 'Built the room list', changedFiles: ['apps/web/src/App.tsx'] }));
    expect(hasSubmittedReport('run-handed-in')).toBe(true);
  });

  it('does not count a missing, empty or unreadable report', () => {
    reports.set('run-empty', '   ');
    reports.set('run-broken', '{"summary": "half');
    reports.set('run-list', '[]');
    expect(hasSubmittedReport('run-none')).toBe(false);
    expect(hasSubmittedReport('run-empty')).toBe(false);
    expect(hasSubmittedReport('run-broken')).toBe(false);
    expect(hasSubmittedReport('run-list')).toBe(false);
  });
});
