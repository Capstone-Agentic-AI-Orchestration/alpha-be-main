import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isImplementationTask } from './agentRoleContracts.js';
import { scopeAllowsPath } from '../utils/pathScope.js';
import { canonicalRepository } from '../utils/repositoryName.js';
import type { OrchestrationSnapshot } from './orchestrationStateMachine.js';

/**
 * The API a frontend and a backend in separate repositories build to at the same time.
 *
 * The planner returns it as data; Alpha renders one TypeScript file from it and writes the same
 * file into each repository before its implementation task runs. Both sides import their request
 * and response types from that file, so a mismatch fails the task's own typecheck instead of
 * surfacing at review, and acceptance refuses a task that changed or dropped the file.
 */
const fieldName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 'Field names are identifiers such as checkIn.');
const fieldType = z.string().regex(/^(string|number|boolean|[A-Z][A-Za-z0-9]{0,63})(\[\])?$/,
  'A field type is string, number, boolean or a model name, optionally followed by [].');
const field = z.object({ name: fieldName, type: fieldType, optional: z.boolean().default(false) }).strict();

export const apiContractSchema = z.object({
  /** Shared shapes, such as Room, that fields refer to by name. */
  models: z.array(z.object({
    name: z.string().regex(/^[A-Z][A-Za-z0-9]{0,63}$/, 'Model names are PascalCase, such as Room.'),
    fields: z.array(field).min(1).max(40)
  }).strict()).max(20).default([]),
  endpoints: z.array(z.object({
    /** camelCase, such as listRooms: the generated types are ListRoomsRequest and ListRoomsResponse. */
    name: z.string().regex(/^[a-z][A-Za-z0-9]{0,63}$/, 'Endpoint names are camelCase, such as listRooms.'),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: z.string().regex(/^\/[A-Za-z0-9_\-/.:{}]{0,199}$/, 'Paths start with / and use letters, digits, -, _, ., :, {} and /.'),
    request: z.array(field).max(40).default([]),
    response: z.array(field).max(40).default([])
  }).strict()).min(1).max(20),
  /** Where the generated file goes in each repository: a .ts path inside that repository's implementation task scope. */
  files: z.array(z.object({
    repository: z.string().trim().min(1).max(200),
    path: z.string().regex(/^(?!\/)(?!.*\.\.)[A-Za-z0-9_\-/.]{1,200}\.ts$/, 'The contract file is a relative .ts path such as src/api/contract.ts.')
  }).strict()).min(1).max(4)
}).strict();

export type ApiContract = z.infer<typeof apiContractSchema>;

interface ContractTask {
  id: string;
  kind: string;
  required: boolean;
  repository?: string;
  scope: { includePaths: readonly string[]; excludePaths: readonly string[] };
}

/** The contract file a task must carry, when its repository has one and its scope covers it. */
export function contractFileForTask(contract: ApiContract | undefined, task: ContractTask, runRepository: string | undefined): string | undefined {
  if (!contract || !isImplementationTask(task.kind)) return undefined;
  const repository = task.repository ?? runRepository;
  // A one-repository plan may leave repository off its tasks: they work in the only repository.
  const onlyFile = contract.files.length === 1 ? contract.files[0] : undefined;
  const file = repository
    ? contract.files.find(item => canonicalRepository(item.repository) === canonicalRepository(repository))
    : onlyFile;
  return file && scopeAllowsPath(task.scope, file.path) ? file.path : undefined;
}

