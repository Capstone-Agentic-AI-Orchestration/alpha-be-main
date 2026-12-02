-- Continual Improvement for the Operations Center (follows 20261202140000_client_project_slas.sql).
--
-- ops_kpi_targets: the admin's target for each service-level metric (one per
--   workspace and KPI). The KPI ids and their direction (higher or lower is
--   better) are defined in src/services/serviceLevelMetrics.ts.
-- ops_improvements: the improvement register. Each initiative targets one KPI;
--   the KPI's value is recorded when it is logged (baseline) and when it is
--   completed (outcome), so its impact can be measured.

create table alpha_private.ops_kpi_targets (
  workspace_id text not null references public.workspaces(id) on delete restrict,
  kpi text not null check (kpi ~ '^[a-z][a-z0-9_]{1,40}$'),
  target_value numeric(12,3) not null,
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, kpi)
);

create table alpha_private.ops_improvements (
  id text primary key,
  workspace_id text not null references public.workspaces(id) on delete restrict,
  title text not null check (length(btrim(title)) between 1 and 200),
  description text not null default '' check (length(description) <= 4000),
  kpi text not null check (kpi ~ '^[a-z][a-z0-9_]{1,40}$'),
  baseline_value numeric(12,3),
  baseline_at timestamptz not null default now(),
  target_value numeric(12,3) not null,
  owner text not null check (length(btrim(owner)) between 1 and 200),
  status text not null default 'proposed' check (status in ('proposed','in_progress','completed','abandoned')),
  review_date date,
  completed_at timestamptz,
  outcome_value numeric(12,3),
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status in ('completed','abandoned')) = (completed_at is not null)),
  check (status = 'completed' or outcome_value is null)
);

create index ops_improvements_workspace_idx on alpha_private.ops_improvements (workspace_id, status, created_at desc);

alter table alpha_private.ops_kpi_targets enable row level security;
alter table alpha_private.ops_improvements enable row level security;
revoke all on alpha_private.ops_kpi_targets, alpha_private.ops_improvements from public, anon, authenticated;
grant select, insert, update, delete on alpha_private.ops_kpi_targets, alpha_private.ops_improvements to service_role;
