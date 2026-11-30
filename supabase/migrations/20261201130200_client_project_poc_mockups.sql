-- The proof of concept is a mockup preview (follows 20261126200000_client_project_contract_in_person.sql).
--
-- The PM shares a clickable mockup of the whole concept: a verified UAT build,
-- pinned to its deployment. The client approves a version (consent and typed
-- full name, recorded with a hash of exactly that version) or asks for
-- changes, as many times as needed. The approved mockup is the baseline for
-- development: a "fix" is something that does not match it, and "out of
-- scope" is something it does not include. Development starts once a mockup
-- is approved and the contract is signed in person.
--
-- client_project_poc_versions (the written POC) stays for contracts that
-- reference it; new POCs are mockups.

create table alpha_private.client_project_poc_mockups (
  workspace_id text not null,
  project_id text not null,
  client_user_id text not null,
  id text not null,
  number integer not null check (number > 0),
  status text not null check (status in ('published','changes_requested','superseded','approved')),
  note text not null default '' check (length(note) <= 4000),
  build jsonb not null check (jsonb_typeof(build) = 'object'),
  build_hash text not null check (build_hash ~ '^[a-f0-9]{64}$'),
  published_by text not null,
  published_at timestamptz not null default now(),
  client_note text check (client_note is null or length(client_note) between 1 and 4000),
  responded_at timestamptz,
  approved_name text check (approved_name is null or length(approved_name) between 2 and 200),
  approved_at timestamptz,
  primary key (workspace_id, project_id, client_user_id, id),
  unique (workspace_id, project_id, client_user_id, number),
  foreign key (workspace_id, project_id) references public.projects(workspace_id, id) on delete cascade,
  -- A superseded version keeps what happened to it (the changes asked for, or an earlier approval).
  check (status <> 'changes_requested' or client_note is not null),
  check (status <> 'approved' or approved_at is not null),
  check ((approved_at is null) = (approved_name is null)),
  check (status not in ('changes_requested','approved') or responded_at is not null),
  check (status <> 'published' or (client_note is null and approved_at is null and responded_at is null))
);
create unique index client_project_poc_mockup_one_live on alpha_private.client_project_poc_mockups
  (workspace_id, project_id, client_user_id) where status = 'published';
create unique index client_project_poc_mockup_one_approved on alpha_private.client_project_poc_mockups
  (workspace_id, project_id, client_user_id) where status = 'approved';

alter table alpha_private.client_project_poc_mockups enable row level security;
revoke all on alpha_private.client_project_poc_mockups from public, anon, authenticated;
grant select, insert, update, delete on alpha_private.client_project_poc_mockups to service_role;
