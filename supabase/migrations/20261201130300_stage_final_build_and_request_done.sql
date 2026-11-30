-- The final delivery records the exact build the client accepts, and a
-- "will do" change request can be marked done (follows 20261201130000_stage_rounds_pinned_and_closable.sql).
--
-- final_delivered_build: the verified UAT build the PM marked as the final
--   delivery. final_accepted_hash: the hash of that build the client accepted;
--   it must match. Both are null for deliveries recorded before this change.
-- client_project_requests.status 'done': a "will do" request the PM finished.

alter table alpha_private.client_project_stages
  add column final_delivered_build jsonb check (final_delivered_build is null or jsonb_typeof(final_delivered_build) = 'object'),
  add column final_accepted_hash text check (final_accepted_hash is null or final_accepted_hash ~ '^[a-f0-9]{64}$');

do $$
declare
  item record;
begin
  for item in
    select conname from pg_constraint
    where conrelid = 'alpha_private.client_project_requests'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%status%open%will_do%wont_do%'
  loop
    execute format('alter table alpha_private.client_project_requests drop constraint %I', item.conname);
  end loop;
end $$;

alter table alpha_private.client_project_requests
  add column done_at timestamptz,
  add constraint client_project_requests_status_check check (status in ('open','will_do','wont_do','done')),
  add constraint client_project_requests_done_check check ((status = 'done') = (done_at is not null));
