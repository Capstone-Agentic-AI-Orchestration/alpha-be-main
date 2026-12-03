-- Company request targets keep their history, like contract SLAs already do.
--
-- ops_org_sla_policy_versions: one row each time a priority's reply and finish
--   targets are saved or removed. A request is measured against the row in
--   force when it started, so editing a target never re-scores past requests.
--   ops_org_sla_policies stays as the current values for every existing reader.
--
-- The uptime target has one home (ops_org_settings). A separate metric target
-- for availability could disagree with it, so any such row is removed; the API
-- no longer accepts one.

create table alpha_private.ops_org_sla_policy_versions (
  id text primary key default gen_random_uuid()::text,
  priority text not null check (priority in ('urgent', 'high', 'medium', 'low', 'none')),
  response_minutes integer check (response_minutes between 1 and 525600),
  resolution_minutes integer check (resolution_minutes between 1 and 525600),
  -- true: the priority went back to the built-in default targets from effective_from.
  removed boolean not null default false,
  effective_from timestamptz not null default now(),
  created_by text not null,
  created_at timestamptz not null default now(),
  check (removed or (response_minutes is not null and resolution_minutes is not null))
);
create index ops_org_sla_policy_versions_priority on alpha_private.ops_org_sla_policy_versions (priority, effective_from);

-- Today's targets become the first version, in force for every request already received.
insert into alpha_private.ops_org_sla_policy_versions (priority, response_minutes, resolution_minutes, effective_from, created_by, created_at)
select priority, response_minutes, resolution_minutes, '1970-01-01T00:00:00Z', updated_by, updated_at
from alpha_private.ops_org_sla_policies;

alter table alpha_private.ops_org_sla_policy_versions enable row level security;
revoke all on alpha_private.ops_org_sla_policy_versions from public, anon, authenticated;
grant select, insert on alpha_private.ops_org_sla_policy_versions to service_role;

delete from alpha_private.ops_org_kpi_targets where kpi = 'availability';
