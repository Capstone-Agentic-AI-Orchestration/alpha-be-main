import fs from 'node:fs';
import path from 'node:path';

import { ALPHA_DIR, RUNS_DIR } from '../config/env.js';
import { mcpCredentialEnv } from './gitCredentialIsolation.js';
import { McpAccess } from './autonomyPolicy.js';
import { logError, logInfo } from '../utils/logger.js';
import { daemonApiUrl } from './daemonAddress.js';
import { mintRunGrant, revokeRunGrant, type RunGrant } from './runBridge.js';
import { BoardGrantRefused, mintBoardGrant, revokeBoardGrant, type BoardGrant } from './boardGrant.js';
import { reposForProject } from './githubIssueMapping.js';
import { hostingHintsFor } from './hosting/hostingService.js';
import { resourceApps, repoResource } from './monorepoApps.js';
import type { Project } from '../models/index.js';
import type { ProjectRoot as ProjectFolderRoot } from './projectFiles.js';
import type { TaskFileScope } from './taskFileAccess.js';
import { mcpSecretsFor, setMcpSecrets } from './mcpSecretStore.js';
import { isImplementationTask } from './agentRoleContracts.js';

/**
 * One MCP server as the CLIs expect it.
 *
 * Two transports, because the ecosystem uses both and neither covers the other:
 *
 *   - **stdio** — a command Alpha spawns as a child process. What every
 *     `npx`-launched server uses, and what the built-in GitHub server is.
 *   - **http / sse** — a URL the CLI connects to. What the hosted servers use
 *     (Context7, Supabase, Linear and the rest). Nothing is installed, nothing
 *     is spawned, and it cannot fail offline mid-run the way `npx -y` can.
 *
 * The shapes match `claude --mcp-config` exactly, so a definition can be copied
 * between Alpha and a hand-written config unchanged. Verified against the CLI:
 * `{"type":"http","url":"https://mcp.context7.com/mcp"}` reports
 * `{"name":"context7","status":"connected"}` and exposes its tools.
 */
