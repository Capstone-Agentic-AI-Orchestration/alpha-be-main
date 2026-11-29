import { describe, expect, it } from 'vitest';
import { assigneeChangeRefusal, buildAssignmentRefusal, isAssignedTo } from './taskAssignment.js';

const dev = { login: 'Lloyd1020', role: 'dev' as const };
const pm = { login: 'lead', role: 'pm' as const };

describe('task assignment', () => {
  it('never treats an unassigned task as anyone\'s, and ignores case', () => {
    expect(isAssignedTo({ assignedHuman: undefined }, 'Lloyd1020')).toBe(false);
    expect(isAssignedTo({ assignedHuman: '' }, '')).toBe(false);
    expect(isAssignedTo({ assignedHuman: 'lloyd1020' }, 'Lloyd1020')).toBe(true);
  });

  it('lets only the assignee build a task', () => {
    expect(buildAssignmentRefusal({ assignedHuman: 'lloyd1020', identifier: 'RES-1' }, 'Lloyd1020')).toBeNull();
    expect(buildAssignmentRefusal({ assignedHuman: undefined, identifier: 'RES-1' }, 'Lloyd1020')).toContain('not assigned to anyone');
    expect(buildAssignmentRefusal({ assignedHuman: 'ana', identifier: 'RES-1' }, 'Lloyd1020')).toContain('assigned to ana');
  });

  it('lets project managers and admins assign anyone', () => {
    expect(assigneeChangeRefusal(pm, 'ana', 'ben')).toBeNull();
    expect(assigneeChangeRefusal({ login: 'root', role: 'admin' }, 'ana', '')).toBeNull();
  });

  it('lets a developer take an unassigned task or release their own, and nothing else', () => {
    expect(assigneeChangeRefusal(dev, undefined, 'lloyd1020')).toBeNull();
    expect(assigneeChangeRefusal(dev, 'Lloyd1020', '')).toBeNull();
    expect(assigneeChangeRefusal(dev, 'ana', 'ana')).toBeNull();
    expect(assigneeChangeRefusal(dev, 'ana', 'Lloyd1020')).toContain('Ask a project manager');
    expect(assigneeChangeRefusal(dev, 'ana', '')).toContain('Only a project manager');
    expect(assigneeChangeRefusal(dev, undefined, 'ana')).toContain('someone else');
    expect(assigneeChangeRefusal({ login: 'c', role: 'client' }, undefined, 'c')).toContain('Clients');
    expect(assigneeChangeRefusal(dev, undefined, 42)).toContain('login');
  });
});
