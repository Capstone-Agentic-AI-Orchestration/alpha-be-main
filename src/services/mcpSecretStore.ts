import fs from 'node:fs';
import path from 'node:path';

import { ALPHA_DIR } from '../config/env.js';
import { logError } from '../utils/logger.js';
import { secretSealer } from './secretSealer.js';

/**
 * Values for this computer's MCP servers, kept out of `~/.alpha/mcp.json`.
 *
 * Settings moves every value typed into a server's environment or headers
 * here and leaves a `${NAME}` reference in the catalog, so the hand-editable
 * file never holds a token. Sealed with the desktop's `safeStorage` when the
 * packaged app provides it; a daemon run from source writes the file readable
 * only by this user, as the GitHub credential vault does.
 *
 * One entry per server, replaced as a whole on every save: the form never
 * shows stored values, so an edit re-enters them, exactly as before.
 */
const SECRETS_FILE = path.join(ALPHA_DIR, 'mcp-secrets.json');

interface SealedEntry {
  sealing: 'os' | 'none';
  data: string;
}

type Vault = Record<string, SealedEntry>;

function readVault(): Vault {
  try {
    const raw = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')) as { servers?: Vault };
    return raw.servers && typeof raw.servers === 'object' ? raw.servers : {};
  } catch {
    return {};
  }
}

function writeVault(servers: Vault): void {
  fs.mkdirSync(ALPHA_DIR, { recursive: true });
  const temporary = `${SECRETS_FILE}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ servers }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, SECRETS_FILE);
}

/** The stored values for one server, by reference name. Empty when none or unreadable. */
export function mcpSecretsFor(server: string): Record<string, string> {
  const entry = readVault()[server];
  if (!entry) return {};
  try {
    const plain = entry.sealing === 'os' ? secretSealer()?.open(entry.data) : entry.data;
    if (!plain) return {};
    const values = JSON.parse(plain);
    return values && typeof values === 'object' && !Array.isArray(values) ? values : {};
  } catch (err: any) {
    logError(`Could not open the stored values for MCP server "${server}": ${err?.message ?? err}`);
    return {};
  }
}

/** Replace one server's stored values; an empty set removes its entry. */
export function setMcpSecrets(server: string, values: Record<string, string>): void {
  const vault = readVault();
  if (!Object.keys(values).length) {
    if (!(server in vault)) return;
    delete vault[server];
  } else {
    const plain = JSON.stringify(values);
    const sealer = secretSealer();
    vault[server] = sealer ? { sealing: 'os', data: sealer.seal(plain) } : { sealing: 'none', data: plain };
  }
  writeVault(vault);
}