export interface McpStdioServerSpec {
  /** Optional so a pre-existing stdio entry keeps working without one. */
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface McpHttpServerSpec {
  type: "http" | "sse";
  url: string;
  /** Sent on every request — an Authorization header, typically. */
  headers?: Record<string, string>;
}

export type McpServerSpec = McpStdioServerSpec | McpHttpServerSpec;

/** Narrow a spec to the transport it declares. */
export function isHttpSpec(spec: McpServerSpec): spec is McpHttpServerSpec {
  return spec.type === "http" || spec.type === "sse";
}

export interface McpCatalog {
  mcpServers: Record<string, McpServerSpec>;
  /** Servers kept in the catalog but switched off: no agent receives them. */
  disabled?: string[];
  /**
   * Servers whose action tools agents may call without a person to approve each one.
   * Codex declines a third-party write tool in an unattended turn and Antigravity declines
   * an untrusted server, so without this a server is read-only for those agents.
   */
  unattendedWrites?: string[];
  /**
   * Servers that also reach build orchestration: implementation tasks and the
   * planner. Review, validation, audit and delivery tasks never receive them.
   */
  buildAccess?: string[];
}

/** This computer's MCP catalog: every server in it reaches every agent the person runs here. */
export const MCP_CATALOG_PATH = path.join(ALPHA_DIR, 'mcp.json');

/**
 * The GitHub server Alpha ships.
 *
 * Resolved from this file's own location rather than the process working
 * directory: the daemon's cwd is wherever it was launched, but the server
 * always sits beside this module — `dist/mcp/` at runtime, `src/mcp/` under
 * tsx. `__dirname` holds in both because the backend compiles to CommonJS.
 */
function builtinServer(entry: string): McpServerSpec {
  const compiled = path.join(__dirname, '..', 'mcp', `${entry}.js`);

  // `npm start` runs from dist, where the compiled server sits beside this
  // file. Spawn it with the same node binary the daemon is using rather than
  // whatever `node` resolves to on PATH.
  if (fs.existsSync(compiled)) {
    /**
     * Under Electron, `process.execPath` is Alpha.exe — not node.
     *
     * The desktop shell runs this daemon inside the Electron main process, so
     * spawning execPath plainly would launch a second copy of the whole
     * application (which would then try to bind the daemon's port, fail, and show an
     * error dialog) instead of running a stdio MCP server.
     *
     * ELECTRON_RUN_AS_NODE is Electron's own switch for exactly this: it makes
     * the same binary behave as node. It also keeps the asar-aware `fs`, which
     * matters because in a packaged build `compiled` is a path *inside*
     * app.asar and a plain node process cannot read from an archive.
     *
     * Safe to pass as the child's whole environment if the CLI replaces rather
     * than merges: githubMcpServer reads no environment variables.
     */
    return process.versions.electron
      ? { command: process.execPath, args: [compiled], env: { ELECTRON_RUN_AS_NODE: '1' } }
      : { command: process.execPath, args: [compiled] };
  }

  // `npm run dev` runs from src through tsx, so the server has to be run the
  // same way. Prefer the tsx already installed here — `npx -y` would consult
  // the registry on every spawn, adding seconds to each turn and failing
  // outright offline.
  const source = path.join(__dirname, '..', 'mcp', `${entry}.ts`);
  const localTsx = path.join(
    __dirname,
    '..',
    '..',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
  );

  return fs.existsSync(localTsx)
    ? { command: localTsx, args: [source] }
    : { command: 'npx', args: ['-y', 'tsx', source] };
}

export const BUILTIN_SERVERS: Record<string, McpServerSpec> = {
  get 'alpha-github'() {
    return builtinServer('githubMcpServer');
  },
  /** Hosting status, logs and variables for the run's project repositories -- see hostingMcpServer. */
  get 'alpha-hosting'() {
    return builtinServer('hostingMcpServer');
  },
  /** Read-only, path-checked access to the selected project's repositories on this computer -- see projectFilesMcpServer. */
  get 'alpha-project-files'() {
    return builtinServer('projectFilesMcpServer');
  }
};

/**
 * Read this computer's catalog, if any.
 *
 * A malformed file is reported and treated as empty rather than thrown: a typo
 * in an optional config should cost the agent its extra tools, not the turn.
 * Entries using one of Alpha's reserved names are ignored, so a catalog entry
 * can never stand in for a built-in server.
 */
export function readCatalog(): Record<string, McpServerSpec> {
  try {
    if (!fs.existsSync(MCP_CATALOG_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(MCP_CATALOG_PATH, 'utf8')) as McpCatalog;
    return Object.fromEntries(Object.entries(parsed?.mcpServers ?? {}).filter(([name]) => !isReservedMcpName(name)));
  } catch (err: any) {
    logError(`Ignoring malformed ${MCP_CATALOG_PATH}: ${err?.message ?? err}`);
    return {};
  }
}

/** Built-ins plus this computer's catalog. Built-ins win: their names are reserved. */
export function availableServers(): Record<string, McpServerSpec> {
  return { ...readCatalog(), ...BUILTIN_SERVERS };
}

/**
 * Alpha's built-in servers an agent is still granted one by one.
 *
 * They are permissions rather than tools from the catalog: `alpha-github`
 * decides whether a run may push and open pull requests, `alpha-hosting`
 * whether it reaches the project's hosting. Everything else an agent runs with
 * comes from this computer's catalog, for every agent alike.
 */
export const BUILTIN_PERMISSION_SERVERS: readonly string[] = ['alpha-github', 'alpha-hosting'];

/** Names Alpha keeps for its own servers; the catalog cannot add or replace one. */
export function isReservedMcpName(name: string): boolean {
  return name.startsWith('alpha-');
}

/** An agent's stored grants, reduced to the built-in permissions they may still hold. */
export function agentPermissionServers(names: readonly string[] | undefined): string[] {
  return [...new Set((names ?? []).filter(name => BUILTIN_PERMISSION_SERVERS.includes(name)))];
}

export interface CatalogSettings {
  disabled: string[];
  unattendedWrites: string[];
  buildAccess: string[];
}

function readCatalogFile(): Partial<McpCatalog> & Record<string, unknown> {
  try {
    if (!fs.existsSync(MCP_CATALOG_PATH)) return {};
    return JSON.parse(fs.readFileSync(MCP_CATALOG_PATH, 'utf8')) ?? {};
  } catch {
    return {};
  }
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Per-server switches, kept beside `mcpServers` so the specs stay exactly what the CLIs read. */
export function readCatalogSettings(): CatalogSettings {
  const file = readCatalogFile();
  return {
    disabled: stringList(file.disabled),
    unattendedWrites: stringList(file.unattendedWrites),
    buildAccess: stringList(file.buildAccess)
  };
}

/** Turn one catalog server on or off, allow its action tools unattended, or let builds use it. False when it is not in the catalog. */
export function setCatalogServerSettings(name: string, changes: { enabled?: boolean; unattendedWrites?: boolean; buildAccess?: boolean }): boolean {
  if (!(name in readCatalog())) return false;
  const settings = readCatalogSettings();
  const toggle = (list: string[], on: boolean) => on ? [...new Set([...list, name])] : list.filter(item => item !== name);
  updateCatalogFile({
    ...(changes.enabled !== undefined ? { disabled: toggle(settings.disabled, !changes.enabled) } : {}),
    ...(changes.unattendedWrites !== undefined ? { unattendedWrites: toggle(settings.unattendedWrites, changes.unattendedWrites) } : {}),
    ...(changes.buildAccess !== undefined ? { buildAccess: toggle(settings.buildAccess, changes.buildAccess) } : {})
  });
  return true;
}

/**
 * The servers a standalone run receives: the agent's built-in permissions,
 * plus every enabled server in this computer's catalog. Names an agent still
 * stores from per-agent grants are ignored.
 */
export function effectiveMcpServers(
  agentGrants: readonly string[] | undefined,
  catalog: Record<string, McpServerSpec> = readCatalog(),
  settings: CatalogSettings = readCatalogSettings()
): string[] {
  const disabled = new Set(settings.disabled);
  return [...new Set([...agentPermissionServers(agentGrants), ...Object.keys(catalog).filter(name => !disabled.has(name))])];
}

/**
 * This computer's servers that build orchestration may use: enabled and
 * switched to "Use in builds". Callers add them only to implementation tasks
 * and planner turns, after Alpha's own task tools.
 */
export function buildMcpServers(
  catalog: Record<string, McpServerSpec> = readCatalog(),
  settings: CatalogSettings = readCatalogSettings()
): string[] {
  const disabled = new Set(settings.disabled);
  return Object.keys(catalog).filter(name => settings.buildAccess.includes(name) && !disabled.has(name));
}

/**
 * The servers one build task receives: Alpha's task tools, GitHub for the
 * tasks that report on a branch, and — for implementation tasks only — this
 * computer's servers switched to "Use in builds". Review, validation, audit and
 * delivery stay independent of outside tools.
 */
export function taskMcpServers(
  kind: string,
  catalog: Record<string, McpServerSpec> = readCatalog(),
  settings: CatalogSettings = readCatalogSettings()
): string[] {
  return [
    'alpha-task-files',
    ...(['audit', 'review', 'delivery'].includes(kind) ? ['alpha-github'] : []),
    ...(isImplementationTask(kind) ? buildMcpServers(catalog, settings) : [])
  ];
}

/** TOML for one value in a `-c key=value` override: strings and arrays, JSON-quoted (a TOML basic string). */
function toml(value: string | string[] | Record<string, string>): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => JSON.stringify(v)).join(', ')}]`;
  return `{ ${Object.entries(value).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')} }`;
}

/**
 * The `-c` overrides that give a Codex turn this run's MCP servers.
 *
 * Each stdio server is started through `launchFromConfig`, which reads the
 * run's `mcp.json` -- so the only things on Codex's command line are the
 * launcher, the config path and the server name, never a server's
 * environment and the credentials in it. HTTP servers are left out: their
 * headers carry tokens, and there is no way to pass one to Codex without
 * putting it in argv or its environment.
 */
/**
 * Servers whose every call Alpha already authorizes itself, so Codex need not ask. A headless
 * Codex turn has nobody to answer an approval prompt: a gated call is simply declined.
 * - alpha-task-files checks each path against the task's scope.
 * - alpha-board acts on a per-turn grant the daemon checks on every call: only a Manager turn the
 *   developer started may change cards, specialists may only comment on their own card, and
 *   archiving, cards assigned to someone else and bulk changes wait for the developer to confirm
 *   in Alpha. Gating it in Codex as well meant the Manager could not create a single card.
 */
const PREAPPROVED_SERVERS = new Set(['alpha-task-files', 'alpha-board']);

/**
 * Alpha's own servers that Antigravity may call without a prompt, which headless agy cannot show.
 * Each enforces its own read/write boundary (alpha-board through the daemon's per-turn grant), so
 * trusting them grants no more than Alpha already allows; third-party servers stay untrusted.
 */
const ANTIGRAVITY_TRUSTED_SERVERS = new Set(['alpha-github', 'alpha-project-files', 'alpha-task-files', 'alpha-board']);
export const antigravityTrustsServer = (name: string): boolean => ANTIGRAVITY_TRUSTED_SERVERS.has(name);

/**
 * Whether Codex may run a server's unmarked (write) tools without asking. Alpha's preapproved
 * servers check every call themselves; a catalog server only when the person allowed it in Settings.
 */
function codexApprovalMode(name: string, mcp: RunMcpConfig): 'approve' | 'writes' {
  if (PREAPPROVED_SERVERS.has(name) || mcp.unattendedWrites?.includes(name)) return 'approve';
  if (!isReservedMcpName(name)) {
    logInfo(`MCP server "${name}": Codex declines its action tools in this unattended turn; allow them in Settings to change that.`);
  }
  return 'writes';
}

export function codexMcpOverrides(mcp: RunMcpConfig): string[] {
  if (!mcp.configPath) return [];
  let servers: Record<string, McpServerSpec>;
  try {
    servers = JSON.parse(fs.readFileSync(mcp.configPath, 'utf8'))?.mcpServers ?? {};
  } catch (err: any) {
    logError(`Could not read ${mcp.configPath} for Codex: ${err?.message ?? err}`);
    return [];
  }
  const launcher = builtinServer('launchFromConfig');
  if (isHttpSpec(launcher)) return [];
  const args: string[] = [];
  for (const [name, spec] of Object.entries(servers)) {
    if (isHttpSpec(spec)) {
      logError(`MCP server "${name}" is an HTTP server; Codex agents cannot be given one without exposing its token — skipping.`);
      continue;
    }
    if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
    args.push('-c', `mcp_servers.${name}.command=${toml(launcher.command)}`);
    args.push('-c', `mcp_servers.${name}.args=${toml([...(launcher.args ?? []), mcp.configPath, name])}`);
    // Alpha MCP servers mark read tools explicitly. Let those reads run in
    // unattended Codex turns while leaving every unmarked/write tool gated,
    // unless the person allowed this server's action tools in Settings.
    args.push('-c', `mcp_servers.${name}.default_tools_approval_mode=${toml(codexApprovalMode(name, mcp))}`);
    // Only the reserved task server receives internal, already-approved path authority.
    // Native tools and arbitrary MCP servers keep their existing approval boundary.
    if (name === 'alpha-task-files') args.push('-c', `mcp_servers.${name}.required=true`, '-c', `mcp_servers.${name}.tool_timeout_sec=180`);
    if (launcher.env && Object.keys(launcher.env).length) args.push('-c', `mcp_servers.${name}.env=${toml(launcher.env)}`);
  }
  return args;
}

/** OpenCode's native local-MCP shape, backed by Alpha's run-scoped launcher. */
export function openCodeMcpConfig(mcp: RunMcpConfig): Record<string, unknown> {
  if (!mcp.configPath) return {};
  let servers: Record<string, McpServerSpec>;
  try {
    servers = JSON.parse(fs.readFileSync(mcp.configPath, 'utf8'))?.mcpServers ?? {};
  } catch (err: any) {
    logError(`Could not read ${mcp.configPath} for OpenCode: ${err?.message ?? err}`);
    return {};
  }
  const launcher = builtinServer('launchFromConfig');
  if (isHttpSpec(launcher)) return {};
  const configured: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(servers)) {
    if (isHttpSpec(spec)) {
      logError(`OpenCode MCP server "${name}" is remote; skipping to keep credentials out of process configuration.`);
      continue;
    }
    if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
    configured[name] = {
      type: 'local',
      command: [...(launcher.command ? [launcher.command] : []), ...(launcher.args ?? []), mcp.configPath, name],
      enabled: true,
      ...(launcher.env && Object.keys(launcher.env).length ? { environment: launcher.env } : {})
    };
  }
  return configured;
}

