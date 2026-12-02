import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { apiContractIssues, apiContractSchema, renderApiContract } from './orchestrationApiContract.js';
import { writeSharedApiContract } from './orchestrationRunnerAdapter.js';

const contract = apiContractSchema.parse({
  models: [{ name: 'Room', fields: [{ name: 'id', type: 'string' }, { name: 'nightlyRate', type: 'number' }, { name: 'notes', type: 'string', optional: true }] }],
  endpoints: [
    { name: 'listRooms', method: 'GET', path: '/api/rooms', request: [{ name: 'checkIn', type: 'string' }], response: [{ name: 'rooms', type: 'Room[]' }] },
    { name: 'createBooking', method: 'POST', path: '/api/bookings', request: [{ name: 'roomId', type: 'string' }], response: [] }
  ],
  files: [{ repository: 'acme/web', path: 'src/api/contract.ts' }, { repository: 'acme/api', path: 'src/contract.ts' }]
});
const tasks = [
  { id: 'web', kind: 'frontend', required: true, repository: 'acme/web', scope: { includePaths: ['src/**'], excludePaths: [] } },
  { id: 'api', kind: 'backend', required: true, repository: 'acme/api', scope: { includePaths: ['src/**'], excludePaths: [] } },
  { id: 'web-review', kind: 'review', required: true, repository: 'acme/web', scope: { includePaths: [], excludePaths: [] } }
];

describe('the shared API contract', () => {
  let directory = '';
  afterEach(() => { if (directory) fs.rmSync(directory, { recursive: true, force: true }); directory = ''; });

  it('renders one strict-mode TypeScript file both sides can import', () => {
    const source = renderApiContract(contract);
    expect(source).toContain('export interface Room {\n  id: string;\n  nightlyRate: number;\n  notes?: string;\n}');
    expect(source).toContain('export interface ListRoomsResponse {\n  rooms: Room[];\n}');
    expect(source).toContain('export type CreateBookingResponse = Record<string, never>;');
    expect(source).toContain("  listRooms: { method: 'GET', path: '/api/rooms' },");
    expect(renderApiContract(contract)).toBe(source);

    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-contract-'));
    const file = path.join(directory, 'contract.ts');
    fs.writeFileSync(file, source);
    const program = ts.createProgram([file], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, types: [], skipLibCheck: true });
    expect(ts.getPreEmitDiagnostics(program).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))).toEqual([]);
  });

  it('asks the planner to fix unknown types, repeated routes and a file no task may write', () => {
    expect(apiContractIssues(contract, tasks, 'acme/web')).toEqual([]);
    const broken = apiContractSchema.parse({ ...contract,
      endpoints: [...contract.endpoints, { name: 'listRoomsAgain', method: 'GET', path: '/api/rooms', response: [{ name: 'guest', type: 'Guest' }] }],
      files: [{ repository: 'acme/web', path: 'contract/api.ts' }] });
    expect(apiContractIssues(broken, tasks, 'acme/web')).toEqual([
      'apiContract defines GET /api/rooms twice.',
      'apiContract field guest uses Guest, which is not one of its models.',
      'apiContract file contract/api.ts in acme/web is not inside the scope of a required implementation task in that repository.'
    ]);
  });

  it('writes the file into the working copy of a task that owns it, and leaves reviews alone', () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-contract-write-'));
    const snapshot = { run: { repository: 'acme/web', plan: { apiContract: contract } }, tasks } as any;
    writeSharedApiContract(snapshot, 'web-review', directory);
    expect(fs.existsSync(path.join(directory, 'src', 'api', 'contract.ts'))).toBe(false);
    writeSharedApiContract(snapshot, 'web', directory);
    expect(fs.readFileSync(path.join(directory, 'src', 'api', 'contract.ts'), 'utf8')).toBe(renderApiContract(contract));
  });
});

