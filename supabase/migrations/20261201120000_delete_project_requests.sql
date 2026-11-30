-- Ticket-owned records follow an explicitly deleted ticket. Keep the ticket
-- and work-binding foreign keys to projects restrictive for ordinary deletes.
alter table alpha_private.ticket_central_intake_acknowledgments
  drop constraint ticket_central_intake_acknowled_organization_key_intake_id_fkey,
  add constraint ticket_central_intake_acknowled_organization_key_intake_id_fkey
    foreign key (organization_key, intake_id) references alpha_private.ticket_central_intakes(organization_key, id) on delete cascade;

alter table alpha_private.ticket_central_intake_events
  drop constraint ticket_central_intake_events_organization_key_intake_id_fkey,
  add constraint ticket_central_intake_events_organization_key_intake_id_fkey
    foreign key (organization_key, intake_id) references alpha_private.ticket_central_intakes(organization_key, id) on delete cascade,
  drop constraint ticket_central_intake_events_workspace_id_ticket_id_fkey,
  add constraint ticket_central_intake_events_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_central_intake_outcomes
  drop constraint ticket_central_intake_outcomes_organization_key_intake_id_fkey,
  add constraint ticket_central_intake_outcomes_organization_key_intake_id_fkey
    foreign key (organization_key, intake_id) references alpha_private.ticket_central_intakes(organization_key, id) on delete cascade;

alter table alpha_private.ticket_delivery_registrations
  drop constraint ticket_delivery_registrations_workspace_id_ticket_id_id_fkey,
  add constraint ticket_delivery_registrations_workspace_id_ticket_id_id_fkey
    foreign key (workspace_id, ticket_id, id) references alpha_private.ticket_deliveries(workspace_id, ticket_id, id) on delete cascade,
  drop constraint ticket_delivery_registrations_workspace_id_ticket_id_ready_fkey,
  add constraint ticket_delivery_registrations_workspace_id_ticket_id_ready_fkey
    foreign key (workspace_id, ticket_id, ready_manifest_id) references alpha_private.ticket_ready_manifests(workspace_id, ticket_id, id) on delete cascade;

alter table alpha_private.ticket_documents
  drop constraint ticket_documents_workspace_id_ticket_id_replaces_document__fkey,
  add constraint ticket_documents_workspace_id_ticket_id_replaces_document__fkey
    foreign key (workspace_id, ticket_id, replaces_document_id) references alpha_private.ticket_documents(workspace_id, ticket_id, id) on delete cascade,
  drop constraint ticket_documents_workspace_id_ticket_id_fkey,
  add constraint ticket_documents_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_execution_dispatches
  drop constraint ticket_execution_dispatches_claim_id_fkey,
  add constraint ticket_execution_dispatches_claim_id_fkey
    foreign key (claim_id) references alpha_private.ticket_execution_claims(id) on delete cascade;

alter table alpha_private.ticket_execution_claims
  drop constraint ticket_execution_claims_workspace_id_issue_id_issue_revisi_fkey,
  add constraint ticket_execution_claims_workspace_id_issue_id_issue_revisi_fkey
    foreign key (workspace_id, issue_id, issue_revision_id) references alpha_private.ticket_issue_revisions(workspace_id, issue_id, revision_id) on delete cascade;

alter table alpha_private.ticket_issue_reviews
  drop constraint ticket_issue_reviews_workspace_id_issue_id_revision_id_fkey,
  add constraint ticket_issue_reviews_workspace_id_issue_id_revision_id_fkey
    foreign key (workspace_id, issue_id, revision_id) references alpha_private.ticket_issue_revisions(workspace_id, issue_id, revision_id) on delete cascade;

alter table alpha_private.ticket_deliveries
  drop constraint ticket_deliveries_workspace_id_ticket_id_scope_version_id_fkey,
  add constraint ticket_deliveries_workspace_id_ticket_id_scope_version_id_fkey
    foreign key (workspace_id, ticket_id, scope_version_id) references alpha_private.ticket_scopes(workspace_id, ticket_id, id) on delete cascade,
  drop constraint ticket_deliveries_workspace_id_ticket_id_fkey,
  add constraint ticket_deliveries_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_ready_manifests
  drop constraint ticket_ready_manifests_workspace_id_ticket_id_scope_versio_fkey,
  add constraint ticket_ready_manifests_workspace_id_ticket_id_scope_versio_fkey
    foreign key (workspace_id, ticket_id, scope_version_id) references alpha_private.ticket_scopes(workspace_id, ticket_id, id) on delete cascade;

alter table alpha_private.ticket_work_bindings
  drop constraint ticket_work_bindings_workspace_id_ticket_id_scope_version__fkey,
  add constraint ticket_work_bindings_workspace_id_ticket_id_scope_version__fkey
    foreign key (workspace_id, ticket_id, scope_version_id) references alpha_private.ticket_scopes(workspace_id, ticket_id, id) on delete cascade;

alter table alpha_private.ticket_execution_operations
  drop constraint ticket_execution_operations_workspace_id_issue_id_fkey,
  add constraint ticket_execution_operations_workspace_id_issue_id_fkey
    foreign key (workspace_id, issue_id) references alpha_private.ticket_work_bindings(workspace_id, issue_id) on delete cascade;

alter table alpha_private.ticket_issue_revisions
  drop constraint ticket_issue_revisions_workspace_id_issue_id_fkey,
  add constraint ticket_issue_revisions_workspace_id_issue_id_fkey
    foreign key (workspace_id, issue_id) references alpha_private.ticket_work_bindings(workspace_id, issue_id) on delete cascade;