/** What a run's `alpha-hosting` tools may reach. */
export interface HostingRunScope {
  agentId: string | null;
  workspaceId: string | null;
  repos: RunGrant['repos'];
}

/** What a turn's `alpha-board` tools may do, and for whom; see boardGrant. */
export type BoardRunScope = Omit<BoardGrant, 'runId' | 'touched' | 'writes'>;

/** The scope for a run on `project`: its repositories, with what the project knows about each. */
export function hostingScopeFor(project: Project | null | undefined, agentId: string | null, workspaceId: string | null): HostingRunScope | undefined {
  if (!project) return undefined;
  const repos: RunGrant['repos'] = {};
  for (const repo of reposForProject(project)) {
    const apps = resourceApps(repoResource(project, repo));
    repos[repo.toLowerCase()] = {
      repo,
      ...hostingHintsFor(project, repo),
      ...(apps.length ? { apps: Object.fromEntries(apps.map(app => [app.id, app.stack])) } : {})
    };
  }
  return Object.keys(repos).length ? { agentId, workspaceId, repos } : undefined;
}

export interface RunMcpConfig {
  /** Path to pass to `--mcp-config`, or null when the agent has no servers. */
  configPath: string | null;
  /** Per-turn Gemini/Antigravity settings, isolated from the user's MCP config. */
  antigravitySettingsPath?: string;
  /**
   * A build task's own home for agy, holding this run's servers in .gemini/config/mcp_config.json:
   * the one place agy reads MCP servers from (it ignores GEMINI_CLI_SYSTEM_SETTINGS_PATH).
   */
  antigravityHome?: string;
  /** Names actually resolved, for the allowlist and for logging. */
  serverNames: string[];
  /** Catalog servers whose action tools the person allowed in unattended runs. */
  unattendedWrites?: string[];
}

