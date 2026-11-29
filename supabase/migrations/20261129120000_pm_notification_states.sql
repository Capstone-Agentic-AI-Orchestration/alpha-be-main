-- Project manager notifications: "<client> created their client account".
-- The notices are read from the workspace's consumed client invitations, which
-- activation already records, so activation itself writes nothing new. This
-- table only keeps each PM's read and archive marks.
create table alpha_private.pm_notification_states (
  workspace_id text not null,
  user_id text not null,
  notification_id text not null check (notification_id ~ '^client-account:[A-Za-z0-9_-]{1,190}$'),
  read_at timestamptz not null,
  archived_at timestamptz,
  primary key (workspace_id, user_id, notification_id),
  foreign key (workspace_id, user_id)
    references public.workspace_members(workspace_id, user_id) on delete cascade
);

-- The notice list reads a workspace's consumed invitations newest first.
create index ticket_invitations_consumed_idx
  on alpha_private.ticket_invitations (workspace_id, consumed_at desc)
  where status = 'consumed';

alter table alpha_private.pm_notification_states enable row level security;
revoke all on alpha_private.pm_notification_states from public, anon, authenticated;
