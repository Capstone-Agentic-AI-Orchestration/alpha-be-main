-- Operations Center for the whole organisation (follows 20261202140100_ops_continual_improvement.sql).
--
-- The Operations Center now shows every workspace to an organisation admin, so
-- the settings it measures against belong to the organisation instead of to
-- one workspace:
--
-- ops_org_sla_policies: response and resolution targets per ticket priority.
--   A project's contract SLA (client_project_slas) still overrides them.
-- ops_org_settings: the production availability target (one row).
-- ops_org_kpi_targets: the admin's target for each service-level metric.
-- ops_improvements.workspace_id: null for an organisation-wide initiative.
--
-- The per-workspace tables stay (no data is deleted); their rows are copied
-- here once and nothing reads them for targets afterwards.
--
-- public.issues.completed_at: when a task was last moved to done, stamped by
-- the database so every writer (web, desktop sync, agents) records it the same
-- way. It powers on-time task delivery. Existing done tasks take updated_at.

create table alpha_private.ops_org_sla_policies (
  priority text primary key check (priority in ('urgent', 'high', 'medium', 'low', 'none')),
  response_minutes integer not null check (response_minutes between 1 and 525600),
  resolution_minutes integer not null check (resolution_minutes between 1 and 525600),
  updated_by text not null,
  updated_at timestamptz not null default now()
);

create table alpha_private.ops_org_settings (
  singleton boolean primary key default true check (singleton),
  production_availability_target numeric(5,2) not null default 99.90
    check (production_availability_target between 90 and 100),
  updated_at timestamptz not null default now()
);

create table alpha_private.ops_org_kpi_targets (
  kpi text primary key check (kpi ~ '^[a-z][a-z0-9_]{1,40}$'),
  target_value numeric(12,3) not null,
  updated_by text not null,
  updated_at timestamptz not null default now()
);

alter table alpha_private.ops_improvements alter column workspace_id drop not null;
comment on column alpha_private.ops_improvements.workspace_id is 'Null for an organisation-wide initiative.';

-- Carry the existing workspace settings over, newest first where workspaces disagree.
insert into alpha_private.ops_org_sla_policies (priority, response_minutes, resolution_minutes, updated_by, updated_at)
select distinct on (priority) priority, response_minutes, resolution_minutes, updated_by, updated_at
from alpha_private.ops_ticket_sla_policies
order by priority, updated_at desc;

insert into alpha_private.ops_org_settings (production_availability_target)
select coalesce((select production_availability_target from alpha_private.ops_workspace_settings
  order by updated_at desc limit 1), 99.90);

insert into alpha_private.ops_org_kpi_targets (kpi, target_value, updated_by, updated_at)
select distinct on (kpi) kpi, target_value, updated_by, updated_at
from alpha_private.ops_kpi_targets
order by kpi, updated_at desc;

alter table alpha_private.ops_org_sla_policies enable row level security;
alter table alpha_private.ops_org_settings enable row level security;
alter table alpha_private.ops_org_kpi_targets enable row level security;
revoke all on alpha_private.ops_org_sla_policies, alpha_private.ops_org_settings, alpha_private.ops_org_kpi_targets
  from public, anon, authenticated;
grant select, insert, update, delete
  on alpha_private.ops_org_sla_policies, alpha_private.ops_org_settings, alpha_private.ops_org_kpi_targets to service_role;

alter table public.issues add column completed_at timestamptz;
comment on column public.issues.completed_at is 'When the task was last moved to done; null while it is not done. Set by issues_stamp_completion.';

create function alpha.stamp_issue_completion() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'done' then
    if tg_op = 'INSERT' or old.status is distinct from 'done' then
      new.completed_at := coalesce(new.completed_at, now());
    end if;
  else
    new.completed_at := null;
  end if;
  return new;
end;
$$;

create trigger issues_stamp_completion
  before insert or update of status on public.issues
  for each row execute function alpha.stamp_issue_completion();

update public.issues set completed_at = updated_at where status = 'done' and completed_at is null;