/**
 * Write the MCP config for a single run.
 *
 * Per-run rather than pointing the CLI at the catalog itself: a build task, a
 * planner turn and a chat each get a different set (see effectiveMcpServers),
 * and Alpha's own servers carry a token scoped to this one run.
 *
 * Names the agent lists that resolve to nothing are skipped with a log rather
 * than failing the run — an agent referencing a server the user has since
 * deleted should lose that tool, not stop working.
 */
export function writeRunMcpConfig(
  runId: string,
  requested: string[] | undefined,
  /**
   * Values layered over the daemon's own environment when resolving `${VAR}`.
   *
   * The catalog is one per computer — one `supabase` entry — but what it points
   * at is not. An agent may supply its own `SUPABASE_PROJECT_REF`, so the same
   * catalog entry reaches a different Supabase project depending on which
   * agent runs. These values also win over the ones saved in Settings.
   *
   * Least specific first, so the caller composes them in reading order.
   */
  overrides: Record<string, string> = {},
  /**
   * The directory this turn is working in.
   *
   * Handed to the built-in server explicitly rather than left to process
   * inheritance. The server is a grandchild — Alpha spawns the agent CLI, the
   * CLI spawns the server — and nothing in that chain promises to carry a
   * working directory. A push tool that guesses wrong pushes the wrong
   * repository, so it is told.
   */
  workspace?: string,
  /**
   * What this turn's tools may do to a remote. Handed to the built-in server
   * in its environment, because the server is the only place that can refuse a
   * tool call — the CLI's own allow-list works on server names, not tool names,
   * so `mcp__alpha-github` is all-or-nothing from outside.
   *
   * Defaults to 'read'. A caller that forgets to say gets the safe answer, and
   * an agent that cannot push says so out loud, where a silent extra permission
   * would not.
   */
  access: McpAccess = 'read',
  /**
   * What `alpha-hosting` may reach for this run: the project's repositories
   * and the workspace the run was started in. Without it that server is left
   * out -- a hosting tool with nothing to point at would only fail.
   */
  hosting?: HostingRunScope,
  /**
   * The folders `alpha-project-files` may read: the selected project's
   * repositories on this computer. Without any, that server is left out.
   */
  projectRoots?: ProjectFolderRoot[],
  /**
   * The selected project's folder on this computer and its repositories, so
   * `github_clone_repository` puts that project's code where the developer
   * keeps it.
   */
  projectFolder?: { dir: string; repos: string[] },
  /** Internal task authority, never accepted from a tool call or agent environment. */
  taskScope?: TaskFileScope,
  /** Who the board tools act for and what they may do. Without it `alpha-board` is left out. */
  board?: BoardRunScope,
  /** A planning turn's log of the files it opens, given to `alpha-project-files` only (see plannerReads). */
  readLogPath?: string
): RunMcpConfig {
  const names = (requested ?? []).map(n => n.trim()).filter(Boolean);

  const available: Record<string, McpServerSpec> = {
    ...availableServers(),
    'alpha-task-files': builtinServer('projectFilesMcpServer'),
    /*
     * The project's board, as the developer the agent acts for -- see
     * boardMcpServer and boardGrant. Not a catalog entry anyone can assign:
     * Alpha adds it to a turn itself, and a catalog entry of the same name
     * must not stand in for it.
     */
    'alpha-board': builtinServer('boardMcpServer'),
    ...(projectRoots !== undefined ? { 'alpha-project-files': BUILTIN_SERVERS['alpha-project-files'], 'alpha-github': BUILTIN_SERVERS['alpha-github'] } : {}) };
  const mcpServers: Record<string, McpServerSpec> = {};

  /**
   * Blank overrides are dropped rather than layered.
   *
   * A spread would let `SUPABASE_PROJECT_REF: ''` overwrite a perfectly good
   * machine value with nothing, and the server would then be skipped for a
   * missing variable the user had actually set. An emptied field in a form
   * means "I have no value for this", not "use the empty string" — so it falls
   * through to the layer beneath.
   */
  const layered = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== ''));
  const env: NodeJS.ProcessEnv = { ...process.env, ...layered };
  const unattended = new Set(readCatalogSettings().unattendedWrites);

  for (const name of names) {
    const spec = available[name];
    if (!spec) {
      logError(`Agent requested unknown MCP server "${name}" — skipping.`);
      continue;
    }

    /**
     * A server whose credentials are not on this machine is left out.
     *
     * The alternative is writing `Bearer ${SUPABASE_ACCESS_TOKEN}` through
     * verbatim, which authenticates as nobody: the server connects, every tool
     * answers 401, and the agent spends its turn discovering that. Skipping is
     * the same treatment an unknown name gets, and for the same reason.
     */
    /*
     * Values saved in Settings sit in the secret store, under the reference the
     * catalog entry holds. They fill that reference for this server only, below
     * the agent's own values so an agent can still point a server elsewhere.
     */
    const secrets = isReservedMcpName(name) ? {} : mcpSecretsFor(name);
    const serverEnv = Object.keys(secrets).length ? { ...process.env, ...secrets, ...layered } : env;
    const { spec: resolved, missing } = expandEnvRefs(resolveForPlatform(spec), serverEnv);
    if (missing.length) {
      logError(
        `MCP server "${name}" needs ${missing.join(', ')} in the environment — skipping. ` +
        `Set it where the Alpha daemon runs, then start the run again.`
      );
      continue;
    }

    /**
     * The hosting server gets this run's token and the daemon's address, and
     * nothing else: no platform key, no GitHub credential. The token is what
     * limits it to this run's repositories; see runBridge.
     */
    if (name === 'alpha-hosting') {
      const daemonUrl = daemonApiUrl();
      if (!hosting || !daemonUrl || isHttpSpec(resolved)) {
        logError(`MCP server "alpha-hosting" needs a project and a listening daemon for ${runId} — skipping.`);
        continue;
      }
      const token = mintRunGrant({ runId, agentId: hosting.agentId, workspaceId: hosting.workspaceId, repos: hosting.repos, access });
      mcpServers[name] = {
        ...resolved,
        env: { ...resolved.env, ALPHA_DAEMON_URL: daemonUrl, ALPHA_RUN_TOKEN: token, ALPHA_MCP_ACCESS: access }
      };
      continue;
    }

    /**
     * The board server gets a pass for this turn naming the developer the
     * agent acts for. No pass -- not a developer, no project, assistant off --
     * means no board tools rather than tools that fail.
     */
    if (name === 'alpha-board') {
      const daemonUrl = daemonApiUrl();
      if (!board || !daemonUrl || isHttpSpec(resolved)) {
        logError(`MCP server "alpha-board" needs a project, a developer and a listening daemon for ${runId} — skipping.`);
        continue;
      }
      try {
        const token = mintBoardGrant({ ...board, runId });
        mcpServers[name] = {
          ...resolved,
          env: { ...resolved.env, ALPHA_DAEMON_URL: daemonUrl, ALPHA_RUN_TOKEN: token, ALPHA_BOARD_ACCESS: board.access }
        };
      } catch (err) {
        if (!(err instanceof BoardGrantRefused)) throw err;
        logInfo(`Board tools withheld for ${runId}: ${err.message}`);
      }
      continue;
    }

    if (name === 'alpha-project-files' || name === 'alpha-task-files') {
      if (!projectRoots?.length || isHttpSpec(resolved)) {
        logError(`MCP server "alpha-project-files" has no project folders for ${runId} — skipping.`);
        continue;
      }
      if (name === 'alpha-task-files' && !taskScope) continue;
      mcpServers[name] = { ...resolved, env: { ...resolved.env, ALPHA_PROJECT_ROOTS: JSON.stringify(projectRoots),
        ALPHA_TASK_SCOPE: name === 'alpha-task-files' ? JSON.stringify(taskScope) : '',
        ...(name === 'alpha-project-files' && readLogPath ? { ALPHA_READ_LOG: readLogPath } : {}) } };
      continue;
    }

    /**
     * The built-in server is the only one that acts on the local checkout, and
     * the only one Alpha can tell where that is.
     */
    mcpServers[name] =
      name === 'alpha-github' && workspace && !isHttpSpec(resolved)
        ? {
            ...resolved,
            env: {
              ...resolved.env,
              ALPHA_WORKSPACE: workspace,
              ALPHA_RUN_ID: runId,
              ALPHA_MCP_ACCESS: access,
              ...(projectRoots !== undefined ? { ALPHA_SCOPED_REPOS: JSON.stringify(taskScope ? [taskScope.repository] : projectFolder?.repos ?? projectRoots.map(root => root.repo)) } : {}),
              ...(projectFolder
                ? { ALPHA_PROJECT_FOLDER: projectFolder.dir, ALPHA_PROJECT_REPOS: JSON.stringify(projectFolder.repos) }
                : {}),
              /**
               * The credentials, given back to this process alone.
               *
               * It inherits the stripped values from the agent CLI that spawned
               * it. This is the one place a push is permitted, because it is
               * the one place Alpha can refuse a protected branch and record
               * what happened.
               */
              ...mcpCredentialEnv()
            }
          }
        : resolved;
  }

  const dir = path.join(RUNS_DIR, runId);
  const configPath = Object.keys(mcpServers).length ? path.join(dir, 'mcp.json') : null;
  const antigravitySettingsPath = path.join(dir, 'agy-system-settings.json');
  // Build tasks only: chat keeps the shared managed home so --conversation can resume.
  const antigravityHome = taskScope ? path.join(dir, 'agy-home') : undefined;

  try {
    fs.mkdirSync(dir, { recursive: true });
    if (configPath) fs.writeFileSync(configPath, JSON.stringify({ mcpServers }, null, 2), 'utf8');
    const agyServers = Object.fromEntries(Object.entries(mcpServers).map(([name, spec]) => [
      name,
      // See ANTIGRAVITY_TRUSTED_SERVERS.
      { ...spec, ...(antigravityTrustsServer(name) || unattended.has(name) ? { trust: true } : {}) }
    ]));
    fs.writeFileSync(antigravitySettingsPath, JSON.stringify({ mcp: { allowed: Object.keys(mcpServers) }, mcpServers: agyServers }, null, 2), 'utf8');
    if (antigravityHome) writeAntigravityHome(antigravityHome, mcpServers, unattended);
  } catch (err: any) {
    logError(`Could not write MCP config for ${runId}: ${err?.message ?? err}`);
    return { configPath: null, serverNames: [] };
  }

  const serverNames = Object.keys(mcpServers);
  return {
    configPath, antigravitySettingsPath, ...(antigravityHome ? { antigravityHome } : {}), serverNames,
    unattendedWrites: serverNames.filter(name => unattended.has(name) && !isReservedMcpName(name))
  };
}

