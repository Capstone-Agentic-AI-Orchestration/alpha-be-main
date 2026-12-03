-- Operations Center live updates (follows 20261204120000_ops_org_settings.sql).
--
-- The Operations Center refetched everything every minute. Now the database
-- announces the changes that move its numbers on one private channel,
-- 'operations', and the page refetches when it hears one (a 5-minute poll
-- stays as the fallback). As with the board channel (0012), the message is a
-- nudge carrying only the table and workspace, never row data: the page reads
-- what it may see through the API.
--
-- Announced: requests (tickets, their messages and done ticks), project stages,
-- tasks whose status, due date or archive state changed, and incidents.
-- Uptime checks are not announced (one a minute per site); their numbers
-- arrive with the next refetch.
--
-- Who may listen: admins (the alpha_role claim in the token the API mints).

create function alpha.broadcast_operations_change() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  changed_workspace text;
begin
  if tg_op = 'DELETE' then
    changed_workspace := old.workspace_id;
  else
    changed_workspace := new.workspace_id;
  end if;
  perform realtime.send(
    pg_catalog.jsonb_build_object('table', tg_table_name, 'workspaceId', changed_workspace),
    'changed', 'operations', true);
  return null;
end;
$$;

comment on function alpha.broadcast_operations_change() is
  'Announces a change that moves Operations Center numbers on the private operations channel. SECURITY DEFINER so a writer never needs publish rights.';

create trigger operations_ticket_changed
  after insert or update on alpha_private.tickets
  for each row execute function alpha.broadcast_operations_change();

create trigger operations_ticket_message_added
  after insert on alpha_private.ticket_messages
  for each row execute function alpha.broadcast_operations_change();

create trigger operations_request_check_changed
  after insert or update on alpha_private.client_request_checks
  for each row execute function alpha.broadcast_operations_change();

create trigger operations_stage_changed
  after insert or update of stage on alpha_private.client_project_stages
  for each row execute function alpha.broadcast_operations_change();

create trigger operations_task_changed
  after insert or delete or update of status, due_date, archived_at on public.issues
  for each row execute function alpha.broadcast_operations_change();

create trigger operations_incident_changed
  after insert or update on alpha_private.ops_incidents
  for each row execute function alpha.broadcast_operations_change();

create policy "admins listen to operations" on realtime.messages
  for select to authenticated
  using (
    extension = 'broadcast'
    and realtime.topic() = 'operations'
    and alpha.is_admin()
  );