alter table alpha_private.ticket_audit_events
  drop constraint ticket_audit_events_workspace_id_ticket_id_fkey,
  add constraint ticket_audit_events_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_central_intakes
  drop constraint ticket_central_intakes_accepted_workspace_id_accepted_tick_fkey,
  add constraint ticket_central_intakes_accepted_workspace_id_accepted_tick_fkey
    foreign key (accepted_workspace_id, accepted_ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_client_grants
  drop constraint ticket_client_grants_workspace_id_ticket_id_client_user_id_fkey,
  add constraint ticket_client_grants_workspace_id_ticket_id_client_user_id_fkey
    foreign key (workspace_id, ticket_id, client_user_id) references alpha_private.tickets(workspace_id, id, client_user_id) on delete cascade;

alter table alpha_private.ticket_communication_notifications
  drop constraint ticket_communication_notifications_workspace_id_ticket_id_fkey,
  add constraint ticket_communication_notifications_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_creation_operations
  drop constraint ticket_creation_operations_workspace_id_ticket_id_fkey,
  add constraint ticket_creation_operations_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_intake_operations
  drop constraint ticket_intake_operations_workspace_id_ticket_id_fkey,
  add constraint ticket_intake_operations_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_invitations
  drop constraint ticket_invitations_workspace_id_ticket_id_fkey,
  add constraint ticket_invitations_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_messages
  drop constraint ticket_messages_workspace_id_ticket_id_fkey,
  add constraint ticket_messages_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_operation_receipts
  drop constraint ticket_operation_receipts_workspace_id_ticket_id_fkey,
  add constraint ticket_operation_receipts_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_outbox_events
  drop constraint ticket_outbox_events_workspace_id_ticket_id_fkey,
  add constraint ticket_outbox_events_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_requests
  drop constraint ticket_requests_workspace_id_ticket_id_source_fkey,
  add constraint ticket_requests_workspace_id_ticket_id_source_fkey
    foreign key (workspace_id, ticket_id, source) references alpha_private.tickets(workspace_id, id, source) on delete cascade;

alter table alpha_private.ticket_result_objects
  drop constraint ticket_result_objects_workspace_id_ticket_id_fkey,
  add constraint ticket_result_objects_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_scope_operations
  drop constraint ticket_scope_operations_workspace_id_ticket_id_fkey,
  add constraint ticket_scope_operations_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

alter table alpha_private.ticket_scopes
  drop constraint ticket_scopes_workspace_id_ticket_id_fkey,
  add constraint ticket_scopes_workspace_id_ticket_id_fkey
    foreign key (workspace_id, ticket_id) references alpha_private.tickets(workspace_id, id) on delete cascade;

-- Evidence remains immutable for individual writes. Deleting its owning ticket
-- removes it through the foreign keys above.
create or replace function alpha_private.keep_ticket_evidence() returns trigger
language plpgsql set search_path = '' as $$
begin
  if TG_OP = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    return OLD;
  end if;
  raise exception 'Ticket evidence is immutable; create a new revision.' using errcode = '23514';
end;
$$;

create table alpha_private.deleted_project_objects (
  storage_path text primary key,
  enqueued_at timestamptz not null default now()
);
alter table alpha_private.deleted_project_objects enable row level security;
revoke all on alpha_private.deleted_project_objects from public, anon, authenticated, service_role;

create function alpha_private.queue_deleted_project_object() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into alpha_private.deleted_project_objects(storage_path) values (OLD.storage_path)
  on conflict (storage_path) do nothing;
  return OLD;
end;
$$;
revoke all on function alpha_private.queue_deleted_project_object() from public, anon, authenticated, service_role;

create trigger queue_deleted_ticket_document
  before delete on alpha_private.ticket_documents
  for each row execute function alpha_private.queue_deleted_project_object();

create trigger queue_deleted_uat_evidence
  before delete on alpha_private.client_uat_evidence
  for each row execute function alpha_private.queue_deleted_project_object();

create function alpha_private.delete_project_with_requests(
  target_workspace text, target_project text, confirmation text
) returns boolean language plpgsql set search_path = '' as $$
declare
  project_key text;
  ticket_ids text[];
begin
  select p.key into project_key from public.projects p
  where p.workspace_id = target_workspace and p.id = target_project for update;
  if not found then return false; end if;
  if confirmation is null or lower(project_key) <> lower(btrim(confirmation)) then
    raise exception 'Project confirmation no longer matches.' using errcode = '22023';
  end if;

  -- Lock the tickets before deleting any children. Include a legacy binding
  -- where the ticket's direct link was never populated.
  select array(select t.id from alpha_private.tickets t
    where t.workspace_id = target_workspace and (
      t.project_id = target_project or (t.project_id is null and exists (
        select 1 from alpha_private.ticket_work_bindings b
        where b.workspace_id = t.workspace_id and b.ticket_id = t.id and b.project_id = target_project
      ))
    ) order by t.id for update) into ticket_ids;

  -- A related request can belong to a different project. Keep it and clear its
  -- reference to the deleted ticket.
  update alpha_private.tickets set related_ticket_id = null
    where workspace_id = target_workspace and related_ticket_id = any(ticket_ids);
  delete from alpha_private.tickets
    where workspace_id = target_workspace and id = any(ticket_ids);
  delete from public.projects where workspace_id = target_workspace and id = target_project;
  return true;
end;
$$;
revoke all on function alpha_private.delete_project_with_requests(text, text, text)
  from public, anon, authenticated, service_role;