/** Problems the planner must fix before the plan can start. */
export function apiContractIssues(contract: ApiContract, tasks: readonly ContractTask[], runRepository: string | undefined): string[] {
  const issues: string[] = [];
  const models = new Set(contract.models.map(model => model.name));
  const duplicate = (names: string[]) => names.find((name, index) => names.indexOf(name) !== index);
  const repeatedModel = duplicate(contract.models.map(model => model.name));
  if (repeatedModel) issues.push(`apiContract model ${repeatedModel} is defined twice.`);
  const repeatedEndpoint = duplicate(contract.endpoints.map(endpoint => endpoint.name));
  if (repeatedEndpoint) issues.push(`apiContract endpoint ${repeatedEndpoint} is defined twice.`);
  const repeatedRoute = duplicate(contract.endpoints.map(endpoint => `${endpoint.method} ${endpoint.path}`));
  if (repeatedRoute) issues.push(`apiContract defines ${repeatedRoute} twice.`);
  const fields = [...contract.models.flatMap(model => model.fields), ...contract.endpoints.flatMap(endpoint => [...endpoint.request, ...endpoint.response])];
  for (const item of fields) {
    const base = item.type.replace(/\[\]$/, '');
    if (!['string', 'number', 'boolean'].includes(base) && !models.has(base)) {
      issues.push(`apiContract field ${item.name} uses ${base}, which is not one of its models.`);
    }
  }
  const repeatedFile = duplicate(contract.files.map(file => canonicalRepository(file.repository)));
  if (repeatedFile) issues.push(`apiContract names two files for ${repeatedFile}; give each repository one.`);
  for (const file of contract.files) {
    const owners = tasks.filter(task => task.required && contractFileForTask({ ...contract, files: [file] }, task, runRepository) === file.path);
    if (!owners.length) {
      issues.push(`apiContract file ${file.path} in ${file.repository} is not inside the scope of a required implementation task in that repository.`);
    }
  }
  return issues;
}

const pascal = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

function shape(name: string, fields: ApiContract['models'][number]['fields']): string {
  if (!fields.length) return `export type ${name} = Record<string, never>;`;
  return [`export interface ${name} {`, ...fields.map(item => `  ${item.name}${item.optional ? '?' : ''}: ${item.type};`), '}'].join('\n');
}

/** The generated file, byte for byte the same in every repository. */
export function renderApiContract(contract: ApiContract): string {
  const blocks = [
    '// Generated by Alpha from the approved build plan. Do not edit, move or delete this file:',
    '// the frontend and the backend both build to it, and Alpha refuses work that changes it.',
    '',
    ...contract.models.flatMap(model => [shape(model.name, model.fields), '']),
    ...contract.endpoints.flatMap(endpoint => [
      `/** ${endpoint.method} ${endpoint.path} */`,
      shape(`${pascal(endpoint.name)}Request`, endpoint.request),
      shape(`${pascal(endpoint.name)}Response`, endpoint.response),
      ''
    ]),
    'export const apiContract = {',
    ...contract.endpoints.map(endpoint => `  ${endpoint.name}: { method: '${endpoint.method}', path: '${endpoint.path}' },`),
    '} as const;',
    ''
  ];
  return blocks.join('\n');
}

/** Compare file text across line-ending conversions. */
export function sameContractText(left: string, right: string): boolean {
  const normalize = (value: string) => value.replace(/\r\n/g, '\n').trimEnd();
  return normalize(left) === normalize(right);
}

/**
 * Put the generated API contract into the working copy after the runner has checked it is clean, just before a task that owns it starts, so the
 * specialist builds to the same file the other repository has. Written only when it is missing or
 * differs; once a task commits it, later tasks find it unchanged.
 */
export function writeSharedApiContract(snapshot: OrchestrationSnapshot, taskId: string, workingDir: string): void {
  const contract = snapshot.run.plan?.apiContract;
  if (!contract) return;
  const task = snapshot.tasks?.find(item => item.id === taskId);
  const relative = task && contractFileForTask(contract, task, snapshot.run.repository);
  if (!relative) return;
  const target = path.resolve(workingDir, relative);
  if (!target.startsWith(path.resolve(workingDir) + path.sep)) throw new Error('The API contract path leaves the task working copy.');
  const content = renderApiContract(contract);
  if (fs.existsSync(target) && sameContractText(fs.readFileSync(target, 'utf8'), content)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}
