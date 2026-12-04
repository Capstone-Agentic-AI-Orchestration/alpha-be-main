-- Projects an admin leaves out of the Operations Center (follows 20261205120000_ops_sla_policy_versions.sql).
--
-- Test and demo projects ("[E2E TEST] Booking page", sample projects) otherwise
-- count in every service level, request list and site list. An admin marks one
-- as left out from the Operations Center settings; it stays a normal project
-- everywhere else, and marking it back restores it. Nothing is deleted.

create table alpha_private.ops_excluded_projects (
  workspace_id text not null,
  project_id text not null,
  excluded_by text not null,
  excluded_at timestamptz not null default now(),
  primary key (workspace_id, project_id)
);

alter table alpha_private.ops_excluded_projects enable row level security;
revoke all on alpha_private.ops_excluded_projects from public, anon, authenticated;
grant select, insert, update, delete on alpha_private.ops_excluded_projects to service_role;
