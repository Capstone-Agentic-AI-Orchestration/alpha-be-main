-- MCP servers are set up per desktop now (~/.alpha/mcp.json): every server in
-- a person's catalog reaches every agent they run, and the cloud stops storing
-- server definitions or their credentials.
--
-- 1. workspace_mcp_servers loses all Data API access. It was applied by hand
--    from supabase/sql/workspace_mcp_catalog.sql, so its absence is tolerated.
--    A later migration drops it once no desktop that wrote to it is in use.
-- 2. agents.mcp_servers keeps only Alpha's built-in permissions, alpha-github
--    and alpha-hosting. Other names were per-agent grants that nothing reads.

do $$
begin
  if to_regclass('public.workspace_mcp_servers') is not null then
    execute 'drop policy if exists "workspace overseers manage MCP catalog" on public.workspace_mcp_servers';
    execute 'revoke all on table public.workspace_mcp_servers from anon, authenticated';
    execute $comment$comment on table public.workspace_mcp_servers is 'Retired: MCP servers are configured per desktop. No Data API access; to be dropped.'$comment$;
  end if;
end $$;

update public.agents
set mcp_servers = coalesce((
  select jsonb_agg(distinct grant_name)
  from jsonb_array_elements_text(mcp_servers) as grants(grant_name)
  where grant_name in ('alpha-github', 'alpha-hosting')
), '[]'::jsonb)
where jsonb_typeof(mcp_servers) = 'array'
  and exists (
    select 1 from jsonb_array_elements_text(mcp_servers) as grants(grant_name)
    where grant_name not in ('alpha-github', 'alpha-hosting')
  );

