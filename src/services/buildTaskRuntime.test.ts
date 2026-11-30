import { describe, expect, it } from 'vitest';
import { buildTaskRuntimeProblem } from './buildTaskRuntime.js';
import { plannableAgents } from './planningAgents.js';

describe('runtimes that can carry a build task (Bug 6)', () => {
  it('keeps Antigravity agents out of build tasks, with the fix in the message', () => {
    expect(buildTaskRuntimeProblem('Antigravity')).toMatch(/another runtime/);
    expect(buildTaskRuntimeProblem('Google Gemini')).toBeDefined();
    for (const provider of ['OpenAI', 'Anthropic', 'OpenCode', undefined]) expect(buildTaskRuntimeProblem(provider)).toBeUndefined();
  });

  it('tells the planner an Antigravity agent is not ready for a task', () => {
    const agent = (id: string) => ({ id, description: '', templateKey: null }) as any;
    const persona = (modelProvider: string) => ({ role: 'Frontend Agent', name: 'Frontend', modelProvider }) as any;
    expect(plannableAgents([{ agent: agent('fe-agy'), persona: persona('Antigravity') }, { agent: agent('fe-codex'), persona: persona('OpenAI') }])
      .map(item => [item.id, item.ready])).toEqual([['fe-agy', false], ['fe-codex', true]]);
  });
});

