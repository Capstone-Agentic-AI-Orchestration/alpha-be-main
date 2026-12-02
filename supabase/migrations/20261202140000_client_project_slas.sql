-- The service levels agreed in a project's development contract, and the
-- client's satisfaction rating at final acceptance (follows
-- 20261201130300_stage_final_build_and_request_done.sql).
--
-- The contract is signed in person. When the PM confirms the signing (start
-- development), they record the agreed service levels here so they can be
-- measured. Every amendment adds a version; rows are never updated, so the
-- SLA in force at any moment can be read back.
--
-- availability_target: production availability %, 90–100.
-- support_hours: {"days":[1..7 ISO, Monday=1],"start":"HH:MM","end":"HH:MM","timezone":"IANA"}.
-- maintenance_window: {"day":1..7,"start":"HH:MM","durationMinutes":n} or null.
-- ticket_targets: {"urgent"|"high"|"medium"|"low": {"responseMinutes":n,"resolutionMinutes":n}}.
-- acceptance_window_days: days the client has to accept a delivery.
--
-- Stage events gain 'sla_amended'. The first version is recorded with
-- 'development_started'.
--
-- client_project_stages.final_rating: the client's 1–5 rating when they accept
-- the final delivery (optional), with an optional comment.

create table alpha_private.client_project_slas (
  workspace_id text not null,
  project_id text not null,
  client_user_id text not null,
  version integer not null check (version > 0),
  availability_target numeric(6,3) not null check (availability_target between 90 and 100),
  support_hours jsonb not null check (jsonb_typeof(support_hours) = 'object'),
  maintenance_window jsonb check (maintenance_window is null or jsonb_typeof(maintenance_window) = 'object'),
  ticket_targets jsonb not null check (jsonb_typeof(ticket_targets) = 'object'),
  acceptance_window_days integer not null check (acceptance_window_days between 1 and 90),
  contract_reference text not null default '' check (length(contract_reference) <= 200),
  effective_from timestamptz not null default now(),
  recorded_by text not null check (length(recorded_by) between 1 and 200),
  recorded_at timestamptz not null default now(),
  primary key (workspace_id, project_id, client_user_id, version),
  foreign key (workspace_id, project_id) references public.projects(workspace_id, id) on delete cascade
);

create index client_project_slas_project_idx
  on alpha_private.client_project_slas (workspace_id, project_id, effective_from desc);

alter table alpha_private.client_project_slas enable row level security;
revoke all on alpha_private.client_project_slas from public, anon, authenticated;
grant select, insert, update, delete on alpha_private.client_project_slas to service_role;

alter table alpha_private.client_project_stage_events drop constraint client_project_stage_events_action_check;
alter table alpha_private.client_project_stage_events add constraint client_project_stage_events_action_check check (action in (
  'stage_set','poc_completed','development_started','poc_published','poc_changes_requested','poc_approved',
  'contract_issued','contract_voided','contract_signed','contract_countersigned',
  'build_shared','round_submitted','round_classified','round_closed',
  'request_made','request_answered','request_completed',
  'final_delivered','final_accepted','sla_amended'));

alter table alpha_private.client_project_stages
  add column final_rating smallint check (final_rating is null or final_rating between 1 and 5),
  add column final_rating_comment text check (final_rating_comment is null or length(final_rating_comment) <= 2000),
  add constraint client_project_stages_rating_check check (final_rating is null or final_accepted_at is not null);