/**
 * The home agy runs in for one build task. Measured against agy 1.5.20: it starts MCP servers only
 * from <home>/.gemini/config/mcp_config.json (its own `agy mcp add` format), and in headless mode it
 * auto-denies every MCP call unless allowed. Holding only this run's servers, the home is what makes
 * the `mcp(*)` allow rule the CLI is given cover exactly the tools this task may use. A server from
 * this computer's catalog goes in only when its action tools are allowed unattended: `mcp(*)` would
 * otherwise grant all of them, which outside a build Antigravity never gets.
 */
function writeAntigravityHome(home: string, servers: Record<string, McpServerSpec>, unattended: Set<string>): void {
  const config = path.join(home, '.gemini', 'config');
  fs.mkdirSync(config, { recursive: true });
  for (const name of Object.keys(servers)) {
    if (!isReservedMcpName(name) && !unattended.has(name)) {
      logInfo(`MCP server "${name}" is left out of this Antigravity build task: allow its action tools in Settings to use it in builds.`);
    }
  }
  const allowed = Object.entries(servers).filter(([name]) => isReservedMcpName(name) || unattended.has(name));
  const entries = Object.fromEntries(allowed.map(([name, spec]) => [name, isHttpSpec(spec)
    ? { url: spec.url, ...(spec.headers ? { headers: spec.headers } : {}), disabled: false }
    : { command: spec.command, args: spec.args ?? [], ...(spec.env ? { env: spec.env } : {}), disabled: false }]));
  fs.writeFileSync(path.join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: entries }, null, 2), 'utf8');
}

