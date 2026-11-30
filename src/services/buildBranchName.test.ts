import { describe, expect, it } from 'vitest';
import { orchestrationBranchName } from './projectBuildOrchestrator.js';

describe('build branch names (item 6)', () => {
  it('says what the build is for and stays unique and Git-safe', () => {
    const name = orchestrationBranchName('orchestration-6f1c2a3b-0d4e-4f5a-9b8c-7d6e5f4a3b2c', 'HOT-12 Add guest login page!');
    expect(name).toBe('alpha/hot-12-add-guest-login-page-5f4a3b2c');
    expect(orchestrationBranchName('orchestration-6f1c2a3b-0d4e-4f5a-9b8c-7d6e5f4a3b2c')).toBe('alpha/build-5f4a3b2c');
    const long = orchestrationBranchName('orchestration-aaaa', 'x'.repeat(300));
    expect(long.length).toBeLessThanOrEqual(70);
    expect(long).toMatch(/^alpha\/[a-z0-9-]+-[a-z0-9]+$/);
  });
});

