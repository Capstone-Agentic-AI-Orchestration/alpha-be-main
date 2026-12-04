-- PM bell notices for a client approving the shared UAT build for release
-- (follows 20261201130100_pm_stage_notifications.sql).
--
-- The notices are read from client_uat_events, which the approval already
-- records, so nothing new is written when a client approves. Each PM's read
-- and archive marks use the same table as the other notices, keyed
-- 'release-approval:<event id>'.

alter table alpha_private.pm_notification_states drop constraint pm_notification_states_notification_id_check;
alter table alpha_private.pm_notification_states add constraint pm_notification_states_notification_id_check
  check (notification_id ~ '^client-account:[A-Za-z0-9_-]{1,190}$'
    or notification_id ~ '^stage-event:[A-Za-z0-9_-]{1,190}$'
    or notification_id ~ '^release-approval:[A-Za-z0-9_-]{1,190}$');

-- The bell reads a workspace's recent release approvals newest first.
create index client_uat_events_release_approvals
  on alpha_private.client_uat_events (workspace_id, created_at desc)
  where action = 'release_approved';