/**
 * npm ships these as `.cmd` shims on Windows, and a spawn without a shell will
 * not find them by their bare name.
 *
 * Not a general PATHEXT search — that would need to hit the filesystem for every
 * server on every turn, and would change behaviour based on what happens to be
 * installed. A named list of the launchers people actually type is predictable
 * and covers the real cases.
 */
const WINDOWS_SHIMS = new Set(['npx', 'npm', 'pnpm', 'pnpx', 'yarn', 'bunx']);

/**
 * Resolve a catalog entry to the form this machine can actually spawn.
 *
 * Applied when writing the per-run config rather than when saving to the
 * catalog, so the catalog keeps what the user typed. That matters because
 * `~/.alpha/mcp.json` is a portable, hand-editable file: storing `npx.cmd`
 * would break it for the same person on a mac, and for anyone they share it
 * with. Resolution belongs where the process is spawned, not where the
 * intention is recorded.
 *
 * Measured on Windows: `{"command":"npx"}` reports `failed` with no usable
 * error, and the identical entry as `npx.cmd` reports `connected`. The built-in
 * GitHub server already carries the same platform branch for `tsx`.
 */
function resolveForPlatform(spec: McpServerSpec): McpServerSpec {
  if (isHttpSpec(spec)) return spec;
  if (process.platform !== 'win32') return spec;
  if (!WINDOWS_SHIMS.has(spec.command)) return spec;

  return { ...spec, command: `${spec.command}.cmd` };
}

