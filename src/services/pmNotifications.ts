import type { Sql, TransactionalSql } from '../store/database.js';
import type { TicketSubject } from '../store/ticketCommandStore.js';
import { PostgresTicketQueueTransaction } from '../store/ticketQueuePostgresStore.js';
import { TicketReadInvariantError } from '../ticketing/readModels.js';
import { TicketWorkflowError } from '../ticketing/workflow.js';
import { authorizeTicketQueueAccess } from './ticketAccess.js';

interface NoticeBase {
  id: string;
  /** The Clients page key for this client: "client:" + their account ID. */
  clientKey: string;
  clientName: string;
  occurredAt: string;
  read: boolean;
  archived: boolean;
}
/** "<client> created their client account". */
export interface PmAccountNotification extends NoticeBase { kind: 'client_account_created'; ticketId: string }
/** A client acted on a project's stage, and it is now the PM's turn (or the project moved on). */
export interface PmStageNotification extends NoticeBase {
  kind: 'client_stage_action';
  projectId: string;
  projectName: string;
  action: StageNoticeAction;
  /** What the client did, e.g. "sent feedback round 2". */
  label: string;
}
/** A client approved the shared UAT build for release: the PM can publish it to production. */
export interface PmReleaseNotification extends NoticeBase {
  kind: 'client_release_approved';
  projectId: string;
  projectName: string;
}
/** One bell notice for a project manager. */
export type PmNotification = PmAccountNotification | PmStageNotification | PmReleaseNotification;

/** How far back the bell looks, and how many notices it shows. */
const WINDOW_DAYS = 30;
const LIMIT = 50;
const ACCOUNT_PREFIX = 'client-account:';
const NOTIFICATION_ID = /^(client-account|stage-event|release-approval):([A-Za-z0-9_-]{1,190})$/;

/** The client stage actions that need the PM, or tell them a project moved on. */
const STAGE_ACTIONS = ['round_submitted', 'request_made', 'poc_changes_requested', 'poc_approved', 'final_accepted'] as const;
export type StageNoticeAction = typeof STAGE_ACTIONS[number];

interface NoticeRow {
  invitation_id: string;
  client_user_id: string;
  ticket_id: string;
  consumed_at: Date | string;
  client_name: string | null;
  read_at: Date | string | null;
  archived_at: Date | string | null;
}
interface StageRow {
  notice_id: string;
  client_user_id: string;
  project_id: string;
  project_name: string;
  action: StageNoticeAction | 'release_approved';
  body: string | null;
  metadata: { number?: unknown; extra?: unknown } | null;
  created_at: Date | string;
  client_name: string | null;
  read_at: Date | string | null;
  archived_at: Date | string | null;
}

/*
 * A notice is a client's first activated invitation in the workspace: the
 * moment their account came to exist here. Later invitations for the same
 * client link more requests to an existing account and are not new notices.
 * A client a PM removed (no active service grant) drops out of the list.
 */
const NOTICES_SQL = `
  with first_activation as (
    select distinct on (t.client_user_id)
           i.id as invitation_id, i.consumed_at, i.ticket_id, i.contact_binding_id, t.client_user_id
      from alpha_private.ticket_invitations i
      join alpha_private.tickets t on t.workspace_id = i.workspace_id and t.id = i.ticket_id
     where i.workspace_id = $1 and i.status = 'consumed' and t.client_user_id is not null
     order by t.client_user_id, i.consumed_at, i.id
  )
  select f.invitation_id, f.client_user_id, f.ticket_id, f.consumed_at,
         coalesce(nullif(btrim(c.full_name), ''), nullif(btrim(c.company), '')) as client_name,
         s.read_at, s.archived_at
    from first_activation f
    join alpha_private.ticket_service_grants g
      on g.workspace_id = $1 and g.client_user_id = f.client_user_id
     and g.status = 'active' and g.revoked_at is null
    left join alpha_private.ticket_contacts c on c.workspace_id = $1 and c.id = f.contact_binding_id
    left join alpha_private.pm_notification_states s
      on s.workspace_id = $1 and s.user_id = $2 and s.notification_id = '${ACCOUNT_PREFIX}' || f.invitation_id
   where f.consumed_at > now() - make_interval(days => ${WINDOW_DAYS})
   order by f.consumed_at desc, f.invitation_id
   limit ${LIMIT}`;

