import type { Sql, TransactionalSql } from '../store/database.js';
import type { TicketSubject } from '../store/ticketCommandStore.js';
import { PostgresTicketQueueTransaction } from '../store/ticketQueuePostgresStore.js';
import { TicketReadInvariantError } from '../ticketing/readModels.js';
import { TicketWorkflowError } from '../ticketing/workflow.js';
import { authorizeTicketQueueAccess } from './ticketAccess.js';

/** One bell notice for a project manager. */
export interface PmNotification {
  id: string;
  kind: 'client_account_created';
  /** The Clients page key for this client: "client:" + their account ID. */
  clientKey: string;
  clientName: string;
  ticketId: string;
  occurredAt: string;
  read: boolean;
  archived: boolean;
}

/** How far back the bell looks, and how many notices it shows. */
const WINDOW_DAYS = 30;
const LIMIT = 50;
const PREFIX = 'client-account:';
const NOTIFICATION_ID = /^client-account:([A-Za-z0-9_-]{1,190})$/;

interface NoticeRow {
  invitation_id: string;
  client_user_id: string;
  ticket_id: string;
  consumed_at: Date | string;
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
      on s.workspace_id = $1 and s.user_id = $2 and s.notification_id = '${PREFIX}' || f.invitation_id
   where f.consumed_at > now() - make_interval(days => ${WINDOW_DAYS})
   order by f.consumed_at desc, f.invitation_id
   limit ${LIMIT}`;

function iso(value: Date | string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TicketReadInvariantError();
  return parsed.toISOString();
}

/** Read and archive state for the "client created their account" notices in the PM bell. */
export class PmNotifications {
  constructor(private readonly db: TransactionalSql) {}

  async list(workspaceId: string, subject: TicketSubject): Promise<PmNotification[]> {
    return this.db.transaction(async sql => {
      const userId = await this.pm(sql, workspaceId, subject);
      return (await this.notices(sql, workspaceId, userId)).map(row => ({
        id: PREFIX + row.invitation_id,
        kind: 'client_account_created' as const,
        clientKey: 'client:' + row.client_user_id,
        clientName: row.client_name ?? 'A client',
        ticketId: row.ticket_id,
        occurredAt: iso(row.consumed_at),
        read: row.read_at !== null,
        archived: row.archived_at !== null,
      }));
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
      const ids = (await this.notices(sql, workspaceId, userId))
        .filter(row => row.read_at === null).map(row => PREFIX + row.invitation_id);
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
    const invitationId = typeof notificationId === 'string' ? NOTIFICATION_ID.exec(notificationId)?.[1] : undefined;
    if (!invitationId) throw notFound();
    await this.db.transaction(async sql => {
      const userId = await this.pm(sql, workspaceId, subject);
      // Only a notice this PM can see: a client's first activated invitation.
      if (!(await this.notices(sql, workspaceId, userId)).some(row => row.invitation_id === invitationId)) throw notFound();
      await sql.query(
        `insert into alpha_private.pm_notification_states (workspace_id, user_id, notification_id, read_at, archived_at)
         values ($1, $2, $3, now(), case when $4 then now() end)
         on conflict (workspace_id, user_id, notification_id) do update
           set archived_at = coalesce(pm_notification_states.archived_at, excluded.archived_at)`,
        [workspaceId, userId, PREFIX + invitationId, archive],
      );
    });
  }

  private async notices(sql: Sql, workspaceId: string, userId: string): Promise<NoticeRow[]> {
    return (await sql.query<NoticeRow>(NOTICES_SQL, [workspaceId, userId])).rows;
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
