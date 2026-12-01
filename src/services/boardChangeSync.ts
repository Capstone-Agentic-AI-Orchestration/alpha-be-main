import type { Agent, Issue, Project } from '../models/index.js';

export type BoardTable =
  | 'projects' | 'issues' | 'issue_comments' | 'agents' | 'squads'
  | 'workspace_squad_owners' | 'workspace_squad_projects' | 'workspace_project_assignments';

export interface BoardCursor {
  workspaceId: string;
  value: string;
  /** The sync version the cursor was issued under; absent on cursors issued before versions existed. */
  epoch?: number;
}

/**
 * The version of the board sync every cursor is issued under. A cursor from any
 * other version is answered with `resetRequired`, so the client replaces its
 * cached board with one fresh snapshot and carries on from there.
 *
 * Raise it whenever a release fixes a bug that made clients skip changes: their
 * cursors already sit past what they missed, and replaying deltas cannot bring
 * it back. One backend change then recovers every client, with no client-side
 * cache key to rename.
 *
 * 2: desktop delta pages dropped projects created on the web, because the visible
 *    set came from the desktop's own SQLite copy, which did not have them yet.
 * 3: a desktop that updated kept its saved cursor and only asked for changes after it,
 *    so the full pull that renumbers a leftover card holding a team task's number (and
 *    brings the team's card in) never ran on it. Raising the version makes every desktop
 *    take one full pull the first time it syncs after updating.
 */
export const BOARD_SYNC_EPOCH = 3;

/** A cursor for this workspace, issued under the current sync version. */
export function boardCursor(workspaceId: string, value: string): BoardCursor {
  return { workspaceId, value, epoch: BOARD_SYNC_EPOCH };
}

/**
 * Whether a well-formed cursor for this workspace was issued under the current sync
 * version. A malformed one, or one for another workspace, is refused outright.
 */
function isCurrentCursor(workspaceId: string, cursor: BoardCursor): boolean {
  if (cursor.workspaceId !== workspaceId) {
    throw new BoardCursorError('The cursor workspace does not match the active workspace.');
  }
  if (!/^(0|[1-9]\d*)$/.test(cursor.value)) {
    throw new BoardCursorError('The cursor value must be a non-negative decimal number.');
  }
  return (cursor.epoch ?? 1) === BOARD_SYNC_EPOCH;
}

export interface BoardChange {
  cursor: string;
  table: BoardTable;
  rowKey: Record<string, string>;
  operation: 'insert' | 'update' | 'delete';
  row: Record<string, unknown> | null;
}

export interface BoardChangeLogRow {
  cursor: string;
  table: BoardTable;
  rowKey: Record<string, string>;
  operation: 'insert' | 'update' | 'delete';
  createdAt: string;
}

export interface BoardChangeLogPage {
  rows: BoardChangeLogRow[];
  hasMore: boolean;
  oldestCursor: string | null;
  currentCursor: string;
}

export interface BoardState {
  projects: Project[];
  agents: Agent[];
  issues: Issue[];
}

/** Number of rows represented by the bootstrap, including nested comments. */
export function boardStateRowCount(state: Partial<BoardState>): number {
  const issues = state.issues ?? [];
  return (state.projects?.length ?? 0) + (state.agents?.length ?? 0) + issues.length
    + issues.reduce((total, issue) => total + (issue.comments?.length ?? 0), 0);
}

export interface BoardSyncResult {
  state: BoardState;
  cursor: BoardCursor;
}

export interface BoardChangePage {
  workspaceId: string;
  nextCursor: BoardCursor;
  hasMore: boolean;
  resetRequired: boolean;
  changes: BoardChange[];
}

export interface BoardBootstrap extends BoardState {
  workspaceId: string;
  cursor: BoardCursor;
}

export interface BoardChangeAccess {
  /**
   * The projects this caller may read, as the source of truth sees them right now:
   * the hosted database for the hosted API, the caller's own Supabase RLS for a
   * desktop. Never a desktop's local copy, which lags behind the team board -- a
   * project created on the web was missing from it, so its rows were dropped from
   * delta pages while the cursor moved past them for good. Undefined reads
   * everything the source itself allows.
   */
  allowedProjectIds?: ReadonlySet<string>;
  canReadIssues: boolean;
  canReadAgents: boolean;
  canReadSquads: boolean;
}