/*
 * A stage notice is a client's stage event (see STAGE_ACTIONS), read from the
 * events every stage write already records. Only clients with an active grant
 * who can still see the project's conversation appear.
 *
 * A client approving the shared UAT build for release is recorded with the
 * project's UAT events instead, and joins the stage events here.
 */
const STAGE_NOTICES_SQL = `
  with client_events as (
    select 'stage-event:' || id as notice_id, workspace_id, project_id, client_user_id, actor_kind, action, body, metadata, created_at
      from alpha_private.client_project_stage_events
     where workspace_id = $1 and action = any($3::text[])
    union all
    select 'release-approval:' || id, workspace_id, project_id, client_user_id, actor_kind, action, null, null, created_at
      from alpha_private.client_uat_events
     where workspace_id = $1 and action = 'release_approved'
  )
  select e.notice_id, e.client_user_id, e.project_id, p.name as project_name, e.action, e.body, e.metadata, e.created_at,
         (select coalesce(nullif(btrim(c.full_name), ''), nullif(btrim(c.company), ''))
            from alpha_private.tickets ct
            join alpha_private.ticket_contacts c on c.workspace_id = ct.workspace_id and c.id = ct.contact_id
           where ct.workspace_id = $1 and ct.client_user_id = e.client_user_id
           order by ct.created_at desc, ct.id limit 1) as client_name,
         s.read_at, s.archived_at
    from client_events e
    join public.projects p on p.workspace_id = e.workspace_id and p.id = e.project_id
    join alpha_private.ticket_service_grants g
      on g.workspace_id = $1 and g.client_user_id = e.client_user_id
     and g.status = 'active' and g.revoked_at is null
    left join alpha_private.pm_notification_states s
      on s.workspace_id = $1 and s.user_id = $2 and s.notification_id = e.notice_id
   where e.actor_kind = 'client'
     and e.created_at > now() - make_interval(days => ${WINDOW_DAYS})
     and exists (
       select 1 from alpha_private.tickets t
         join alpha_private.ticket_client_grants cg on cg.workspace_id = t.workspace_id and cg.ticket_id = t.id
          and cg.client_user_id = t.client_user_id and cg.active and cg.revoked_at is null
        where t.workspace_id = $1 and t.project_id = e.project_id and t.client_user_id = e.client_user_id and t.project_client_visible)
   order by e.created_at desc, e.notice_id
   limit ${LIMIT}`;

function iso(value: Date | string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TicketReadInvariantError();
  return parsed.toISOString();
}

/** What the client did, in a few words. */
export function stageNoticeLabel(action: StageNoticeAction, body: string | null, metadata: StageRow['metadata']): string {
  const number = typeof metadata?.number === 'number' ? metadata.number : null;
  switch (action) {
    case 'round_submitted': return `sent feedback round ${number ?? ''}`.trim() + (metadata?.extra === true ? ' (an extra round)' : '');
    case 'request_made': {
      const title = body?.split('\n')[0]?.trim();
      return title ? `asked for new work: ${title.length > 80 ? title.slice(0, 79) + '…' : title}` : 'asked for new work';
    }
    case 'poc_changes_requested': return number ? `asked for changes to POC mockup v${number}` : 'asked for changes to the POC mockup';
    case 'poc_approved': return number ? `approved POC mockup v${number}` : 'approved the POC mockup';
    case 'final_accepted': return 'accepted the final delivery';
  }
}

/** Read and archive state for the PM bell: new client accounts, and clients' stage actions. */
export class PmNotifications {
  constructor(private readonly db: TransactionalSql) {}

  async list(workspaceId: string, subject: TicketSubject): Promise<PmNotification[]> {
    return this.db.transaction(async sql => {
      const userId = await this.pm(sql, workspaceId, subject);
      return this.all(sql, workspaceId, userId);
    });
  }

  markRead(workspaceId: string, subject: TicketSubject, notificationId: unknown): Promise<void> {
    return this.mark(workspaceId, subject, notificationId, false);
  }

