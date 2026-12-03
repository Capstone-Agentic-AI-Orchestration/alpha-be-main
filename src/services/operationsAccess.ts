import type { Sql } from '../store/database.js';
import type { WorkspaceContext } from '../store/workspaceDirectory.js';

/**
 * Which workspaces an Operations Center reader oversees.
 *
 * An organisation admin (GitHub `admins` team) oversees every active
 * workspace, whether or not they are a member of it. Anyone else oversees the
 * workspaces where they are an admin member, so a workspace admin whose team
 * role did not come through still sees their own. Nobody else sees any.
 *
 * `requested` narrows the scope to one workspace (the page's filter); a
 * workspace outside the reader's scope narrows it to nothing.
 */
export interface OperationsScope {
  workspaces: Array<{ id: string; name: string }>;
  ids: string[];
  /** Stable key for caching: the ids in order. */
  key: string;
  /** Every workspace the reader oversees, for the page's filter. */
  available: Array<{ id: string; name: string }>;
}

export async function operationsScope(sql: Sql, context: Pick<WorkspaceContext, 'userId' | 'teamRole'>,
  requested: string | null): Promise<OperationsScope> {
  const { rows } = context.teamRole === 'admin'
    ? await sql.query<{ id: string; name: string }>(`select id,name from public.workspaces where status='active' order by name,id`)
    : await sql.query<{ id: string; name: string }>(`select w.id,w.name from public.workspaces w
        join public.workspace_members m on m.workspace_id=w.id
        where w.status='active' and m.user_id=$1 and m.status='active' and m.role='admin' order by w.name,w.id`, [context.userId]);
  const workspaces = requested ? rows.filter(row => row.id === requested) : rows;
  const ids = workspaces.map(workspace => workspace.id);
  return { workspaces, ids, key: ids.join(','), available: rows };
}

/**
 * Operations reads, kept for a minute and shared by every admin (and tab) asking
 * for the same scope, so an open dashboard costs one database read a minute at
 * most. Any Operations write clears it; `fresh` reads (after a live change
 * notice) refresh the entry.
 */
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<unknown> }>();

export function cachedRead<T>(key: string, fresh: boolean, load: () => Promise<T>): Promise<T> {
  const entry = cache.get(key);
  if (!fresh && entry && Date.now() - entry.at < CACHE_MS) return entry.value as Promise<T>;
  const value = load();
  cache.set(key, { at: Date.now(), value });
  // A failed read is not kept: the next request tries again.
  value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
  return value;
}

export function clearOperationsCache(): void {
  cache.clear();
}
