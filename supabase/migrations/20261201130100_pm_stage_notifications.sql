-- PM bell notices for a client's stage actions (follows 20261129120000_pm_notification_states.sql).
--
-- The notices are read from client_project_stage_events, which every stage
-- write already records, so nothing new is written when a client acts. Each
-- PM's read and archive marks use the same table as the account notices,
-- keyed 'stage-event:<event id>'.

alter table alpha_private.pm_notification_states drop constraint pm_notification_states_notification_id_check;
alter table alpha_private.pm_notification_states add constraint pm_notification_states_notification_id_check
  check (notification_id ~ '^client-account:[A-Za-z0-9_-]{1,190}$' or notification_id ~ '^stage-event:[A-Za-z0-9_-]{1,190}$');

-- The bell reads a workspace's recent client stage events newest first.
create index client_project_stage_events_client_recent
  on alpha_private.client_project_stage_events (workspace_id, created_at desc)
  where actor_kind = 'client';