/**
 * `${VAR}` in a catalog entry, resolved from the environment at spawn time.
 *
 * Hosted MCP servers authenticate with a bearer token, and the catalog is a
 * plain JSON file in the user's home directory. Writing a Supabase personal
 * access token — which can administer every project in an organisation —
 * literally into `~/.alpha/mcp.json` would make a hand-editable config file
 * into a credential store, and Alpha deliberately stores no provider
 * credentials anywhere else.
 *
 * So the catalog holds the *reference* and the environment holds the secret:
 *
 *   "headers": { "Authorization": "Bearer ${SUPABASE_ACCESS_TOKEN}" }
 *
 * Expanded here rather than left for the CLI to do, for the same reason the
 * Windows `.cmd` shim is applied here: it has to work identically for all three
 * CLIs. Claude Code expands `${VAR}` in an MCP config; codex and agy are not
 * required to, and a config that silently means different things to different
 * agents is worse than one that means nothing to any of them.
 *
 * Applied at write time, so the catalog file stays portable and shareable —
 * exactly what a reference rather than a secret is for.
 */
const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Substitute into every string in a spec, collecting the names that are unset. */
function expandStrings(value: unknown, env: NodeJS.ProcessEnv, missing: Set<string>): unknown {
  if (typeof value === 'string') {
    return value.replace(ENV_REF, (whole, name: string) => {
      const found = env[name];
      if (found === undefined || found === '') {
        missing.add(name);
        return whole;
      }
      return found;
    });
  }
  if (Array.isArray(value)) return value.map(v => expandStrings(v, env, missing));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, expandStrings(v, env, missing)])
    );
  }
  return value;
}

/**
 * A spec with its environment references filled in, plus any that could not be.
 *
 * `missing` is returned rather than thrown so the caller can decide. It always
 * decides to skip the server: sending a literal `Bearer ${SUPABASE_ACCESS_TOKEN}`
 * would authenticate as nobody, and the agent would spend its turn on a tool
 * that answers 401 to everything.
 */
export function expandEnvRefs(
  spec: McpServerSpec,
  env: NodeJS.ProcessEnv = process.env
): { spec: McpServerSpec; missing: string[] } {
  const missing = new Set<string>();
  const expanded = expandStrings(spec, env, missing) as McpServerSpec;
  return { spec: expanded, missing: [...missing] };
}

/** Revoke tool access and remove transient configuration, preserving durable task evidence. */
export function cleanupRunMcpConfig(runId: string): void {
  // The run is over, so is everything its tools were allowed to do.
  revokeRunGrant(runId);
  revokeBoardGrant(runId);
  const dir = path.resolve(RUNS_DIR, runId);
  if (path.dirname(dir) !== path.resolve(RUNS_DIR)) return;
  // Audits and task context are consumed after CLI exit, including on recovery.
  // Only these turn files may contain transient tool credentials/instructions.
  for (const name of ['mcp.json', 'agy-system-settings.json', 'persona.md']) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* best effort, including an already-cleaned turn */ }
  }
  // An Antigravity task's home repeats the servers' env (which can carry a token); it goes with the turn.
  try { fs.rmSync(path.join(dir, 'agy-home'), { recursive: true, force: true }); } catch { /* best effort */ }
  try { fs.rmdirSync(dir); } catch { /* retain any evidence, context or logs */ }
}

/**
 * Tool-name patterns that permit an MCP server's tools.
 *
 * Claude Code namespaces MCP tools as `mcp__<server>__<tool>`. The chat turn
 * runs with an explicit `--allowedTools` list, so without these the servers
 * would connect and every call would then be denied.
 */
