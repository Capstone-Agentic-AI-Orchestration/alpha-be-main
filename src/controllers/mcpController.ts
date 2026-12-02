import { Request, Response, Router } from 'express';

import {
  BUILTIN_PERMISSION_SERVERS,
  BUILTIN_SERVERS,
  builtinServerNames,
  isHttpSpec,
  readCatalog,
  readCatalogSettings,
  removeCatalogServer,
  saveCatalogServer,
  setCatalogServerSettings
} from '../services/mcpConfigService.js';
import { mcpNameError, mcpServerError, mcpSettingsError, toServerSpec } from './mcpValidation.js';
import { logInfo } from '../utils/logger.js';
import { requireWorkspaceCapability } from './workspaceContext.js';
import { desktopOnly } from './desktopOnly.js';

/**
 * This computer's MCP servers.
 *
 * One catalog per desktop, `~/.alpha/mcp.json`, and every enabled server in it
 * reaches every agent the person runs here, in every workspace. A stdio server
 * is a command this computer runs, so only the person at it decides what is in
 * it: nothing here is shared through the cloud, and the cloud refuses these
 * routes.
 */
export const mcpRouter = Router();

interface McpServerView {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  /** Key names only; values stay in the secret store and reach only the server's process. */
  envKeys?: string[];
  url?: string;
  headerKeys?: string[];
  builtin: boolean;
  /** A built-in still granted agent by agent: `alpha-github` and `alpha-hosting`. */
  permission: boolean;
  /** Whether agents receive this server. Built-ins are always on where Alpha adds them. */
  enabled: boolean;
  /** Whether agents may call this server's action tools with nobody there to approve each one. */
  unattendedWrites: boolean;
  /** Whether build implementation tasks and the planner also get this server. */
  buildAccess: boolean;
}

function serverViews(): McpServerView[] {
  const catalog = readCatalog();
  const settings = readCatalogSettings();
  const builtins = new Set(builtinServerNames());
  const disabled = new Set(settings.disabled);
  const unattended = new Set(settings.unattendedWrites);
  const builds = new Set(settings.buildAccess);

  return Object.entries({ ...BUILTIN_SERVERS, ...catalog }).map(([name, spec]) => {
    const builtin = builtins.has(name);
    const shared = {
      name,
      builtin,
      permission: BUILTIN_PERMISSION_SERVERS.includes(name),
      enabled: builtin || !disabled.has(name),
      unattendedWrites: !builtin && unattended.has(name),
      buildAccess: !builtin && builds.has(name)
    };

    return isHttpSpec(spec)
      ? { ...shared, transport: spec.type, url: spec.url, headerKeys: Object.keys(spec.headers ?? {}) }
      : { ...shared, transport: 'stdio' as const, command: spec.command, args: spec.args ?? [], envKeys: Object.keys(spec.env ?? {}) };
  });
}

mcpRouter.get('/mcp/servers', desktopOnly, (req: Request, res: Response) => {
  if (!requireWorkspaceCapability(req, res, 'mcp.read')) return;
  try {
    res.json(serverViews());
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? 'Could not read the MCP catalog' });
  }
});

mcpRouter.put('/mcp/servers/:name', desktopOnly, (req: Request, res: Response) => {
  if (!requireWorkspaceCapability(req, res, 'mcp.manage')) return;
  const { name } = req.params;

  const nameError = mcpNameError(name);
  if (nameError) return res.status(400).json({ error: nameError });

  const specError = mcpServerError(req.body);
  if (specError) return res.status(400).json({ error: specError });

  try {
    saveCatalogServer(name, toServerSpec(req.body));
    logInfo(`MCP catalog: wrote "${name}"`);
    res.json(serverViews());
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? 'Could not write the MCP catalog' });
  }
});

mcpRouter.patch('/mcp/servers/:name/settings', desktopOnly, (req: Request, res: Response) => {
  if (!requireWorkspaceCapability(req, res, 'mcp.manage')) return;
  const { name } = req.params;

  const settingsError = mcpSettingsError(req.body);
  if (settingsError) return res.status(400).json({ error: settingsError });

  try {
    if (!setCatalogServerSettings(name, { enabled: req.body.enabled, unattendedWrites: req.body.unattendedWrites, buildAccess: req.body.buildAccess })) {
      return res.status(404).json({ error: `No MCP server named "${name}" on this computer.` });
    }
    logInfo(`MCP catalog: updated settings for "${name}"`);
    res.json(serverViews());
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? 'Could not write the MCP catalog' });
  }
});

mcpRouter.delete('/mcp/servers/:name', desktopOnly, (req: Request, res: Response) => {
  if (!requireWorkspaceCapability(req, res, 'mcp.manage')) return;
  const { name } = req.params;

  try {
    if (!removeCatalogServer(name)) {
      return res.status(404).json({
        error: builtinServerNames().includes(name)
          ? `"${name}" ships with Alpha and cannot be removed.`
          : `No MCP server named "${name}" on this computer.`
      });
    }

    logInfo(`MCP catalog: removed "${name}"`);
    res.json(serverViews());
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? 'Could not write the MCP catalog' });
  }
});