  archive(workspaceId: string, subject: TicketSubject, notificationId: unknown): Promise<void> {
    return this.mark(workspaceId, subject, notificationId, true);
  }

  /** Marks every notice the PM can currently see as read. */
  async markAllRead(workspaceId: string, subject: TicketSubject): Promise<void> {
    await this.db.transaction(async sql => {
      const userId = await this.pm(sql, workspaceId, subject);
      const ids = (await this.all(sql, workspaceId, userId)).filter(notice => !notice.read).map(notice => notice.id);
      if (ids.length === 0) return;
      await sql.query(
        `insert into alpha_private.pm_notification_states (workspace_id, user_id, notification_id, read_at)
         select $1, $2, id, now() from unnest($3::text[]) as id
         on conflict (workspace_id, user_id, notification_id) do nothing`,
        [workspaceId, userId, ids],
      );
    });
  }

  private async mark(workspaceId: string, subject: TicketSubject, notificationId: unknown, archive: boolean): Promise<void> {
    const id = typeof notificationId === 'string' && NOTIFICATION_ID.test(notificationId) ? notificationId : undefined;
    if (!id) throw notFound();
    await this.db.transaction(async sql => {
      const userId = await this.pm(sql, workspaceId, subject);
      // Only a notice this PM can see.
      if (!(await this.all(sql, workspaceId, userId)).some(notice => notice.id === id)) throw notFound();
      await sql.query(
        `insert into alpha_private.pm_notification_states (workspace_id, user_id, notification_id, read_at, archived_at)
         values ($1, $2, $3, now(), case when $4 then now() end)
         on conflict (workspace_id, user_id, notification_id) do update
           set archived_at = coalesce(pm_notification_states.archived_at, excluded.archived_at)`,
        [workspaceId, userId, id, archive],
      );
    });
  }

  /** Both kinds, newest first, at most LIMIT. */
  private async all(sql: Sql, workspaceId: string, userId: string): Promise<PmNotification[]> {
    const accounts: PmNotification[] = (await sql.query<NoticeRow>(NOTICES_SQL, [workspaceId, userId])).rows.map(row => ({
      id: ACCOUNT_PREFIX + row.invitation_id,
      kind: 'client_account_created' as const,
      clientKey: 'client:' + row.client_user_id,
      clientName: row.client_name ?? 'A client',
      ticketId: row.ticket_id,
      occurredAt: iso(row.consumed_at),
      read: row.read_at !== null,
      archived: row.archived_at !== null,
    }));
    const stages: PmNotification[] = (await sql.query<StageRow>(STAGE_NOTICES_SQL, [workspaceId, userId, [...STAGE_ACTIONS]])).rows.map(row => {
      const notice = {
        id: row.notice_id,
        clientKey: 'client:' + row.client_user_id,
        clientName: row.client_name ?? 'A client',
        projectId: row.project_id,
        projectName: row.project_name,
        occurredAt: iso(row.created_at),
        read: row.read_at !== null,
        archived: row.archived_at !== null,
      };
      if (row.action === 'release_approved') return { ...notice, kind: 'client_release_approved' as const };
      return { ...notice, kind: 'client_stage_action' as const, action: row.action, label: stageNoticeLabel(row.action, row.body, row.metadata) };
    });
    return [...accounts, ...stages]
      .sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : a.id < b.id ? -1 : 1))
      .slice(0, LIMIT);
  }

  /** The PM's user ID, after the same workspace check the ticket queue uses. */
  private async pm(sql: Sql, workspaceId: string, subject: TicketSubject): Promise<string> {
    const scope = await authorizeTicketQueueAccess(new PostgresTicketQueueTransaction(sql), workspaceId, subject);
    if (scope.principal.kind !== 'pm') {
      throw new TicketWorkflowError(403, 'pm_notifications_forbidden', 'Only project managers have these notifications.');
    }
    return scope.principal.userId;
  }
}

function notFound(): TicketWorkflowError {
  return new TicketWorkflowError(404, 'pm_notification_not_found', 'This notification was not found.');
}