export interface BoardChangeSource {
  watermark(workspaceId: string): Promise<string>;
  readAfter(workspaceId: string, after: string, limit: number): Promise<BoardChangeLogPage>;
  snapshot(workspaceId: string, access: BoardChangeAccess): Promise<BoardState>;
  readRows(
    workspaceId: string,
    changes: BoardChangeLogRow[],
    access: BoardChangeAccess
  ): Promise<Map<string, Record<string, unknown>>>;
  /**
   * Ids of the workspace's projects the caller can see now, for sources that read
   * through the caller's own row-level security (a desktop's Data API client).
   */
  visibleProjectIds?(workspaceId: string): Promise<string[]>;
}

export class BoardCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BoardCursorError';
  }
}

export function boardChangeKey(table: BoardTable, rowKey: Record<string, string>): string {
  const sorted = Object.fromEntries(Object.entries(rowKey).sort(([left], [right]) => left.localeCompare(right)));
  return `${table}:${JSON.stringify(sorted)}`;
}

function canReadChange(table: BoardTable, access: BoardChangeAccess): boolean {
  if (table === 'issues' || table === 'issue_comments') return access.canReadIssues;
  if (table === 'agents') return access.canReadAgents;
  if (table === 'squads' || table === 'workspace_squad_owners' || table === 'workspace_squad_projects') {
    return access.canReadSquads;
  }
  return true;
}

/**
 * Coordinates the one-time snapshot and the smaller pages after its cursor.
 * Log entries can mention rows this caller cannot see, so page cursors advance
 * over every scanned entry while values still pass through the source's normal
 * workspace and row-visibility checks.
 */
export class BoardChangeSync {
  constructor(
    private readonly source: BoardChangeSource,
    private readonly access: BoardChangeAccess
  ) {}

  async bootstrap(workspaceId: string): Promise<BoardBootstrap> {
    // The watermark comes first. Changes made while the snapshot is being read
    // are then replayed from this point by the next page request.
    const value = await this.source.watermark(workspaceId);
    const state = await this.source.snapshot(workspaceId, this.access);
    // Archived cards, and their comments, stay out of the full load; the pages
    // after it still carry the change that archives or restores one.
    return { workspaceId, cursor: boardCursor(workspaceId, value), ...state, issues: (state.issues ?? []).filter(issue => !issue.archivedAt) };
  }

  async changes(workspaceId: string, cursor: BoardCursor, limit = 100): Promise<BoardChangePage> {
    // Issued before a fix for skipped changes: what it skipped is behind it, so start over.
    if (!isCurrentCursor(workspaceId, cursor)) {
      return { workspaceId, nextCursor: boardCursor(workspaceId, cursor.value), hasMore: false, resetRequired: true, changes: [] };
    }

    const pageSize = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 100;
    const page = await this.source.readAfter(workspaceId, cursor.value, pageSize);
    const requested = BigInt(cursor.value);
    const current = BigInt(page.currentCursor);
    const oldest = page.oldestCursor === null ? null : BigInt(page.oldestCursor);
    const historyExpired = oldest === null ? requested < current : requested + 1n < oldest;
    if (requested > current || historyExpired) {
      return {
        workspaceId,
        nextCursor: boardCursor(workspaceId, page.currentCursor),
        hasMore: false,
        resetRequired: true,
        changes: []
      };
    }

    const coalesced = new Map<string, BoardChangeLogRow>();
    for (const row of page.rows) {
      if (canReadChange(row.table, this.access)) coalesced.set(boardChangeKey(row.table, row.rowKey), row);
    }
    const latest = [...coalesced.entries()]
      .map(([key, row]) => ({ key, row }))
      .sort((left, right) => BigInt(left.row.cursor) < BigInt(right.row.cursor) ? -1 : 1);
    const rowsToFetch = latest.map(({ row }) => row).filter(row => row.operation !== 'delete');
    const currentRows = rowsToFetch.length
      ? await this.source.readRows(workspaceId, rowsToFetch, this.access)
      : new Map<string, Record<string, unknown>>();
    const changes: BoardChange[] = [];

    for (const { key, row } of latest) {
      if (row.operation === 'delete') {
        changes.push({
          cursor: row.cursor,
          table: row.table,
          rowKey: row.rowKey,
          operation: row.operation,
          row: null
        });
        continue;
      }
      const value = currentRows.get(key);
      // A row hidden by current RLS, project scope, or a later delete is not
      // returned; the cursor still advances past its log record.
      if (value) {
        changes.push({
          cursor: row.cursor,
          table: row.table,
          rowKey: row.rowKey,
          operation: row.operation,
          row: value
        });
      }
    }

    return {
      workspaceId,
      nextCursor: boardCursor(workspaceId, page.rows.at(-1)?.cursor ?? cursor.value),
      hasMore: page.hasMore,
      resetRequired: false,
      changes
    };
  }
}