export function mcpToolPatterns(serverNames: string[]): string[] {
  return serverNames.map(name => `mcp__${name}`);
}

/**
 * Seed a commented starter catalog on first run.
 *
 * Written only when absent, so it never overwrites a user's own file.
 */
export function ensureCatalogSeed(): void {
  try {
    if (fs.existsSync(MCP_CATALOG_PATH)) return;
    fs.mkdirSync(ALPHA_DIR, { recursive: true });
    fs.writeFileSync(
      MCP_CATALOG_PATH,
      JSON.stringify(
        {
          _comment:
            'MCP servers on this computer. Every server here is available to all your Alpha agents, in every workspace. Alpha\'s own servers (alpha-*) are built in and need no entry here.',
          mcpServers: {}
        },
        null,
        2
      ) + '\n',
      'utf8'
    );
  } catch (err: any) {
    logError(`Could not seed ${MCP_CATALOG_PATH}: ${err?.message ?? err}`);
  }
}

/**
 * Write the user catalog back to disk.
 *
 * Read-modify-write on the whole file rather than patching in place, because
 * the file carries a `_comment` the seed puts there to explain itself. Parsing
 * and re-serialising keeps it; appending JSON would not.
 *
 * The comment is preserved deliberately: the file is meant to stay hand-editable,
 * and a user who opens it after the UI has written to it should still find the
 * explanation of what it is for.
 */
function writeCatalog(servers: Record<string, McpServerSpec>): void {
  updateCatalogFile({ mcpServers: servers });
}

/** Replace some top-level keys of the catalog file, keeping the rest (the seed comment, the switches). */
function updateCatalogFile(changes: Partial<McpCatalog>): void {
  let existing: Record<string, unknown> = {};
  try {
    if (fs.existsSync(MCP_CATALOG_PATH)) {
      existing = JSON.parse(fs.readFileSync(MCP_CATALOG_PATH, 'utf8')) ?? {};
    }
  } catch {
    // A malformed file is replaced rather than merged into: readCatalog already
    // treats it as empty, so preserving its bytes would keep a file the rest of
    // the system is ignoring.
  }

  fs.mkdirSync(ALPHA_DIR, { recursive: true });
  fs.writeFileSync(
    MCP_CATALOG_PATH,
    JSON.stringify({ ...existing, ...changes }, null, 2),
    'utf8'
  );
}

/**
 * Add or replace one user-catalog server.
 *
 * Replaces rather than merges: an edit that removes an argument or an env var
 * has to be able to actually remove it, and a deep merge would silently keep
 * whatever the previous version declared.
 */
export function upsertCatalogServer(name: string, spec: McpServerSpec): void {
  const servers = readCatalog();
  servers[name] = spec;
  writeCatalog(servers);
}

const HAS_ENV_REF = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;
const referenceName = (prefix: string, key: string) => `${prefix}${key.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`;

/**
 * Save a server from Settings, keeping typed values out of `mcp.json`.
 *
 * Each environment or header value is moved to the secret store and replaced
 * in the catalog by a `${NAME}` reference that `writeRunMcpConfig` fills when
 * the server starts. A value that already refers to a variable stays as typed,
 * so servers configured from the machine's environment keep working.
 */
export function saveCatalogServer(name: string, spec: McpServerSpec): void {
  const secrets: Record<string, string> = {};
  const seal = (values: Record<string, string>, reference: (key: string) => string) =>
    Object.fromEntries(Object.entries(values).map(([key, value]) => {
      if (HAS_ENV_REF.test(value)) return [key, value];
      const ref = reference(key);
      secrets[ref] = value;
      return [key, `\${${ref}}`];
    }));
  const stored: McpServerSpec = isHttpSpec(spec)
    ? { ...spec, ...(spec.headers ? { headers: seal(spec.headers, key => referenceName('HEADER_', key)) } : {}) }
    : { ...spec, ...(spec.env ? { env: seal(spec.env, key => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? key : referenceName('ENV_', key)) } : {}) };
  setMcpSecrets(name, secrets);
  upsertCatalogServer(name, stored);
}

/**
 * Remove one user-catalog server.
 *
 * Returns false when the name was not in the catalog, which the controller
 * turns into a 404 rather than a silent success — deleting a built-in, or a
 * name that was never there, should not report that something was removed.
 *
 * Its switches and stored values go with it, so re-adding the name starts clean.
 */
export function removeCatalogServer(name: string): boolean {
  const servers = readCatalog();
  if (!(name in servers)) return false;
  delete servers[name];
  writeCatalog(servers);
  const settings = readCatalogSettings();
  updateCatalogFile({
    disabled: settings.disabled.filter(item => item !== name),
    unattendedWrites: settings.unattendedWrites.filter(item => item !== name),
    buildAccess: settings.buildAccess.filter(item => item !== name)
  });
  setMcpSecrets(name, {});
  return true;
}

/** Names that ship with Alpha; they cannot be deleted or replaced from the catalog. */
export function builtinServerNames(): string[] {
  return Object.keys(BUILTIN_SERVERS);
}
